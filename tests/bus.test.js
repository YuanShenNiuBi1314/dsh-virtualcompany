import test from 'node:test'
import assert from 'node:assert/strict'
import nodePath from 'node:path'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { createProject, loadProject, projectDir, saveProject } from '../lib/project.js'
import { drainBus, postBusMessage, readBus, renderBus, rolesOf } from '../lib/bus.js'
import { runMeeting, renderMeeting } from '../lib/meeting.js'
import { loadTeam, saveTeam, seedResidents, RESIDENT_TEMPLATES } from '../lib/team.js'
import { Conductor } from '../lib/conductor.js'

async function setup() {
  const home = await mkdtemp(nodePath.join(tmpdir(), 'vc-bus-'))
  const { state } = await createProject({ home, cwd: home, title: '总线测试', text: '# 总线测试\n\n验证同僚消息与会议。' })
  const team = await loadTeam(home)
  const employees = seedResidents(team, state.slug, state)
  await saveTeam(home, team)
  return { home, state, employees }
}

test('花名册：旧 5 人花名册自动升级到 20 人并保留自定义名', async () => {
  const home = await mkdtemp(nodePath.join(tmpdir(), 'vc-roster-'))
  const { state } = await createProject({ home, cwd: home, title: '升级测试', text: '# 升级测试\n\n验证旧花名册补齐。' })
  const legacy = [
    { id: 'emp-planner-1', name: '产品负责人', role: 'planner', section: '决策', duty: '旧职责', kind: 'resident', model: { provider: 'deepseek', model: 'deepseek-chat' }, memory: [], domainVisible: false },
    { id: 'emp-researcher-2', name: '我自己起的名字', role: 'researcher', section: '情报', duty: '旧职责', kind: 'resident', model: { provider: 'deepseek', model: 'deepseek-chat' }, memory: [], domainVisible: false },
    { id: 'emp-backend-3', name: '工程师', role: 'backend', section: '工程', duty: '旧职责', kind: 'resident', model: { provider: 'bailian', model: 'deepseek-flash' }, memory: [], domainVisible: false },
  ]
  const team = await loadTeam(home)
  team.companies[state.slug] = { slug: state.slug, employees: legacy }
  const employees = seedResidents(team, state.slug, state)
  assert.equal(employees.length, 20)
  assert.equal(employees.find(e => e.role === 'planner').name, '决策·产品负责人')
  assert.equal(employees.find(e => e.role === 'researcher').name, '我自己起的名字')
  assert.equal(employees.find(e => e.role === 'backend').model.provider, 'deepseek')
  assert.equal(employees.find(e => e.role === 'backend').model.model, 'deepseek-flash')
  assert.equal(employees.find(e => e.role === 'frontend').name, '工程·前端工程师')
  assert.deepEqual(employees.find(e => e.role === 'frontend').model, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(new Set(employees.map(e => e.id)).size, 20)
})

test('花名册：20 位常驻员工按部门·职级命名', () => {
  assert.equal(RESIDENT_TEMPLATES.length, 20)
  const names = RESIDENT_TEMPLATES.map(tpl => tpl.name)
  assert.equal(new Set(names).size, 20)
  for (const name of names) assert.match(name, /·/)
  const roles = RESIDENT_TEMPLATES.map(tpl => tpl.role)
  assert.equal(new Set(roles).size, 20)
})

test('消息总线：消息存在 state 里、不写文件；定向读到即删，广播每人各读一次', async () => {
  const { home, state, employees } = await setup()
  assert.ok(rolesOf(state).length >= 0)
  postBusMessage(state, { from: '负责人', to: 'backend', text: '接口字段改 camelCase', roles: employees.map(e => e.role) })
  postBusMessage(state, { from: 'reviewer', to: 'all', text: '今晚冻结提交', roles: employees.map(e => e.role) })
  assert.equal(state.messageQueue.length, 2)

  // 不落盘：项目目录里没有 inbox 文件
  await assert.rejects(() => readFile(nodePath.join(projectDir(home, state.slug), 'inbox', 'backend.jsonl'), 'utf8'), /ENOENT/)

  const first = drainBus(state, 'backend')
  assert.equal(first.length, 2)
  assert.ok(first.some(entry => entry.prefix === '[BROADCAST_MSG 负责人 backend]'))
  assert.ok(first.some(entry => entry.text === '今晚冻结提交'))

  const again = drainBus(state, 'backend')
  assert.equal(again.length, 0)
  assert.equal(state.messageQueue.length, 1)

  const other = drainBus(state, 'frontend')
  assert.equal(other.length, 1)
  assert.equal(other[0].text, '今晚冻结提交')

  const rendered = renderBus(first).join('\n')
  assert.match(rendered, /他人对话（messages 字段）/)
  assert.match(rendered, /BROADCAST_MSG 负责人 backend/)
  assert.match(rendered, /"text": "接口字段改 camelCase"/)
  assert.ok(employees.length === 20)
  assert.equal(readBus(state, 'nobody').filter(entry => entry.to !== 'all').length, 0)
})

test('会议：独立上下文、两轮发言、记录落盘', async () => {
  const { home, state, employees } = await setup()
  const calls = []
  const adapter = {
    available: () => true,
    async start({ label, prompt, task }) {
      calls.push({ label, prompt, task })
      const role = label.split(':')[2]
      const round = Number(label.split(':')[3].slice(1))
      return {
        name: label,
        childId: `child-${role}-${round}`,
        result: Promise.resolve({ output: [{ type: 'text', text: `【${role}】第${round}轮发言：同意落地，但风险在缓存。` }] }),
      }
    },
  }
  const picked = employees.slice(0, 3).map(employee => ({
    name: employee.name,
    role: employee.role,
    section: employee.section,
    duty: employee.duty,
    provider: employee.model?.provider,
    model: employee.model?.model,
  }))
  const meeting = await runMeeting({ home, state, adapter, topic: '是否上线离线词库', participants: picked, rounds: 2, concurrency: 2 })
  assert.equal(meeting.rounds, 2)
  assert.equal(meeting.transcript.length, 6)
  assert.equal(calls.length, 6)
  const secondRound = calls.filter(call => call.label.endsWith('r2'))
  assert.equal(secondRound.length, 3)
  assert.match(secondRound[0].prompt, /上一轮其他人的观点/)
  assert.equal(calls[0].task.chosen.provider, 'deepseek')

  const file = await readFile(meeting.path, 'utf8')
  assert.match(file, /# 会议：是否上线离线词库/)
  assert.match(file, /## 第 2 轮/)
  assert.match(file, /决策·产品负责人/)
  assert.ok(state.meetings.length === 1)
  assert.equal(state.meetings[0].opinions, 6)
  assert.match(renderMeeting(meeting), /参会|发言/)
  assert.ok(nodePath.isAbsolute(meeting.path))
  assert.ok(meeting.path.startsWith(projectDir(home, state.slug)))
})

test('会议：未知参会者报错，空议题报错', async () => {
  const { home, state, employees } = await setup()
  const adapter = { available: () => true, async start() { throw new Error('should not start') } }
  await assert.rejects(
    () => runMeeting({ home, state, adapter, topic: '  ', participants: employees.slice(0, 1) }),
    /议题/,
  )
  await assert.rejects(
    () => runMeeting({ home, state, adapter, topic: '测试', participants: [] }),
    /参会者/,
  )
  const reloaded = await loadProject(home, state.slug)
  assert.equal((reloaded.meetings ?? []).length, 0)
})

test('派发任务时把他人对话作为 messages 字段附加给子智能体', async () => {
  const { home, state, employees } = await setup()
  postBusMessage(state, { from: 'reviewer', to: 'backend', text: '字段改 camelCase', roles: employees.map(e => e.role) })
  state.schedule = { tasks: [], blocks: [] }
  const task = {
    id: 'T900', title: '冒烟任务', role: 'backend', block: 'B01', status: 'pending',
    priority: 5, weight: 1, deps: [], chosen: { provider: 'deepseek', model: 'deepseek-chat' },
  }
  state.schedule.tasks.push(task)
  await saveProject(home, state)

  const seen = []
  const adapter = {
    available: () => true,
    async start(args) {
      seen.push(args)
      return { name: 'smoke-child', childId: 'child-smoke', result: new Promise(() => {}) }
    },
  }
  const conductor = new Conductor({ home, state, adapter, log: () => {}, concurrency: 1 })
  await conductor.startTask(task)
  try {
    assert.equal(seen.length, 1)
    assert.match(seen[0].prompt, /他人对话（messages 字段）/)
    assert.match(seen[0].prompt, /字段改 camelCase/)
    assert.equal(Array.isArray(task.messages), true)
    assert.equal(task.messages.length, 1)
    assert.equal(state.messageQueue.length, 0)
  } finally {
    conductor.stop()
  }
})
