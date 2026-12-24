// Role tokens (owner=NBmanager, worker=worker) and the rendered company view.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_TOKENS, renderAgentView, resolveRole, handleAgentSend } from '../lib/agent-view.js'

test('token resolution: NBmanager=owner, worker=worker, everything else denied', () => {
  assert.equal(DEFAULT_TOKENS.owner, 'NBmanager')
  assert.equal(DEFAULT_TOKENS.worker, 'worker')
  assert.equal(resolveRole('NBmanager'), 'owner')
  assert.equal(resolveRole('worker'), 'worker')
  assert.equal(resolveRole('WORKER'), null)
  assert.equal(resolveRole(''), null)
  assert.equal(resolveRole(undefined), null)
  assert.equal(resolveRole('nbmanager'), null)
})

const snapshot = {
  runId: 'R1',
  name: 'demo',
  running: false,
  state: { nodes: [{ id: 'a', status: 'done', output: 'all good' }, { id: 'b', status: 'failed', error: 'boom' }] },
  events: Array.from({ length: 25 }, (_, i) => ({ type: 'node-start', nodeId: `n${i}`, at: 1700000000000 + i })),
}
const quota = { weekKey: '2026-W52', weeklyBudgetCny: 10, spentCny: 3.5, remainingCny: 6.5 }
const messages = [{ to: 'user', read: false }, { to: 'user', read: true }, { to: 'node', read: false }]

test('worker view: node states + pending clarify + unread, never quota', () => {
  const text = renderAgentView({ role: 'worker', snapshot, quota, clarify: { open: 2 }, messages })
  assert.match(text, /角色：worker/)
  assert.match(text, /流程：demo · run R1 · 已结束/)
  assert.match(text, /- a \[done\] · all good/)
  assert.match(text, /- b \[failed\] · 错误：boom/)
  assert.match(text, /待决澄清：2 轮/)
  assert.match(text, /未读给用户的消息：1（共 3 条记录）/)
  assert.doesNotMatch(text, /本周配额/)
  // worker sees a shorter event tail
  const eventLines = text.split('\n').filter(l => /^\- .* node-start n/.test(l))
  assert.equal(eventLines.length, 8)
})

test('owner view: same plus quota and a longer event tail', () => {
  const text = renderAgentView({ role: 'owner', snapshot, quota, clarify: { open: 1 }, messages })
  assert.match(text, /角色：owner（负责人）/)
  assert.match(text, /令牌：NBmanager/)
  assert.match(text, /本周配额（2026-W52）：预算 ¥10 · 已用 ¥3\.5 · 剩余 ¥6\.5/)
  const eventLines = text.split('\n').filter(l => /^\- .* node-start n/.test(l))
  assert.equal(eventLines.length, 20)
})

test('empty company renders without a run', () => {
  const text = renderAgentView({ role: 'worker', snapshot: null })
  assert.match(text, /当前没有运行过的流程/)
  assert.match(text, /待决澄清：0 轮/)
  assert.match(text, /未读给用户的消息：0（共 0 条记录）/)
})

test('owner with unlimited budget shows 不限', () => {
  const text = renderAgentView({ role: 'owner', snapshot: null, quota: { weekKey: '2026-W52', weeklyBudgetCny: 0, spentCny: 0, remainingCny: null } })
  assert.match(text, /预算 不限 · 已用 ¥0 · 剩余 不限/)
})

test('agent send: worker can message the user', async () => {
  const added = []
  const messages = { add: (m) => { added.push(m); return { ...m, read: false } } }
  const res = await handleAgentSend({ role: 'worker', body: { text: 'hi there' }, messages, manager: null })
  assert.equal(res.status, 200)
  assert.equal(res.ok, true)
  assert.deepEqual(added, [{ from: 'worker', to: 'user', text: 'hi there', runId: undefined }])
})

test('agent send: empty text rejected; missing message store is an error', async () => {
  const res1 = await handleAgentSend({ role: 'owner', body: { text: '   ' }, messages: null, manager: null })
  assert.equal(res1.status, 400)
  assert.equal(res1.ok, false)
  const res2 = await handleAgentSend({ role: 'owner', body: { text: 'x' }, messages: null, manager: null })
  assert.equal(res2.status, 500)
  assert.equal(res2.ok, false)
})

test('agent send: worker cannot message nodes; owner may', async () => {
  const calls = []
  const added = []
  const manager = { sendToNode: async (to, text, runId) => { calls.push([to, text, runId]); return { ok: true, delivered: true } } }
  const messages = { add: (m) => { added.push(m); return m } }
  const denied = await handleAgentSend({ role: 'worker', body: { to: 'n1', text: 'hi' }, messages, manager })
  assert.equal(denied.status, 403)
  assert.equal(calls.length, 0)
  const ok = await handleAgentSend({ role: 'owner', body: { to: 'n1', text: 'hi', runId: 'R1' }, messages, manager })
  assert.equal(ok.status, 200)
  assert.equal(ok.ok, true)
  assert.deepEqual(calls, [['n1', 'hi', 'R1']])
  assert.equal(added[0].from, 'owner')
  assert.equal(added[0].to, 'n1')
})
