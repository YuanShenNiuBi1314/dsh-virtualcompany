import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { binaryPath, call, ensureCore, stop } from '../lib/rust-core.js'

const skip = binaryPath() === null ? 'virtualcompany-core binary not built (cargo build --release)' : false

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function fixtureHome() {
  // Keep fixtures inside the workspace: the sandbox lets the spawned core write
  // here, while the OS temp directory is denied on Windows.
  await mkdir(nodePath.join(repoRoot, '.test-tmp'), { recursive: true })
  const home = await mkdtemp(nodePath.join(repoRoot, '.test-tmp', 'vc-rust-'))
  const dir = nodePath.join(home, 'projects', 'demo')
  await mkdir(nodePath.join(dir, 'logs', 'tasks'), { recursive: true })
  await writeFile(
    nodePath.join(dir, 'project.json'),
    JSON.stringify({
      slug: 'demo',
      title: '演示公司',
      tasks: [],
      schedule: {
        blocks: [{ id: 'B01', title: '分块一' }],
        tasks: [
          { id: 'T2', title: '低优先', status: 'pending', priority: 1, weight: 1, dueAt: null },
          { id: 'T1', title: '已过期', status: 'pending', priority: 1, weight: 1, dueAt: '2000-01-01T00:00:00Z' },
          { id: 'T3', title: '高优先', status: 'pending', priority: 9, weight: 1, dueAt: null },
          { id: 'T4', title: '已完成', status: 'done', priority: 9, weight: 1, dueAt: null },
        ],
      },
      budget: null,
      messageQueue: [],
    }),
    'utf8',
  )
  await writeFile(
    nodePath.join(dir, 'logs', 'tasks', 'T1.jsonl'),
    `${JSON.stringify({ at: '2026-12-05T09:00:00Z', task: 'T1', agent: 'conductor', event: 'started' })}\n`,
    'utf8',
  )
  return home
}

test('Rust core: orders sorting, budget, message and live', { skip }, async () => {
  const home = await fixtureHome()
  const core = await ensureCore(home)
  assert.notEqual(core, null, 'core should start')

  const orders = await call('/orders', { query: { slug: 'demo' } })
  if (!orders.ok) console.error('DEBUG orders', JSON.stringify(orders), JSON.stringify(core && { port: core.port, home: core.home, alive: core.alive }))
  assert.equal(orders.ok, true)
  const ids = orders.data.rows.map((row) => row.id)
  assert.deepEqual(ids, ['T1', 'T3', 'T4', 'T2'])
  assert.equal(orders.data.rows.find((row) => row.id === 'T1').title, '已过期')

  const budget = await call('/budget', { method: 'POST', query: { slug: 'demo' }, body: { weeklyCny: 10 } })
  if (!budget.ok) console.error('DEBUG budget', JSON.stringify(budget))
  assert.equal(budget.ok, true)
  assert.equal(budget.data.budget.weeklyCny, 10)

  const message = await call('/message', { method: 'POST', query: { slug: 'demo' }, body: { to: 'backend', text: '先停一下', from: '负责人' } })
  assert.equal(message.ok, true)
  assert.match(message.data.entry.prefix, /BROADCAST_MSG/)

  const live = await call('/live', { query: { slug: 'demo' } })
  assert.equal(live.ok, true)
  assert.equal(live.data.live.summary.total, 4)
  assert.equal(live.data.live.tasks.find((row) => row.id === 'T1').notes.length, 1)

  const ops = await call('/ops', { method: 'POST', query: { slug: 'demo' }, body: { taskId: 'T2', action: 'prioritize' } })
  assert.equal(ops.ok, true)
  assert.equal(ops.data.task.priority, 2)

  const bad = await call('/ops', { method: 'POST', query: { slug: 'demo' }, body: { taskId: 'nope', action: 'retry' } })
  assert.equal(bad.ok, false)

  stop()
})

test('Rust core: rejects requests without the token', async () => {
  const home = await fixtureHome()
  const core = await ensureCore(home)
  assert.notEqual(core, null)
  const response = await fetch(`http://127.0.0.1:${core.port}/orders?slug=demo`)
  assert.equal(response.status, 401)
  stop()
})
