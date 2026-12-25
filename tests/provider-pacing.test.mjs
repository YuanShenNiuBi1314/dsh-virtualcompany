import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { createProviderGate, loadProviderPacing, providerPacingFile } from '../lib/provider-pacing.js'

test('loadProviderPacing: missing file returns empty providers', () => {
  const home = mkdtempSync(nodePath.join(tmpdir(), 'vp-'))
  try {
    assert.deepEqual(loadProviderPacing(home), { providers: {} })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('loadProviderPacing: reads valid providers and drops invalid rules', () => {
  const home = mkdtempSync(nodePath.join(tmpdir(), 'vp-'))
  try {
    mkdirSync(nodePath.join(home, 'virtualcompany-v2'))
    writeFileSync(providerPacingFile(home), JSON.stringify({
      providers: {
        minimax: { minIntervalMs: 15000 },
        deepseek: { minIntervalMs: 0 },
        broken: { minIntervalMs: 'abc' },
        negative: { minIntervalMs: -5 },
      },
    }))
    assert.deepEqual(loadProviderPacing(home), { providers: { minimax: { minIntervalMs: 15000 } } })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('createProviderGate: intervalFor uses provider rule, * wildcard and 0 otherwise', () => {
  const gate = createProviderGate({ providers: { minimax: { minIntervalMs: 15000 }, '*': { minIntervalMs: 500 } } })
  assert.equal(gate.intervalFor('minimax'), 15000)
  assert.equal(gate.intervalFor('deepseek'), 500)
  assert.equal(createProviderGate({ providers: {} }).intervalFor('deepseek'), 0)
  assert.equal(gate.intervalFor(''), 0)
  assert.equal(gate.intervalFor(undefined), 0)
})

test('createProviderGate: spaces consecutive starts by minIntervalMs', async () => {
  let clock = 0
  const sleeps = []
  const gate = createProviderGate({
    providers: { minimax: { minIntervalMs: 15000 } },
    now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms },
  })
  assert.equal(await gate.wait('minimax'), 0)
  assert.equal(await gate.wait('minimax'), 15000)
  assert.equal(await gate.wait('minimax'), 15000)
  assert.deepEqual(sleeps, [15000, 15000])
  assert.equal(await gate.wait('other-provider'), 0)
})

test('createProviderGate: concurrent waits for one provider are serialized', async () => {
  let clock = 0
  const gate = createProviderGate({
    providers: { minimax: { minIntervalMs: 15000 } },
    now: () => clock,
    sleep: async ms => { clock += ms },
  })
  const results = await Promise.all([gate.wait('minimax'), gate.wait('minimax'), gate.wait('minimax')])
  assert.deepEqual(results, [0, 15000, 15000])
})
