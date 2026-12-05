import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject, loadProject, saveProject } from '../lib/project.js'
import { executeOwnerTool, renderStatus } from '../lib/owner-tools.js'

const home = await mkdtemp(join(tmpdir(), 'vc-owner-tools-'))

try {
  const created = await createProject({
    home,
    title: '负责人工具测试',
    text: '# 负责人工具测试\n\n验证负责人真的能改状态与开会。\n',
  })
  const state = created.state
  state.schedule = {
    blocks: [{ id: 'B01', title: '基线' }],
    tasks: [
      { id: 'T1', title: '写基线', block: 'B01', role: 'backend', status: 'pending', priority: 5, weight: 1 },
      { id: 'T2', title: '写调研', block: 'B01', role: 'researcher', status: 'pending', priority: 9, weight: 1 },
    ],
  }
  await saveProject(home, state)

  const roster = [
    { role: 'backend', name: '工程·后端工程师', kind: 'resident' },
    { role: 'researcher', name: '情报·首席分析师', kind: 'resident' },
  ]

  // 1) status 会报出真实计数
  const status = await executeOwnerTool('vc_status', {}, { home, slug: state.slug, state, roster })
  assert.equal(status.ok, true)
  assert.match(status.text, /任务：2 个/)
  assert.match(status.text, /待执行 2/)

  // 2) 改优先级 + 暂停：写回项目文件
  const bumped = await executeOwnerTool('vc_order_update', { taskId: 'T1', action: 'prioritize' }, { home, slug: state.slug, state, roster })
  assert.equal(bumped.ok, true)
  const paused = await executeOwnerTool('vc_order_update', { taskId: 'T2', action: 'pause' }, { home, slug: state.slug, state, roster })
  assert.equal(paused.ok, true)
  const reloaded = await loadProject(home, state.slug)
  const t1 = reloaded.schedule.tasks.find((task) => task.id === 'T1')
  const t2 = reloaded.schedule.tasks.find((task) => task.id === 'T2')
  assert.equal(t1.priority, 6)
  assert.equal(t2.paused, true)

  // 3) 消息进队列、配额可改、会议请求落盘
  const message = await executeOwnerTool('vc_message', { to: 'all', text: '先做 T1' }, { home, slug: state.slug, state, roster })
  assert.equal(message.ok, true)
  const budget = await executeOwnerTool('vc_budget', { action: 'set', weeklyCny: 10 }, { home, slug: state.slug, state, roster })
  assert.equal(budget.ok, true)
  const meeting = await executeOwnerTool('vc_meeting', { topic: '先做哪个', participants: 'all', rounds: 2 }, { home, slug: state.slug, state, roster })
  assert.equal(meeting.ok, true)
  const after = await loadProject(home, state.slug)
  assert.equal(after.messageQueue.length, 1)
  assert.equal(after.budget.weeklyCny, 10)
  assert.equal(after.meetingRequest.topic, '先做哪个')

  // 4) 未知工具不崩
  const unknown = await executeOwnerTool('vc_nope', {}, { home, slug: state.slug, state, roster })
  assert.equal(unknown.ok, false)

  // 5) renderStatus 是纯文本，不含工具标记
  assert.doesNotMatch(renderStatus(state), /DSML|invoke/)
  console.log('owner tools ok')
} finally {
  await rm(home, { recursive: true, force: true })
}
