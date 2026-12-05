/**
 * Operations layer for a virtual company: task control, employee inbox,
 * weekly budget and planning. Everything here is plain files + JSON so the
 * CLI, the panel and the tests all read the same state.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { loadProject, saveProject } from './project.js'
import { drainBus, readBus } from './bus.js'

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_WEEKLY_CNY = 6

const TASK_ACTIONS = new Set(['pause', 'resume', 'retry', 'cancel', 'prioritize', 'deprioritize', 'due'])

/** Monday 00:00 UTC-ish local week start as ISO date. */
export function weekStartOf(now = Date.now()) {
  const date = new Date(now)
  const day = (date.getDay() + 6) % 7
  date.setDate(date.getDate() - day)
  date.setHours(0, 0, 0, 0)
  return date.toISOString()
}

function weekKey(iso) {
  return String(iso).slice(0, 10)
}

/** Ensure state.budget exists and is rolled to the current week. */
export function rollBudget(state, now = Date.now()) {
  const start = weekStartOf(now)
  const current = state.budget ?? {}
  if (current.weekStart && current.weekStart >= start) return current
  const weeklyCny = Number.isFinite(current.weeklyCny) ? current.weeklyCny : DEFAULT_WEEKLY_CNY
  const budget = {
    weeklyCny,
    weekStart: start,
    spentCny: 0,
    ledger: [],
    note: current.note ?? '',
  }
  state.budget = budget
  return budget
}

export function budgetView(state, now = Date.now()) {
  const budget = rollBudget(state, now)
  const spent = budget.ledger.reduce((sum, entry) => sum + (Number(entry.cny) || 0), 0)
  budget.spentCny = spent
  const remaining = Math.max(0, budget.weeklyCny - spent)
  return {
    weeklyCny: budget.weeklyCny,
    spentCny: Number(spent.toFixed(4)),
    remainingCny: Number(remaining.toFixed(4)),
    weekStart: budget.weekStart,
    note: budget.note ?? '',
    entries: budget.ledger.length,
  }
}

export function recordSpend(state, entry = {}) {
  const budget = rollBudget(state)
  budget.ledger.push({
    at: entry.at ?? new Date().toISOString(),
    taskId: entry.taskId ?? null,
    model: entry.model ?? null,
    cny: Number(entry.cny) || 0,
    tokens: Number(entry.tokens) || 0,
  })
  budget.ledger = budget.ledger.slice(-2000)
  budget.spentCny = budget.ledger.reduce((sum, row) => sum + row.cny, 0)
  return budget
}

export function setWeeklyBudget(state, weeklyCny) {
  const budget = rollBudget(state)
  budget.weeklyCny = Math.max(0, Number(weeklyCny) || 0)
  return budgetView(state)
}

/* ------------------------------------------------------------------ inbox */

/**
 * 收件箱不再落盘：消息直接写进项目状态 state.messageQueue，
 * 由员工开工时读到并作为 messages 字段附加进 prompt（见 lib/bus.js）。
 */

function requireQueue(state, to) {
  if (!Array.isArray(state.messageQueue)) state.messageQueue = []
  return state.messageQueue
}

/** Drop a message from the lead into one employee's / role's inbox. */
export async function sendMessage(home, slug, { to, text, from = '产品负责人', taskId = null }) {
  if (!to) throw new Error('missing recipient')
  const body = String(text ?? '').trim()
  if (!body) throw new Error('empty message')
  const state = await loadProject(home, slug)
  const queue = requireQueue(state, to)
  const entry = {
    id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    from,
    to,
    taskId,
    kind: 'lead',
    text: body,
    prefix: `[BROADCAST_MSG ${from} ${to}]`,
  }
  queue.push(entry)
  await saveProject(home, state)
  return entry
}

export async function readInbox(home, slug, to) {
  const state = await loadProject(home, slug)
  return readBus(state, to)
}

/** Unread messages for a role, optionally consumed (removed from the queue). */
export async function inboxFor(home, slug, role, { consume = false } = {}) {
  const state = await loadProject(home, slug)
  const rows = drainBus(state, role, { consume })
  if (consume && rows.length > 0) await saveProject(home, state)
  return rows
}

/* -------------------------------------------------------------- task ops */

export async function taskOperation(home, slug, { taskId, action, value = null }) {
  if (!TASK_ACTIONS.has(action)) throw new Error(`unknown action: ${action}`)
  const state = await loadProject(home, slug)
  const container = Array.isArray(state.tasks) && state.tasks.length > 0 ? state.tasks : (state.schedule?.tasks ?? [])
  const task = container.find((row) => row.id === taskId)
  if (!task) throw new Error(`unknown task: ${taskId}`)
  if (action === 'pause') {
    if (task.status === 'running') throw new Error('task is running; stop the run first')
    task.paused = true
    task.status = 'pending'
  } else if (action === 'resume') {
    task.paused = false
    task.status = 'pending'
  } else if (action === 'retry') {
    task.paused = false
    task.status = 'pending'
    task.attempts = (task.attempts ?? 0)
    delete task.error
    delete task.result
  } else if (action === 'cancel') {
    task.paused = false
    task.status = 'cancelled'
  } else if (action === 'prioritize') {
    task.priority = (task.priority ?? 0) + 1
  } else if (action === 'deprioritize') {
    task.priority = (task.priority ?? 0) - 1
  } else if (action === 'due') {
    if (!value) throw new Error('due requires an ISO date')
    const when = new Date(value)
    if (Number.isNaN(when.getTime())) throw new Error('due requires a valid ISO date')
    task.dueAt = when.toISOString()
  }
  task.updatedAt = new Date().toISOString()
  await saveProject(home, state)
  return task
}

export function taskLines(state, limit = 40) {
  const tasks = [...(state.tasks ?? [])]
  return tasks.slice(0, limit)
}

/* ------------------------------------------------------------------ plan */

/** Cheap local estimate: average measured task cost, else a conservative default. */
export function averageTaskCost(state) {
  const ledger = state.budget?.ledger ?? []
  if (ledger.length === 0) return 0.02
  const total = ledger.reduce((sum, row) => sum + (Number(row.cny) || 0), 0)
  return Number((total / ledger.length).toFixed(4))
}

function urgency(task, now = Date.now()) {
  if (!task.dueAt) return Number.MAX_SAFE_INTEGER
  return Math.max(0, new Date(task.dueAt).getTime() - now)
}

export function planWeek(state, { now = Date.now(), limit = 12 } = {}) {
  const budget = budgetView(state, now)
  const unit = averageTaskCost(state)
  const container = Array.isArray(state.tasks) && state.tasks.length > 0
    ? state.tasks
    : (state.schedule?.tasks ?? [])
  const open = container.filter(
    (task) => task.status !== 'done' && task.status !== 'cancelled',
  )
  const ranked = [...open].sort((left, right) => {
    const byDue = urgency(left, now) - urgency(right, now)
    if (byDue !== 0) return byDue
    const byPriority = (right.priority ?? 0) - (left.priority ?? 0)
    if (byPriority !== 0) return byPriority
    return (left.weight ?? 1) - (right.weight ?? 1)
  })
  const picks = []
  let running = 0
  for (const task of ranked) {
    if (picks.length >= limit) break
    if (task.status === 'running') {
      picks.push({ ...pick(task), note: '正在运行' })
      continue
    }
    if (running + unit > budget.remainingCny + 1e-9) {
      picks.push({ ...pick(task), note: '超出本周配额，排队' })
      continue
    }
    running += unit
    picks.push({ ...pick(task), note: '本周可执行' })
  }
  return {
    budget,
    unitCny: unit,
    picks,
    overdue: ranked.filter((task) => task.dueAt && new Date(task.dueAt).getTime() < now).map(pick),
  }
}

function pick(task) {
  return {
    id: task.id,
    title: task.title,
    block: task.block,
    role: task.role,
    status: task.status,
    dueAt: task.dueAt ?? null,
    priority: task.priority ?? 0,
    weight: task.weight ?? 1,
    model: task.result?.model ?? task.assigned?.model ?? null,
  }
}

export function formatPlan(plan) {
  const lines = [
    `本周配额 ¥${plan.budget.weeklyCny} · 已用 ¥${plan.budget.spentCny} · 剩余 ¥${plan.budget.remainingCny} · 单任务均价 ¥${plan.unitCny}`,
  ]
  if (plan.overdue.length > 0) {
    lines.push(`逾期 ${plan.overdue.length} 项：${plan.overdue.map((task) => task.id).join(', ')}`)
  }
  for (const item of plan.picks) {
    const due = item.dueAt ? ` 截止 ${String(item.dueAt).slice(0, 10)}` : ''
    lines.push(`${item.id} [${item.status}] ${item.title}${due} — ${item.note}`)
  }
  return lines.join('\n')
}
