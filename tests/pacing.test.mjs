// Budget-aware concurrency pacing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { averageNodeCost, computePacing, DEFAULT_NODE_COST_CNY } from '../lib/pacing.js'

test('averageNodeCost: ignores unpriced/zero entries and falls back to default', () => {
  assert.equal(averageNodeCost(null), DEFAULT_NODE_COST_CNY)
  assert.equal(averageNodeCost([]), DEFAULT_NODE_COST_CNY)
  assert.equal(averageNodeCost([{ cny: 0 }, { cny: 'x' }, { cny: 0.02 }, { cny: 0.04 }]), 0.03)
  assert.equal(averageNodeCost([{ cny: 0 }], 0.05), 0.05)
})

test('computePacing: unlimited or missing quota leaves base concurrency', () => {
  const a = computePacing({ quotaStatus: null, baseConcurrency: 6 })
  assert.deepEqual([a.ok, a.maxConcurrency, a.reason, a.limited], [true, 6, 'no-quota', false])
  const b = computePacing({ quotaStatus: { weeklyBudgetCny: 0, remainingCny: null }, baseConcurrency: 6 })
  assert.deepEqual([b.ok, b.maxConcurrency, b.reason], [true, 6, 'unlimited'])
})

test('computePacing: healthy budget keeps base', () => {
  const p = computePacing({ quotaStatus: { weeklyBudgetCny: 10, remainingCny: 9 }, nodeCostCny: 0.5, baseConcurrency: 8 })
  assert.equal(p.ok, true)
  assert.equal(p.maxConcurrency, 8)
  assert.equal(p.reason, 'budget-ok')
  assert.equal(p.limited, false)
})

test('computePacing: low remaining caps concurrency by affordable node count', () => {
  const p = computePacing({ quotaStatus: { weeklyBudgetCny: 10, remainingCny: 0.35 }, nodeCostCny: 0.1, baseConcurrency: 8 })
  assert.equal(p.ok, true)
  assert.equal(p.maxConcurrency, 3)
  assert.equal(p.reason, 'budget-limited')
  assert.equal(p.limited, true)
  assert.match(p.message, /并发上限 3/)

  // less than one node's estimate but money left → at least one at a time
  const one = computePacing({ quotaStatus: { weeklyBudgetCny: 10, remainingCny: 0.03 }, nodeCostCny: 0.1, baseConcurrency: 8 })
  assert.equal(one.ok, true)
  assert.equal(one.maxConcurrency, 1)
})

test('computePacing: exhausted budget rejects the run', () => {
  const p = computePacing({ quotaStatus: { weeklyBudgetCny: 10, remainingCny: 0 }, baseConcurrency: 8 })
  assert.equal(p.ok, false)
  assert.equal(p.reason, 'exhausted')
  assert.equal(p.maxConcurrency, 0)
  assert.match(p.message, /配额已用尽/)
})

test('computePacing: invalid base/node cost fall back to 8 / default cost', () => {
  const p = computePacing({ quotaStatus: { weeklyBudgetCny: 10, remainingCny: 0.025 }, nodeCostCny: 0, baseConcurrency: 0 })
  // default cost 0.01 → floor(2.5)=2, base 8 → 2
  assert.equal(p.maxConcurrency, 2)
})
