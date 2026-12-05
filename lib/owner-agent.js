import { buildCatalog } from './catalog.js'
import { Gateway, makeKeyResolver } from './gateway.js'
import { budgetView, planWeek } from './ops.js'
import { ownerSystemPrompt, ensureSkills } from './owner.js'
import { reviewStatus, formatReview } from './cadence.js'
import { loadTeam, saveTeam, seedResidents } from './team.js'
import { projectLog } from './project.js'
import { nowIso } from './util.js'
import { OWNER_TOOL_DEFINITIONS, executeOwnerTool } from './owner-tools.js'
import { runHeadlessMeeting, renderMeetingDigest } from './meeting-headless.js'

/**
 * Wake the company owner as an independent agent.
 *
 * The owner is not the host session and not the panel: the panel chat is only a
 * client that forwards one message. A wake builds the owner's own context
 * (system prompt + live status + review window) and performs one model call.
 */
export async function wakeOwner({ home, state, config, log = () => {}, reason = 'scheduled' }) {
  const team = await loadTeam(home)
  const roster = seedResidents(team, state.slug, state).filter((employee) => employee.kind !== 'temporary')
  await saveTeam(home, team)
  const budget = budgetView(state)
  const plan = planWeek(state, { limit: 8 })
  const { owner: skillPath } = await ensureSkills(home, state.slug, state, roster, budget)
  const review = reviewStatus(state)

  let meetingDigest = ''
  if (state.meetingRequest || review.due) {
    const meeting = await runHeadlessMeeting({
      home,
      state,
      config: config ?? {},
      log,
      request: state.meetingRequest ?? {
        topic: review.reason === 'output' ? '本窗口产出已满 1 万行，复盘并定下一步' : '四小时例行复盘',
        participants: 'all',
        rounds: 1,
      },
    })
    meetingDigest = renderMeetingDigest(meeting)
    log(`[owner] headless meeting ok=${meeting.ok}`)
  }

  const built = buildCatalog(config ?? {})
  const catalog = {
    ...built,
    providers: Object.values(built.providers).filter((provider) => provider.enabled !== false),
    models: built.models,
  }
  const resolver = await makeKeyResolver({ home })
  const candidates = []
  for (const provider of catalog.providers) {
    if (!(await resolver(provider))) continue
    const models = catalog.models.filter((model) => model.provider === provider.id)
    if (models.length > 0) candidates.push({ provider: provider.id, model: models[0].id })
  }
  if (candidates.length === 0) return { ok: false, offline: true, text: '没有可用 key，负责人无法唤醒。' }

  const gateway = new Gateway({ catalog, home, keyResolver: resolver, log })
  const system = ownerSystemPrompt({ state, roster, budget, plan, skillPath })
  const tasks = state.schedule?.tasks ?? state.tasks ?? []
  const snapshot = [
    `任务 ${tasks.length} 个：进行中 ${tasks.filter((t) => t.status === 'running').length}、完成 ${tasks.filter((t) => t.status === 'done').length}、待执行 ${tasks.filter((t) => t.status === 'pending').length}、阻塞 ${tasks.filter((t) => t.status === 'blocked').length}。`,
    '最靠前的几条：',
    ...tasks.slice(0, 6).map((t) => `- ${t.id} ${t.title} · ${t.role} · ${t.status} · P${t.priority ?? 0}`),
  ].join('\n')

  const wake = [
    `现在是 ${nowIso()}，这是宿主对负责人的${reason === 'scheduled' ? '定时唤醒' : '唤醒'}。`,
    '当前状态（宿主已替你查好，也可以再调用工具核实）：',
    snapshot,
    `配额：本周 ¥${budget.weeklyCny}，已用 ¥${budget.spentCny}，剩余 ¥${budget.remainingCny}。`,
    `例会：${formatReview(review)}。`,
    ...(meetingDigest ? [`刚开完的会（已落盘）：\n${meetingDigest}`] : []),
    '你可以调用工具：vc_status / vc_plan / vc_order_update / vc_message / vc_memory / vc_budget / vc_meeting。该动就动，不要只写建议。',
    '没事只回一行「无活跃订单」。要推进就写「下一步：<具体动作>」；有决定写「记忆：<一句话>」。不超过三行。',
  ].join('\n')

  const conversation = [
    { role: 'system', content: system },
    { role: 'user', content: wake },
  ]
  let result = { ok: true, text: '', usage: null }
  let text = ''
  for (let round = 0; round < 4; round += 1) {
    result = await gateway.chat({
      providerId: candidates[0].provider,
      model: candidates[0].model,
      messages: conversation,
      tools: OWNER_TOOL_DEFINITIONS,
      maxTokens: 700,
    })
    if (!result.ok) break
    text = String(result.text ?? '')
    const calls = Array.isArray(result.toolCalls) ? result.toolCalls : []
    if (calls.length === 0) break
    conversation.push({
      role: 'assistant',
      content: result.text ?? '',
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.argumentsText },
      })),
    })
    for (const call of calls) {
      let args = {}
      try { args = JSON.parse(call.argumentsText || '{}') } catch { args = {} }
      const outcome = await executeOwnerTool(call.name, args, { home, slug: state.slug, state, roster, log })
      await projectLog(home, state.slug, {
        at: nowIso(),
        event: 'owner.tool',
        tool: call.name,
        ok: outcome.ok,
      })
      conversation.push({ role: 'tool', tool_call_id: call.id, content: outcome.text })
    }
  }

  await projectLog(home, state.slug, {
    at: nowIso(),
    event: 'owner.wake',
    reason,
    model: `${candidates[0].provider}/${candidates[0].model}`,
    tokens: result.usage?.totalTokens ?? 0,
  })

  return { ok: true, text: text, usage: result.usage, model: `${candidates[0].provider}/${candidates[0].model}` }
}
