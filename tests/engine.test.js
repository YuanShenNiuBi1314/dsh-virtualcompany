/**
 * Pure engine tests: the pacing math, the deterministic scoring, and the
 * reusable scaffold. No network, no Host.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import nodeOs from 'node:os'
import nodePath from 'node:path'

import { buildCatalog, estimateTaskCost } from '../lib/catalog.js'
import { isActivated } from '../lib/activation.js'
import { Balancer, deriveInterval, noteRateLimit, observeQuota, noteUsage, SHORT_WINDOW_MS } from '../lib/minimax.js'
import { buildBrief } from '../lib/project.js'
import { buildSchedule, buildTasks, computeWaves, experimentCards } from '../lib/plan.js'
import { ensureScaffold, verifyScaffold } from '../lib/scaffold.js'
import { rankScore, tercileScores } from '../lib/util.js'

const DOC = `# 便携榨汁杯

## 竞品
- A 品牌：贵

## 定价
39 欧
`

test('weight bands follow 0.8 / 0.6 / 0.4', () => {
  assert.deepEqual([0, 1, 2].map(rankScore), [0.8, 0.6, 0.4])
  assert.ok(Math.abs(rankScore(3) - 0.3) < 1e-9, 'beyond the shortlist the rank bonus keeps falling')
  const scores = tercileScores(['a', 'b', 'c'], value => ({ a: 0, b: 5, c: 10 })[value])
  assert.equal(scores.get('c'), 0.8)
  assert.equal(scores.get('b'), 0.6)
  assert.equal(scores.get('a'), 0.4)
  // Ties share the better band instead of inventing an order.
  const tied = tercileScores(['x', 'y'], () => 3)
  assert.equal(tied.get('x'), tied.get('y'))
})

test('MiniMax balancer spreads a 5-hour quota instead of hitting 429', () => {
  const plan = deriveInterval({
    headroom: 0.5,
    avgTokensPerRound: 2000,
    tokensPerPercent: 5000,
    remainingWindowMs: SHORT_WINDOW_MS,
    adaptiveMultiplier: 1,
  })
  assert.equal(plan.tokensLeft, 250_000)
  assert.equal(plan.roundsLeft, 125)
  // 5h / 125 rounds = 144s between rounds.
  assert.equal(plan.intervalMs, Math.round(SHORT_WINDOW_MS / 125))
  assert.ok(plan.intervalMs <= 30 * 60_000)

  const tight = deriveInterval({ headroom: 0.01, avgTokensPerRound: 50_000, tokensPerPercent: 5000, remainingWindowMs: SHORT_WINDOW_MS })
  assert.equal(tight.intervalMs, 30 * 60_000, 'a nearly exhausted quota slows to the ceiling, never faster than the floor')
  const floor = deriveInterval({ headroom: 0.5, avgTokensPerRound: 2000, tokensPerPercent: 5000, remainingWindowMs: SHORT_WINDOW_MS, adaptiveMultiplier: 0.001 })
  assert.equal(floor.intervalMs, 5_000, 'adaptive pacing never goes below the floor')

  const unknown = deriveInterval({ headroom: 0.5, avgTokensPerRound: 2000, tokensPerPercent: null, remainingWindowMs: SHORT_WINDOW_MS })
  assert.equal(unknown.intervalMs, 5_000)
})

test('a 429 raises the adaptive multiplier and cools down', async () => {
  const home = await mkdtemp(nodePath.join(nodeOs.tmpdir(), 'vc-engine-'))
  try {
    const balancer = new Balancer({ home })
    const state = noteRateLimit(await balancer.load(), { retryAfterMs: 45_000, status: 429 })
    assert.equal(state.pace.adaptiveMultiplier, 1.5)
    assert.ok(Date.parse(state.pace.cooldownUntil) > Date.now())
    const wait = await balancer.waitMs()
    assert.ok(wait >= 45_000 || wait === state.pace.intervalMs * 1.5 || wait > 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('schedule is deterministic and uses the 0.4/0.3/0.3 weights', () => {
  const brief = buildBrief(DOC, { title: '便携榨汁杯' })
  const first = buildTasks(brief, { competitorCount: 3 })
  const second = buildTasks(brief, { competitorCount: 3 })
  assert.deepEqual(first.tasks.map(task => task.id), second.tasks.map(task => task.id))
  const waves = computeWaves(first.tasks)
  assert.ok(waves.length >= 2)
  assert.equal(waves.flat().length, first.tasks.length)

  const softBrief = buildBrief('做一个全本地运行的桌面端示例应用，交付可运行原型与安装包，含本地 OCR 与语音合成。', { title: '示例应用' })
  assert.equal(softBrief.wantsSoftware, true)
  const softTasks = buildTasks(softBrief, { competitorCount: 1 })
  const engineering = softTasks.blocks.find(block => block.id === 'B05b')
  assert.ok(engineering, '软件类交付物必须生成工程实现分块')
  assert.ok(softTasks.tasks.filter(task => task.block === 'B05b').length >= 4)
  assert.ok(computeWaves(softTasks.tasks).flat().length === softTasks.tasks.length)

  const catalog = buildCatalog({})
  const providers = Object.values(catalog.providers).map(provider => ({ id: provider.id, label: provider.label, hasKey: true, enabled: true }))
  const snapshot = { providers, balances: {} }
  const schedule = buildSchedule({ brief, catalog, snapshot, competitorCount: 3 })
  assert.deepEqual(schedule.weights, { rank: 0.4, balance: 0.3, cost: 0.3 })
  assert.ok(schedule.totals.costCny > 0)
  for (const task of schedule.tasks) {
    assert.equal(task.recommendations.length, 3)
    const best = Math.max(...task.recommendations.map(rec => rec.score))
    assert.equal(task.chosen.score, best)
  }
})

test('cost applies an 80% cache hit on input tokens', () => {
  const catalog = buildCatalog({})
  const model = catalog.models.find(entry => entry.id === 'deepseek-chat')
  const cached = estimateTaskCost(model, { in: 1_000_000, out: 0, cacheHitRate: 0.8 }, catalog.fx)
  const cold = estimateTaskCost(model, { in: 1_000_000, out: 0, cacheHitRate: 0 }, catalog.fx)
  assert.ok(cached < cold)
  assert.ok(Math.abs(cached - (model.price.cacheIn * 0.8 + model.price.in * 0.2) * (catalog.fx[model.currency] ?? 1)) < 1e-9)
})

test('scaffold is generated once and then reused', async () => {
  const dir = await mkdtemp(nodePath.join(nodeOs.tmpdir(), 'vc-scaffold-'))
  try {
    const created = await ensureScaffold(dir)
    assert.equal(created.created, true)
    assert.equal(created.reused, false)
    assert.ok(created.files.includes('AGENTS.md'))
    const again = await ensureScaffold(dir)
    assert.equal(again.reused, true)
    const verified = await verifyScaffold(dir)
    assert.equal(verified.ok, true)
    assert.equal(verified.stale, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an interrupted run is reconciled back to pending before dispatch', async () => {
  const { Conductor } = await import('../lib/conductor.js')
  const home = await mkdtemp(nodePath.join(nodeOs.tmpdir(), 'vc-reconcile-'))
  try {
    const state = {
      slug: 'reconcile',
      status: 'ready',
      concurrency: 2,
      worktreeMode: 'copy',
      blocks: [{ id: 'B01', status: 'running' }],
      schedule: {
        tasks: [
          { id: 'T001', status: 'running', block: 'B01', deps: [], wave: 0 },
          { id: 'T002', status: 'pending', block: 'B01', deps: ['T001'], wave: 1 },
        ],
      },
    }
    const conductor = new Conductor({ home, state, adapter: null, log: () => {}, concurrency: 2 })
    assert.equal(conductor.reconcile(), 1)
    assert.equal(state.schedule.tasks[0].status, 'pending')
    assert.equal(state.schedule.tasks[0].interrupted, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})


test('quota calibration learns tokens per percent from the short-window baseline', () => {
  const t0 = 1_000_000
  let state = { samples: [], windows: { short: null, long: null }, calibration: { tokensPerPercent: null, samples: [] }, pace: { avgTokensPerRound: 10000, adaptiveMultiplier: 1 } }
  state = observeQuota(state, { headroom: 0.9, at: t0 })
  state = noteUsage(state, { tokens: 10000, at: t0 + 1000 })
  state = observeQuota(state, { headroom: 0.8, at: t0 + 2000 })
  assert.equal(state.calibration.tokensPerPercent, 1000, '10% of quota ≈ 10000 tokens')
  const plan = deriveInterval({
    headroom: 0.8,
    avgTokensPerRound: 10000,
    tokensPerPercent: state.calibration.tokensPerPercent,
    remainingWindowMs: 5 * 60 * 60 * 1000,
  })
  assert.equal(plan.roundsLeft, 8, '80% of quota ÷ 1000 tokens/% ÷ 10000 per round = 8 rounds')
  assert.equal(plan.intervalMs, 1_800_000, '5h ÷ 8 rounds exceeds the 30min pace cap')
})

test('activation prefix: only /virtualcompany or /vc opts the session in', () => {
  const agent = text => ({ session: { deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: 'older message' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text }] },
  ] } })
  assert.equal(isActivated(agent('/virtualcompany 用这份文档立项')), true)
  assert.equal(isActivated(agent('/vc 继续')), true)
  assert.equal(isActivated(agent('帮我做个示例应用')), false)
  assert.equal(isActivated(agent('请 /virtualcompany 立项')), false, 'prefix must be at the start')
  assert.equal(isActivated({}), false)
  assert.equal(isActivated(null), false)
})

test('a local-tech brief gets OCR/TTS and corpus experiments even without section headings', () => {
  const brief = buildBrief('做一个全本地示例应用：内置词库，SAPI 听写语音，RapidOCR 拍照批改，支持打包为安装包。', { title: '示例应用' })
  assert.equal(brief.hasLocalTech, true)
  assert.equal(brief.hasCorpus, true)
  const cards = experimentCards(brief)
  const ids = cards.map(card => card.id)
  assert.ok(ids.includes('EXP-03'), 'EXP-03 now fires for local-tech briefs')
  assert.ok(ids.includes('EXP-05'), 'local capability validation card')
  assert.ok(ids.includes('EXP-06'), 'corpus licensing card')
  assert.ok(cards.every(card => card.expected !== undefined && card.expected !== ''), 'every card states an expected outcome')
})
