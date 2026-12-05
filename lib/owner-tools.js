/**
 * Tools the owner agent can actually call from the panel chat.
 *
 * The owner is a hosted model, not a shell: every capability it owns must be a
 * named function here, executed in-process against the project state. Anything
 * that needs to spawn subagents (a real meeting) is recorded as a request for
 * the host, because only the host has the subagent service.
 */
import { budgetView, planWeek, setWeeklyBudget, taskOperation, averageTaskCost } from './ops.js'
import { postBusMessage, readBus } from './bus.js'
import { addMemory, listMemory } from './memory.js'
import { ensureSkills } from './owner.js'
import { formatReview, reviewStatus } from './cadence.js'
import { saveProject } from './project.js'

const ORDER_ACTIONS = ['pause', 'resume', 'retry', 'cancel', 'prioritize', 'deprioritize', 'due']

export const OWNER_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'vc_status',
      description: '读取公司现状：任务数、各状态计数、本周配额、例会是否到期、前几条待执行任务。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_plan',
      description: '按配额与优先级排出本周要执行的订单/任务，返回顺序与预计花费。只读。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多返回几条，默认 10' } },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_order_update',
      description: '修改任务的调度状态：暂停/恢复/重试/取消/提优先级/降优先级/设置截止时间。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id，例如 T008' },
          action: { type: 'string', enum: ORDER_ACTIONS },
          value: { type: 'string', description: 'due 时为 ISO 时间；可选' },
        },
        required: ['taskId', 'action'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_message',
      description: '给员工发消息。to 可以是 role（如 backend）、任务 id（如 T008）或 all。消息在下一次派活时作为 messages 字段送达。',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          text: { type: 'string', description: '短指令，不要写成长篇' },
        },
        required: ['to', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_memory',
      description: '读写长期记忆。action=list 读；action=add 写一条（决策、用户偏好、验收口径）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add'] },
          scope: { type: 'string', description: 'owner 或员工 role，默认 owner' },
          text: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_budget',
      description: '查看或设置本周配额（人民币）。action=set 需要 weeklyCny。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['view', 'set'] },
          weeklyCny: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vc_meeting',
      description: '登记一次会议请求。你自己没有子智能体服务，所以这里只写入待执行请求；宿主会在下一个 /virtualcompany 回合真正拉人开会。',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: '议题，写成需要做的决定' },
          participants: { type: 'string', description: '逗号分隔的 role，或 all' },
          rounds: { type: 'number' },
        },
        required: ['topic'],
        additionalProperties: false,
      },
    },
  },
]

function countByStatus(tasks) {
  const out = { total: tasks.length, pending: 0, running: 0, done: 0, blocked: 0, failed: 0 }
  for (const task of tasks) {
    const key = task.status ?? 'pending'
    if (key in out) out[key] += 1
  }
  return out
}

/** Render the status tool output as compact text the model can quote. */
export function renderStatus(state) {
  const tasks = state.schedule?.tasks ?? []
  const counts = countByStatus(tasks)
  const budget = budgetView(state)
  const review = reviewStatus(state)
  const head = [...tasks]
    .filter(task => task.status !== 'done')
    .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0) || String(left.id).localeCompare(String(right.id)))
    .slice(0, 6)
    .map(task => `${task.id} ${task.title} [${task.status}] P${task.priority ?? 0}`)
  return [
    `任务：${counts.total} 个 · 完成 ${counts.done} · 进行中 ${counts.running} · 待执行 ${counts.pending} · 阻塞 ${counts.blocked} · 失败 ${counts.failed}`,
    `配额：本周末 ¥${budget.weeklyCny} · 已用 ¥${budget.spentCny} · 剩余 ¥${budget.remainingCny}`,
    `例会：${formatReview(review)}`,
    head.length > 0 ? `待执行前 6：${head.join(' | ')}` : '待执行：无',
    ...(state.meetingRequest ? [`待开会：${state.meetingRequest.topic}（${state.meetingRequest.participants}，${state.meetingRequest.rounds} 轮，登记于 ${state.meetingRequest.at}）`] : []),
  ].join('\n')
}

/**
 * Execute one tool call. Mutations are saved through `saveProject` so the
 * panel sees the result immediately.
 */
export async function executeOwnerTool(name, args, { home, slug, state, roster, log = () => {} }) {
  const input = args ?? {}
  if (name === 'vc_status') {
    return { ok: true, text: renderStatus(state) }
  }

  if (name === 'vc_plan') {
    const limit = Number.isFinite(input.limit) ? Number(input.limit) : 10
    const plan = planWeek(state, { limit })
    const lines = plan.picks.map((pick, index) => `${index + 1}. ${pick.id} ${pick.title}${pick.note ? ` · ${pick.note}` : ''}`)
    return {
      ok: true,
      text: [
        `本周配额 ¥${plan.budget.weeklyCny} · 已用 ¥${plan.budget.spentCny} · 剩余 ¥${plan.budget.remainingCny} · 单任务均价 ¥${averageTaskCost(state)}`,
        ...(lines.length > 0 ? lines : ['没有可排队的任务。']),
      ].join('\n'),
    }
  }

  if (name === 'vc_order_update') {
    const taskId = String(input.taskId ?? '')
    const action = String(input.action ?? '')
    if (!taskId || !ORDER_ACTIONS.includes(action)) {
      return { ok: false, text: `需要 taskId 与 action（${ORDER_ACTIONS.join('/')}）。` }
    }
    try {
      await taskOperation(home, slug, { taskId, action, value: input.value })
    } catch (error) {
      return { ok: false, text: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, text: `${taskId} 已执行 ${action}。` }
  }

  if (name === 'vc_message') {
    const to = String(input.to ?? '')
    const text = String(input.text ?? '').trim()
    if (!to || text === '') return { ok: false, text: '需要 to 与 text。' }
    const roles = (roster ?? []).map(employee => employee.role)
    const result = postBusMessage(state, { from: '负责人', to, text, roles })
    if (!result.delivered) return { ok: false, text: `没有可投递的对象：${to}` }
    await saveProject(home, state)
    await log(`[owner] message → ${to}`)
    return { ok: true, text: `已投递给 ${to}（${result.entry?.prefix ?? 'message'}）。` }
  }

  if (name === 'vc_memory') {
    const action = String(input.action ?? 'list')
    const scope = String(input.scope ?? 'owner')
    if (action === 'add') {
      const text = String(input.text ?? '').trim()
      if (text === '') return { ok: false, text: 'text 不能为空。' }
      const entry = await addMemory(home, slug, { scope, text, from: '负责人' })
      return { ok: true, text: `已写入 ${scope} 记忆：${entry.text}` }
    }
    const entries = await listMemory(home, slug, { scope, limit: Number(input.limit) || 10 })
    if (entries.length === 0) return { ok: true, text: `${scope} 还没有记忆。` }
    return { ok: true, text: entries.map(entry => `- ${entry.text}`).join('\n') }
  }

  if (name === 'vc_budget') {
    if (String(input.action) === 'set') {
      const value = Number(input.weeklyCny)
      if (!Number.isFinite(value) || value < 0) return { ok: false, text: 'weeklyCny 需要是非负数字。' }
      setWeeklyBudget(state, value)
      await saveProject(home, state)
      return { ok: true, text: `本周配额已设为 ¥${value}。` }
    }
    const budget = budgetView(state)
    return { ok: true, text: `本周配额 ¥${budget.weeklyCny} · 已用 ¥${budget.spentCny} · 剩余 ¥${budget.remainingCny}` }
  }

  if (name === 'vc_meeting') {
    const topic = String(input.topic ?? '').trim()
    if (topic === '') return { ok: false, text: '需要 topic。' }
    const request = {
      at: new Date().toISOString(),
      topic,
      participants: String(input.participants ?? 'all'),
      rounds: Number(input.rounds) || 1,
      requestedBy: '负责人',
    }
    state.meetingRequest = request
    await saveProject(home, state)
    return {
      ok: true,
      text: `已登记会议请求：${topic}（参会 ${request.participants}，${request.rounds} 轮）。宿主会在下一个 /virtualcompany 回合真正开会，你先把议题和期望结论说清楚。`,
    }
  }

  return { ok: false, text: `未知工具：${name}` }
}
