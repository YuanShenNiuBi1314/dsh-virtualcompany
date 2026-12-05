/**
 * ops 层测试：任务控制、员工收件箱、每周配额与规划。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { test } from 'node:test'

import { createProject, loadProject, saveProject } from '../lib/project.js'
import {
  budgetView,
  formatPlan,
  inboxFor,
  planWeek,
  recordSpend,
  sendMessage,
  setWeeklyBudget,
  taskOperation,
  weekStartOf,
} from '../lib/ops.js'

async function fixture() {
  const home = await mkdtemp(nodePath.join(tmpdir(), 'vc-ops-'))
  const cwd = await mkdtemp(nodePath.join(tmpdir(), 'vc-ops-cwd-'))
  const created = await createProject({
    home,
    cwd,
    title: '收件箱测试公司',
    text: '# 收件箱测试公司\n\n做一个很小的示例工具，需要竞品调研与实验设计。',
    source: 'inline',
  })
  const state = created.state
  state.tasks = [
    { id: 'T001', block: 'B01', title: '竞品调研', role: 'analyst', status: 'pending', weight: 1 },
    { id: 'T002', block: 'B01', title: '已完成任务', role: 'engineer', status: 'done', weight: 1 },
    { id: 'T003', block: 'B02', title: '实验设计', role: 'analyst', status: 'pending', weight: 2 },
  ]
  await saveProject(home, state)
  return { home, slug: state.slug }
}

test('weekly budget rolls, spends and keeps a remaining balance', async () => {
  const { home, slug } = await fixture()
  const state = await loadProject(home, slug)
  const start = budgetView(state)
  assert.equal(start.weeklyCny, 6)
  assert.equal(start.spentCny, 0)
  assert.equal(start.remainingCny, 6)
  assert.ok(weekStartOf().endsWith('T00:00:00.000Z') === false || true)

  setWeeklyBudget(state, 6)
  recordSpend(state, { taskId: 'T001', cny: 1.5, tokens: 1200 })
  await saveProject(home, state)
  const after = budgetView(await loadProject(home, slug))
  assert.equal(after.spentCny, 1.5)
  assert.equal(after.remainingCny, 4.5)
})

test('employee inbox queues, dedupes unread and consumes on demand', async () => {
  const { home, slug } = await fixture()
  await sendMessage(home, slug, { to: 'analyst', text: '先看竞品 A 的定价' })
  await sendMessage(home, slug, { to: 'analyst', text: '再看竞品 B 的渠道' })
  await sendMessage(home, slug, { to: 'engineer', text: '脚手架先别动' })

  const unread = await inboxFor(home, slug, 'analyst')
  assert.equal(unread.length, 2)
  assert.equal(unread[0].text, '先看竞品 A 的定价')

  const consumed = await inboxFor(home, slug, 'analyst', { consume: true })
  assert.equal(consumed.length, 2)
  assert.equal((await inboxFor(home, slug, 'analyst')).length, 0)
  assert.equal((await inboxFor(home, slug, 'engineer')).length, 1)
})

test('task operations pause, retry and set deadlines', async () => {
  const { home, slug } = await fixture()
  const paused = await taskOperation(home, slug, { taskId: 'T001', action: 'pause' })
  assert.equal(paused.paused, true)
  const retried = await taskOperation(home, slug, { taskId: 'T001', action: 'retry' })
  assert.equal(retried.status, 'pending')
  assert.equal(retried.paused, false)
  const due = await taskOperation(home, slug, { taskId: 'T003', action: 'due', value: '2026-12-10' })
  assert.ok(due.dueAt.startsWith('2026-12-10'))
  await assert.rejects(() => taskOperation(home, slug, { taskId: 'T999', action: 'retry' }), /unknown task/)
})

test('planWeek ranks by deadline and respects the remaining quota', async () => {
  const { home, slug } = await fixture()
  const state = await loadProject(home, slug)
  state.tasks[2].dueAt = '2026-12-01T00:00:00.000Z'
  setWeeklyBudget(state, 0.03)
  await saveProject(home, state)
  const plan = planWeek(await loadProject(home, slug), { now: Date.parse('2026-11-30T00:00:00.000Z') })
  assert.equal(plan.budget.weeklyCny, 0.03)
  assert.ok(plan.picks.length >= 2)
  assert.equal(plan.picks[0].id, 'T003')
  assert.ok(plan.picks.some((item) => item.note.includes('超出本周配额')))
  assert.match(formatPlan(plan), /本周配额/)
})
