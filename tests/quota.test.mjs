// Quota store + provider intel tests: 80/20 cache pricing, budget gate, week rollover, cards.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createQuotaStore, isoWeekKey, quotaFile } from '../lib/quota.js'
import { cardFile, createProviderIntel } from '../lib/provider-intel.js'

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), 'vc2-quota-'))
}

test('cost uses the 80% cache-hit / 20% cache-miss input mix', async () => {
  const home = tempHome()
  try {
    const store = createQuotaStore({ home })
    // deepseek-flash default: in 2, out 8, cacheIn 0.5 CNY per 1M tokens
    // input: (0.8*0.5 + 0.2*2) = 0.8 CNY per 1M tokens
    const inputOnly = await store.cost('deepseek-official', 'deepseek-flash', 1_000_000, 0)
    assert.equal(inputOnly.priced, true)
    assert.equal(inputOnly.cny, 0.8)
    const both = await store.cost('deepseek-official', 'deepseek-flash', 1_000_000, 1_000_000)
    assert.equal(both.cny, 8.8)
    const recorded = await store.record({ node: 'n1', provider: 'deepseek-official', model: 'deepseek-flash', tokensIn: 1_000_000, tokensOut: 1_000_000 })
    assert.equal(recorded.ok, true)
    assert.equal(recorded.entry.cny, 8.8)
    const status = await store.status()
    assert.equal(status.spentCny, 8.8)
    assert.equal(status.weeklyBudgetCny, 0)
    assert.equal(status.remainingCny, null)
    assert.equal(status.exhausted, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('weekly budget blocks new runs once spent reaches the budget', async () => {
  const home = tempHome()
  try {
    const store = createQuotaStore({ home })
    await store.record({ node: 'n1', provider: 'deepseek-official', model: 'deepseek-flash', tokensIn: 1_000_000, tokensOut: 0 })
    const set = await store.setBudget(0.5)
    assert.equal(set.ok, true)
    assert.equal(set.exhausted, true)
    const gate = await store.check()
    assert.equal(gate.ok, false)
    assert.equal(gate.exhausted, true)
    assert.match(gate.message, /本周配额已用尽/)
    const reset = await store.resetSpent()
    assert.equal(reset.spentCny, 0)
    const gate2 = await store.check()
    assert.equal(gate2.ok, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a new ISO week resets the ledger but keeps the budget', async () => {
  const home = tempHome()
  try {
    mkdirSync(path.join(home, 'virtualcompany-v2'), { recursive: true })
    writeFileSync(quotaFile(home), JSON.stringify({
      weeklyBudgetCny: 10,
      weekKey: '2000-W01',
      spentCny: 9.5,
      ledger: [{ node: 'old', cny: 9.5 }],
      prices: {},
    }))
    const store = createQuotaStore({ home })
    const status = await store.status()
    assert.equal(status.weekKey, isoWeekKey(new Date()))
    assert.equal(status.spentCny, 0)
    assert.equal(status.entryCount, 0)
    assert.equal(status.weeklyBudgetCny, 10)
    assert.equal(status.remainingCny, 10)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('unknown models record zero cost with priced=false; price overrides and free local providers work', async () => {
  const home = tempHome()
  try {
    const store = createQuotaStore({ home })
    const unknown = await store.record({ node: 'u', provider: 'mystery', model: 'm1', tokensIn: 500_000, tokensOut: 500_000 })
    assert.equal(unknown.entry.cny, 0)
    assert.equal(unknown.entry.priced, false)
    await store.setPrices({ 'mystery/m1': { in: 10, out: 20, cacheIn: 2 } })
    const priced = await store.cost('mystery', 'm1', 1_000_000, 1_000_000)
    assert.equal(priced.cny, 0.8 * 2 + 0.2 * 10 + 20)
    const local = await store.cost('ollama', 'qwen3:8b', 1_000_000, 1_000_000)
    assert.equal(local.cny, 0)
    assert.equal(local.priced, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('provider intel lists providers, auto-generates skeleton cards and saves edits', async () => {
  const home = tempHome()
  try {
    const ctx = {
      get: (name) => {
        if (name !== 'llm') return undefined
        return {
          listProviders: async () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'ollama', name: 'Ollama' }],
          listModels: async (id) => (id === 'ollama' ? [{ id: 'qwen3:8b' }] : [{ id: 'deepseek-flash' }]),
        }
      },
    }
    const intel = createProviderIntel({ ctx, home })
    const before = await intel.list()
    assert.equal(before.length, 2)
    assert.equal(before[0].hasCard, false)
    const refreshed = await intel.refresh()
    assert.equal(refreshed.written.length, 2)
    const after = await intel.list()
    assert.equal(after.every(p => p.hasCard), true)
    const card = readFileSync(cardFile(home, 'ollama'), 'utf8')
    assert.match(card, /qwen3:8b/)
    const saved = await intel.save('ollama', '# ollama\n余额：本地免费')
    assert.equal(saved.ok, true)
    const readBack = await intel.read('ollama')
    assert.match(readBack.markdown, /本地免费/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
