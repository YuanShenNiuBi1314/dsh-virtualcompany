import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { addMemory, listMemory, memorySummary } from '../lib/memory.js'
import { OWNER_TOKEN, WORKER_TOKEN, checkToken, ownerSkillMarkdown, workerSkillMarkdown } from '../lib/owner.js'

async function home() {
  return mkdtemp(nodePath.join(tmpdir(), 'vc-owner-'))
}

const state = { slug: 'demo', title: '演示公司', tasks: [], schedule: { blocks: [], tasks: [] } }
const roster = {
  residents: [
    { name: '决策·产品负责人', role: 'planner', model: { provider: 'deepseek', model: 'deepseek-flash' }, duty: '定方向' },
    { name: '工程·后端工程师', role: 'backend', model: { provider: 'deepseek', model: 'deepseek-flash' }, duty: '写代码' },
  ],
  temps: [],
}

test('令牌：负责人 NBmanager、员工 worker，其他一律拒绝', () => {
  assert.equal(checkToken('owner', OWNER_TOKEN), true)
  assert.equal(checkToken('owner', WORKER_TOKEN), false)
  assert.equal(checkToken('worker', WORKER_TOKEN), true)
  assert.equal(checkToken('worker', 'NBmanager'), false)
  assert.equal(checkToken('owner', ''), false)
})

test('技能文件：员工手册含大会发言、消息总线、节点图、临时工；负责人手册额外含管理与配额', () => {
  const worker = workerSkillMarkdown({ state, roster })
  for (const word of ['全体大会', '消息总线', '节点图', '临时工', '更新插件', 'parse 令牌', WORKER_TOKEN]) {
    if (word === 'parse 令牌') continue
    assert.ok(worker.includes(word), `worker skill missing ${word}`)
  }
  assert.ok(worker.includes(WORKER_TOKEN))
  const owner = ownerSkillMarkdown({ state, roster, budget: { weeklyCny: 10, spentCny: 1.5, remainingCny: 8.5 } })
  assert.ok(owner.includes(OWNER_TOKEN))
  assert.ok(owner.includes('管理与沟通技巧'))
  assert.ok(owner.includes('配额'))
  assert.ok(owner.includes('决策·产品负责人'))
  assert.equal(owner.includes(WORKER_TOKEN), true, '负责人手册要能给出员工令牌地址')
})

test('记忆：owner 写入可读，role 作用域独立，汇总计数正确', async () => {
  const dir = await home()
  assert.deepEqual(await listMemory(dir, 'demo', { scope: 'owner' }), { scope: 'owner', count: 0, entries: [] })
  await addMemory(dir, 'demo', { scope: 'owner', text: '用户偏好分批交付' })
  await addMemory(dir, 'demo', { scope: 'backend', text: '接口字段用 camelCase' })
  const owner = await listMemory(dir, 'demo', { scope: 'owner' })
  assert.equal(owner.count, 1)
  assert.equal(owner.entries[0].text, '用户偏好分批交付')
  const backend = await listMemory(dir, 'demo', { scope: 'backend' })
  assert.equal(backend.count, 1)
  const summary = await memorySummary(dir, 'demo', ['backend', 'frontend'])
  assert.equal(summary.owner, 1)
  assert.equal(summary.roles.length, 1)
  assert.equal(summary.total, 2)
})

test('记忆：空文本与超长文本被拒绝', async () => {
  const dir = await home()
  await assert.rejects(() => addMemory(dir, 'demo', { text: '   ' }), /empty/)
  await assert.rejects(() => addMemory(dir, 'demo', { text: 'x'.repeat(2001) }), /too long/)
})
