/**
 * 常驻型公司的浏览器 API。
 *
 * 左侧栏「虚拟公司」面板和悬浮球都只读这些本地 HTTP 路由：
 *   GET  /virtualcompany/api/companies          公司列表
 *   GET  /virtualcompany/api/company?slug=      公司详情（进度、组织架构、排班节点、对话）
 *   POST /virtualcompany/api/roster             常驻员工增删改、同领域可见开关
 *   GET  /virtualcompany/api/activity?slug=     悬浮球用的实时计数与节点
 *   GET  /virtualcompany/api/chat?slug=         对话历史
 *   POST /virtualcompany/api/chat               给负责人留言（有 key 走模型，无 key 返回本地摘要）
 *
 * 这是本地回环路由，仍然复用 connection.requestRejection 的防护。
 */
import { readFile } from 'node:fs/promises'
import { listProjects, loadProject, projectDir, projectLog, projectSummary } from './project.js'
import { liveSnapshot } from './live.js'
import { budgetView, inboxFor, planWeek, recordSpend, sendMessage, setWeeklyBudget, taskOperation } from './ops.js'
import { loadTeam, saveTeam, seedResidents, temporaryWorkers, recentCommands, rememberFor } from './team.js'
import { taskLog } from './project.js'
import { ensureProjectDirs } from './project.js'
import { nowIso, shortId, clamp } from './util.js'
import { buildCatalog } from './catalog.js'
import { makeKeyResolver } from './gateway.js'
import { Gateway } from './gateway.js'
import { ensureOwnerSkill, ownerSystemPrompt } from './owner.js'
import { OWNER_TOOL_DEFINITIONS, executeOwnerTool } from './owner-tools.js'
import { listMemory, memorySummary } from './memory.js'
import { call as coreCall, ensureCore, status as coreStatus } from './rust-core.js'

const MAX_BODY = 64 * 1024

function sendJson(response, status, payload) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(payload))
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.byteLength
    if (size > MAX_BODY) {
      request.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

function chatFile(home, slug) {
  return `${projectDir(home, slug)}/chat.jsonl`
}

async function readChat(home, slug) {
  try {
    const text = await readFile(chatFile(home, slug), 'utf8')
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .slice(-200)
  } catch {
    return []
  }
}

async function appendChat(home, slug, entry) {
  const { mkdir, appendFile } = await import('node:fs/promises')
  await mkdir(projectDir(home, slug), { recursive: true })
  await appendFile(chatFile(home, slug), `${JSON.stringify(entry)}\n`, 'utf8')
}

/** 项目概览：任务数、分块完成度、当前阶段。 */
export function progressOf(state) {
  const tasks = state.schedule?.tasks ?? state.tasks ?? []
  const blocks = state.schedule?.blocks ?? []
  const count = (status) => tasks.filter((task) => task.status === status).length
  return {
    tasks: tasks.length,
    done: count('done'),
    running: count('running'),
    pending: count('pending'),
    blocked: count('blocked'),
    failed: count('failed'),
    blocks: blocks.length,
    phase: state.status ?? 'unknown',
  }
}

/** 排班节点图：分块 → 任务，供前端画节点。 */
export function scheduleNodes(state) {
  const tasks = state.schedule?.tasks ?? state.tasks ?? []
  const blocks = state.schedule?.blocks ?? []
  const known = new Set(blocks.map((block) => block.id))
  for (const task of tasks) if (!known.has(task.blockId)) known.add(task.blockId)
  const ordered = [...known].sort()
  return ordered.map((blockId) => {
    const block = blocks.find((item) => item.id === blockId)
    return {
      block: blockId,
      title: block?.title ?? blockId,
      tasks: tasks
        .filter((task) => task.blockId === blockId)
        .map((task) => ({
          id: task.id,
          title: task.title,
          role: task.role,
          status: task.status,
          dependsOn: task.dependsOn ?? [],
          provider: task.chosen?.provider ?? null,
          model: task.chosen?.model ?? null,
          manual: task.manual === true,
        })),
    }
  })
}

function rosterView(team, slug, state) {
  const company = team.companies?.[slug] ?? { employees: [] }
  const residents = seedResidents(team, slug, state)
  const temps = temporaryWorkers(state, residents)
  return {
    residents: residents.map((employee) => ({ ...employee })),
    temps,
    domainVisible: company.domainVisible === true,
  }
}

/** 负责人 prompt：公司现状 + 权限 + 语气 + 一次性公司语义。 */
function leadSystem(state, roster, budget, plan, skillPath) {
  return ownerSystemPrompt({ state, roster, budget, plan, skillPath })
}

/** 尝试用已配置的 key 让负责人回话；无可用 key 时返回诚实离线回复。 */
function statusBrief(state, budget) {
  const tasks = state.schedule?.tasks ?? state.tasks ?? []
  const count = (status) => tasks.filter((task) => task.status === status).length
  const head = tasks.slice(0, 6).map((task) => `- ${task.id} ${task.title} · ${task.role} · ${task.status} · P${task.priority ?? 0}`)
  return [
    `任务 ${tasks.length} 个：进行中 ${count('running')}、完成 ${count('done')}、待执行 ${count('pending')}、阻塞 ${count('blocked')}。`,
    ...head,
    budget ? `配额：本周 ¥${budget.weeklyCny}，已用 ¥${budget.spentCny}，剩余 ¥${budget.remainingCny}。` : '',
  ].filter((line) => line !== '').join('\n')
}

function chatSystem(state, roster, context = {}) {
  return [
    leadSystem(state, roster, context.budget, context.plan, context.skillPath),
    '',
    '## 你可以调用工具',
    '你可以调用：vc_status（看现状）、vc_plan（排本周）、vc_order_update（暂停/恢复/重试/优先级/截止）、vc_message（给员工发消息）、vc_memory（读写记忆）、vc_budget（看/设配额）、vc_meeting（登记会议请求）。',
    '规则：先用 vc_status 看真实数据再回答；要改东西就真的调用工具，不要只在文字里说「建议」。',
    'vc_meeting 只登记请求，你自己没有子智能体服务，真正的圆桌由宿主在 /virtualcompany 回合执行。',
    '工具结果会回到你手里，基于结果再给结论；不要编造没查过的数字。',
    '工具由系统执行：不要手写 <|DSML|>、invoke、parameter、tool_calls 之类的标记，也不要贴 JSON 工具参数，正文只写给人看的话。',
  ].join('\n')
}

/**
 * Some models answer with raw tool-call markup (<｜｜DSML｜｜ ...>) even when the
 * channel exposes no tools. Strip it so the panel never shows protocol noise.
 */
export 
/**
 * The panel chat is only a client. When the owner registers a meeting request,
 * a detached owner wake runs the roundtable immediately, without waiting for
 * the 15-minute loop or for the host session.
 */
function triggerOwnerWake(home, slug, log) {
  if (String(process.env.VC_AUTO_WAKE ?? '1') === '0') return
  void (async () => {
    try {
      const { spawn } = await import('node:child_process')
      const script = new URL('../bin/vc.mjs', import.meta.url)
      const child = spawn(process.execPath, [script.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'owner', '--once', '--slug', slug], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, VC_HOME: home },
      })
      child.unref()
      log(`[virtualcompany] owner wake spawned for ${slug}`)
    } catch (error) {
      log(`[virtualcompany] owner wake failed: ${error.message}`)
    }
  })()
}

function sanitizeReply(text) {
  const raw = String(text ?? '')
  const marker = /DSML|tool[_\s-]?calls|function_calls|invoke\s+name\s*=|parameter\s+name\s*=|antml:/i
  const argLine = /^\s*\{\s*"(name|tool|arguments|parameters?)"\s*:/
  const cleanedLines = raw
    .split('\n')
    .filter((line) => !marker.test(line) && !argLine.test(line))
  let out = cleanedLines.join('\n')
  // 模型有时把标记写进同一行，连同尖括号一起剥掉。
  out = out.replace(/[<＜][^<>＜＞\n]*(DSML|invoke|parameter|calls)[^<>＜＞\n]*[>＞]/gi, '')
  out = out.replace(/[｜|]{2,}/g, '')
  out = out.replace(/```[a-z]*\s*\n?/gi, '')
  out = out.replace(/\n{3,}/g, '\n\n').trim()
  if (out === '' && raw.trim() !== '') return '（这条我只在后台处理，没有要转述的话。）'
  return out
}

async function leadReply(home, config, state, roster, messages, log, context = {}) {
  const built = buildCatalog(config)
  // Gateway 以数组索引提供方，而 catalog 以 id 为键，这里做一次规范化。
  const catalog = { ...built, providers: Object.values(built.providers).filter((p) => p.enabled !== false), models: built.models }
  const resolver = await makeKeyResolver({ home })
  const candidates = []
  for (const provider of catalog.providers) {
    if (!(await resolver(provider))) continue
    const models = catalog.models.filter((model) => model.provider === provider.id)
    if (models.length > 0) candidates.push({ provider: provider.id, model: models[0].id })
  }
  if (candidates.length === 0) {
    const progress = progressOf(state)
    return {
      text: [
        '（本地负责人摘要，未接模型）',
        `当前进度：${progress.done}/${progress.tasks} 完成，${progress.running} 进行中，${progress.blocked} 阻塞。`,
        '我没有可用的模型 key，所以这条回复只是本地摘要。你的意见已经写进项目对话档案。',
        '要让我真正和你讨论架构，请先提供一个可用 key（设置 DEEPSEEK_API_KEY 等），或在插件配置里登记自定义提供方。',
      ].join('\n'),
      offline: true,
    }
  }
  const choice = candidates[0]
  try {
    const gateway = new Gateway({ catalog, home, keyResolver: resolver, log })
    const conversation = [
      { role: 'system', content: chatSystem(state, roster, context) },
      ...messages,
      { role: 'user', content: `【系统注入：宿主已查到的实时状态】\n${statusBrief(state, context.budget)}\n\n需要更细的数据就调用工具，不要凭印象回答。` },
    ]
    let usage = null
    let lastText = ''
    for (let round = 0; round < 5; round += 1) {
      const result = await gateway.chat({
        providerId: choice.provider,
        model: choice.model,
        messages: conversation,
        tools: OWNER_TOOL_DEFINITIONS,
        maxTokens: 900,
        temperature: 0.4,
        projectSlug: state.id,
        purpose: 'company-chat',
      })
      if (!result.ok) {
        return { text: `（负责人调用失败：${result.error ?? '未知错误'}）`, offline: true }
      }
      usage = result.usage ?? usage
      lastText = sanitizeReply(result.text)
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
        const outcome = await executeOwnerTool(call.name, args, { home, slug: state.slug ?? state.id, state, roster, log })
        conversation.push({ role: 'tool', tool_call_id: call.id, content: outcome.text })
      }
      if (round === 4) {
        lastText = lastText === '' ? '（工具调用轮次用完，先把已查到的结果告诉你）' : lastText
      }
    }
    if (lastText === '') {
      return { text: '（负责人没有给出文字回复，请再问一次）', usage, offline: false }
    }
    return { text: lastText, usage, offline: false }
  } catch (error) {
    log?.(`virtualcompany chat failed: ${error.message}`)
    return { text: `（负责人调用失败：${error.message}）`, offline: true }
  }
}

/**
 * 注册浏览器 API。
 * @param {object} ctx - Host 插件上下文。
 * @param {{home: string, config: object, log?: Function}} options - 解析出的数据目录与配置。
 */
export function registerCompanyApi(ctx, { home, config, log, core = true }) {
  // Start the Rust core in the background; every route below falls back to JS.
  if (core !== false) void ensureCore(home)

  const webServer = ctx.get('webServer')
  if (webServer === undefined) return () => {}
  const connection = ctx.get('connection')
  const rejected = (request, response) => {
    try {
      const status = connection?.requestRejection?.(request)
      if (status !== undefined && status !== 0) {
        response.statusCode = status
        response.end()
        return true
      }
    } catch {
      // 本地回环路由，防护缺失不阻断
    }
    return false
  }
  const route = (path, methods, handler) => {
    const allowed = Array.isArray(methods) ? methods : [methods]
    ctx.effect(() => webServer.register({
    kind: 'exact',
    path,
    handler: async (request, response) => {
      if (rejected(request, response)) return
      if (!allowed.includes(request.method)) {
        response.statusCode = 405
        response.setHeader('allow', allowed.join(', '))
        response.end()
        return
      }
      try {
        await handler(request, response)
      } catch (error) {
        sendJson(response, 200, { ok: false, error: error.message })
      }
    },
  }), `virtualcompany: ${allowed.join('/')} ${path}`)
  }

  route('/virtualcompany/api/companies', 'GET', async (_request, response) => {
    const projects = await listProjects(home)
    const team = await loadTeam(home)
    const companies = []
    for (const project of projects) {
      const slug = project.slug
      try {
        const state = await loadProject(home, slug)
        const progress = progressOf(state)
        const employees = team.companies?.[slug]?.employees ?? []
        companies.push({
          slug,
          title: state.title ?? slug,
          phase: progress.phase,
          progress,
          residents: employees.filter((e) => e.kind === 'resident').length,
          temps: progress.pending + progress.running + progress.blocked,
        })
      } catch {
        // 单个项目损坏不影响列表
      }
    }
    sendJson(response, 200, { ok: true, companies })
  })

  route('/virtualcompany/api/company', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const state = await loadProject(home, slug)
    const team = await loadTeam(home)
    const roster = rosterView(team, slug, state)
    await saveTeam(home, team)
    sendJson(response, 200, {
      ok: true,
      company: {
        slug,
        title: state.title ?? slug,
        summary: projectSummary(state),
        progress: progressOf(state),
        roster,
        nodes: scheduleNodes(state),
        chat: await readChat(home, slug),
        memory: (team.companies?.[slug]?.employees ?? []).map((e) => ({ id: e.id, name: e.name, memory: e.memory ?? [] })),
        memoryIndex: await memorySummary(home, slug, roster.residents.map((employee) => employee.role)),
        skills: { owner: `${projectDir(home, slug)}/docs/owner-skill.md`, worker: `${projectDir(home, slug)}/docs/worker-skill.md` },
      },
    })
  })

  route('/virtualcompany/api/roster', 'POST', async (request, response) => {
    const body = JSON.parse((await readBody(request)) ?? '{}')
    const slug = String(body.slug ?? '')
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const state = await loadProject(home, slug)
    const team = await loadTeam(home)
    const employees = seedResidents(team, slug, state)
    const action = String(body.action ?? '')
    const input = body.employee ?? {}
    if (action === 'add') {
      employees.push({
        id: `emp-${shortId().slice(0, 6)}`,
        name: String(input.name ?? '新常驻').slice(0, 40),
        role: String(input.role ?? 'researcher'),
        section: String(input.section ?? '情报').slice(0, 20),
        duty: String(input.duty ?? '').slice(0, 200),
        kind: 'resident',
        model: {
          provider: String(input.provider ?? 'deepseek'),
          model: String(input.model ?? 'deepseek-chat'),
        },
        memory: [],
        domainVisible: false,
        createdAt: nowIso(),
      })
      await projectLog(home, slug, 'team.add', { employeeId: employees.at(-1).id })
    } else if (action === 'update') {
      const target = employees.find((employee) => employee.id === input.id)
      if (!target) {
        sendJson(response, 404, { ok: false, error: `employee "${input.id}" not found` })
        return
      }
      if (typeof input.name === 'string') target.name = input.name.slice(0, 40)
      if (typeof input.section === 'string') target.section = input.section.slice(0, 20)
      if (typeof input.duty === 'string') target.duty = input.duty.slice(0, 200)
      if (input.model && typeof input.model === 'object') {
        target.model = {
          provider: String(input.model.provider ?? target.model.provider),
          model: String(input.model.model ?? target.model.model),
        }
      }
      if (typeof input.domainVisible === 'boolean') target.domainVisible = input.domainVisible
      await projectLog(home, slug, 'team.update', { employeeId: target.id })
    } else if (action === 'remove') {
      const index = employees.findIndex((employee) => employee.id === input.id)
      if (index >= 0) {
        const [removed] = employees.splice(index, 1)
        await projectLog(home, slug, 'team.remove', { employeeId: removed.id })
      }
    } else if (action === 'company') {
      const company = team.companies[slug]
      if (company) {
        if (typeof body.domainVisible === 'boolean') company.domainVisible = body.domainVisible
        await projectLog(home, slug, 'team.company', { domainVisible: company.domainVisible })
      }
    } else {
      sendJson(response, 400, { ok: false, error: `unknown action "${action}"` })
      return
    }
    await saveTeam(home, team)
    sendJson(response, 200, { ok: true, roster: rosterView(team, slug, state) })
  })

  route('/virtualcompany/api/activity', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const state = await loadProject(home, slug)
    const team = await loadTeam(home)
    const roster = rosterView(team, slug, state)
    const progress = progressOf(state)
    const domainVisible = team.companies?.[slug]?.domainVisible === true
    const nodes = scheduleNodes(state)
    sendJson(response, 200, {
      ok: true,
      activity: {
        counts: {
          agents: progress.running + roster.residents.length,
          resident: roster.residents.length,
          temporary: roster.temps.length,
          running: progress.running,
          total: progress.tasks,
        },
        progress,
        nodes,
        recent: domainVisible ? await recentCommands(home, slug) : [],
        domainVisible,
        at: nowIso(),
      },
    })
  })

  route('/virtualcompany/api/ops', 'POST', async (request, response) => {
    const body = await readBody(request)
    if (!body.slug || !body.taskId || !body.action) {
      sendJson(response, 400, { ok: false, error: 'missing slug/taskId/action' })
      return
    }
    const fast = await coreCall('/ops', { method: 'POST', query: { slug: body.slug }, body })
    if (fast.ok && fast.data?.task !== undefined) {
      sendJson(response, 200, { ok: true, task: fast.data.task, core: true })
      return
    }
    try {
      const task = await taskOperation(home, body.slug, { taskId: body.taskId, action: body.action, value: body.value ?? null })
      sendJson(response, 200, { ok: true, task })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: error.message })
    }
  })

  route('/virtualcompany/api/send', 'POST', async (request, response) => {
    const body = await readBody(request)
    const fast = await coreCall('/message', { method: 'POST', query: { slug: body.slug }, body })
    if (fast.ok && fast.data?.entry !== undefined) {
      sendJson(response, 200, { ok: true, entry: fast.data.entry, core: true })
      return
    }
    try {
      const entry = await sendMessage(home, body.slug, { to: body.to, text: body.text, taskId: body.taskId ?? null })
      sendJson(response, 200, { ok: true, entry })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: error.message })
    }
  })

  route('/virtualcompany/api/inbox', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    const to = url.searchParams.get('to') ?? ''
    if (!slug || !to) {
      sendJson(response, 400, { ok: false, error: 'missing slug/to' })
      return
    }
    const rows = await inboxFor(home, slug, to)
    sendJson(response, 200, { ok: true, rows })
  })

  route('/virtualcompany/api/budget', ['GET', 'POST'], async (request, response) => {
    if (request.method === 'GET') {
      const url = new URL(request.url ?? '', 'http://local')
      const slug = url.searchParams.get('slug') ?? ''
      const fast = await coreCall('/budget', { query: { slug } })
      if (fast.ok && fast.data?.budget !== undefined) {
        sendJson(response, 200, { ok: true, budget: fast.data.budget, core: true })
        return
      }
    }
    const body = request.method === 'POST' ? await readBody(request) : {}
    const slug = body.slug ?? new URL(request.url ?? '', 'http://local').searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const state = await loadProject(home, slug)
    if (request.method === 'POST' && body.weeklyCny !== undefined) {
      const view = setWeeklyBudget(state, body.weeklyCny)
      await saveProject(home, state)
      sendJson(response, 200, { ok: true, budget: view })
      return
    }
    if (request.method === 'POST' && body.spendCny !== undefined) {
      recordSpend(state, { taskId: body.taskId ?? null, cny: body.spendCny, note: body.note ?? null })
      await saveProject(home, state)
      sendJson(response, 200, { ok: true, budget: budgetView(state) })
      return
    }
    sendJson(response, 200, { ok: true, budget: budgetView(state) })
  })

  route('/virtualcompany/api/plan', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const state = await loadProject(home, slug)
    const plan = planWeek(state, { limit: Number(url.searchParams.get('limit') ?? 12) })
    sendJson(response, 200, { ok: true, plan })
  })

  route('/virtualcompany/api/memory', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    const scope = url.searchParams.get('scope') ?? 'owner'
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    sendJson(response, 200, { ok: true, memory: await listMemory(home, slug, { scope, limit: 50 }) })
  })

  route('/virtualcompany/api/orders', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const fast = await coreCall('/orders', { query: { slug } })
    if (fast.ok && fast.data?.rows !== undefined) {
      sendJson(response, 200, {
        ok: true,
        rows: fast.data.rows,
        budget: fast.data.budget,
        unitCny: fast.data.unitCny,
        overdue: fast.data.overdue,
        core: true,
      })
      return
    }
    const state = await loadProject(home, slug)
    const budget = budgetView(state)
    const plan = planWeek(state, { limit: 12 })
    const rows = (state.tasks ?? []).map((task) => ({
      id: task.id,
      title: task.title,
      block: task.blockId ?? task.block ?? null,
      role: task.role ?? null,
      status: task.status ?? 'pending',
      priority: task.priority ?? 0,
      weight: task.weight ?? 1,
      dueAt: task.dueAt ?? null,
      provider: task.chosen?.provider ?? null,
      model: task.chosen?.model ?? null,
      paused: task.paused === true,
      attempts: task.attempts ?? 0,
      updatedAt: task.updatedAt ?? null,
    }))
    rows.sort((left, right) => {
      // Same contract as the Rust core: overdue first, then dated work by deadline,
      // then undated work; within a bucket higher priority wins, then id.
      const now = Date.now()
      const bucketOf = (row) => {
        const at = row.dueAt ? new Date(row.dueAt).getTime() : 0
        if (!at) return 2
        return at < now ? 0 : 1
      }
      const bucketLeft = bucketOf(left)
      const bucketRight = bucketOf(right)
      if (bucketLeft !== bucketRight) return bucketLeft - bucketRight
      const stampOf = (row, bucket) => {
        if (row.dueAt === null || row.dueAt === undefined) return 0
        const at = new Date(row.dueAt).getTime()
        return bucket === 0 ? -at : at
      }
      const stampLeft = stampOf(left, bucketLeft)
      const stampRight = stampOf(right, bucketRight)
      if (stampLeft !== stampRight) return stampLeft - stampRight
      if ((right.priority ?? 0) !== (left.priority ?? 0)) return (right.priority ?? 0) - (left.priority ?? 0)
      if ((left.weight ?? 0) !== (right.weight ?? 0)) return (left.weight ?? 0) - (right.weight ?? 0)
      return String(left.id).localeCompare(String(right.id))
    })
    sendJson(response, 200, { ok: true, orders: { rows, budget, unitCny: plan.unitCny, overdue: plan.overdue.length } })
  })

  route('/virtualcompany/api/live', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    const slug = url.searchParams.get('slug') ?? ''
    if (!slug) {
      sendJson(response, 400, { ok: false, error: 'missing slug' })
      return
    }
    const fast = await coreCall('/live', { query: { slug } })
    if (fast.ok && fast.data?.live !== undefined) {
      sendJson(response, 200, { ok: true, live: fast.data.live, core: true })
      return
    }
    const state = await loadProject(home, slug)
    const snapshot = await liveSnapshot(home, slug, state)
    sendJson(response, 200, { ok: true, live: snapshot })
  })

  route('/virtualcompany/api/chat', ['GET', 'POST'], async (request, response) => {
    const url = new URL(request.url ?? '', 'http://local')
    if (request.method === 'GET') {
      const slug = url.searchParams.get('slug') ?? ''
      if (!slug) {
        sendJson(response, 400, { ok: false, error: 'missing slug' })
        return
      }
      sendJson(response, 200, { ok: true, messages: await readChat(home, slug) })
      return
    }
    const body = JSON.parse((await readBody(request)) ?? '{}')
    const slug = String(body.slug ?? '')
    const text = String(body.message ?? '').trim().slice(0, 4000)
    if (!slug || !text) {
      sendJson(response, 400, { ok: false, error: 'missing slug or message' })
      return
    }
    const state = await loadProject(home, slug)
    await ensureProjectDirs(home, slug)
    const team = await loadTeam(home)
    const roster = rosterView(team, slug, state)
    await saveTeam(home, team)
    const userEntry = { id: `m-${shortId().slice(0, 6)}`, role: 'user', text, at: nowIso() }
    await appendChat(home, slug, userEntry)
    const history = (await readChat(home, slug)).slice(-12).map((message) => ({
      role: message.role === 'user' ? 'user' : 'assistant',
      content: message.text,
    }))
    const budget = budgetView(state)
    const plan = planWeek(state, { limit: 12 })
    const residents = roster.residents ?? []
    const skillPath = await ensureOwnerSkill(home, slug, state, residents, budget)
    const reply = await leadReply(home, config, state, residents, history, log, { budget, plan, skillPath })
    const leadEntry = {
      id: `m-${shortId().slice(0, 6)}`,
      role: 'lead',
      text: reply.text,
      at: nowIso(),
      offline: reply.offline === true,
      usage: reply.usage ?? null,
    }
    await appendChat(home, slug, leadEntry)
    // 负责人对对话负责：把这条结论记进第一常驻员工的记忆。
    const lead = roster.residents[0]
    if (lead) {
      await rememberFor(home, slug, projectDir(home, slug), lead.id, `用户：${text}\n负责人：${reply.text}`)
    }
    if (state.meetingRequest) triggerOwnerWake(home, slug, log)
    sendJson(response, 200, { ok: true, messages: [userEntry, leadEntry] })
  })

  return () => {}
}
