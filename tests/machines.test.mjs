import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { DEFAULT_MACHINES, applyMachineAction, loadMachines, machinesFile, normalizeMachine } from '../lib/machines.js'

function tmpHome() {
  return mkdtempSync(nodePath.join(tmpdir(), 'vcm-'))
}

test('normalizeMachine: valid host/wsl/ssh and rejections', () => {
  assert.deepEqual(normalizeMachine({ id: 'gpu', kind: 'ssh', target: 'user@gpu' }), {
    id: 'gpu', label: 'gpu', kind: 'ssh', target: 'user@gpu', distro: '',
  })
  assert.deepEqual(normalizeMachine({ id: 'wsl2', kind: 'wsl' }), {
    id: 'wsl2', label: 'wsl2', kind: 'wsl', target: '', distro: 'Ubuntu',
  })
  assert.equal(normalizeMachine({ id: 'bad id', kind: 'host' }), null)
  assert.equal(normalizeMachine({ id: 'x', kind: 'ssh' }), null)
  assert.equal(normalizeMachine({ id: 'x', kind: 'docker' }), null)
  assert.equal(normalizeMachine(null), null)
})

test('loadMachines: defaults when the file is missing or corrupt', () => {
  const home = tmpHome()
  try {
    assert.deepEqual(loadMachines(home).machines, DEFAULT_MACHINES)
    mkdirSync(nodePath.join(home, 'virtualcompany-v2'), { recursive: true })
    writeFileSync(machinesFile(home), '{not json', 'utf8')
    assert.deepEqual(loadMachines(home).machines, DEFAULT_MACHINES)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('applyMachineAction: add, reject duplicate, remove, reset', () => {
  const home = tmpHome()
  try {
    const res = applyMachineAction(home, { action: 'add', machine: { id: 'gpu', kind: 'ssh', target: 'user@gpu', label: 'GPU 机器' } })
    assert.equal(res.ok, true)
    assert.equal(res.machines.length, 3)
    assert.equal(res.machines[2].id, 'gpu')
    const dup = applyMachineAction(home, { action: 'add', machine: { id: 'gpu', kind: 'ssh', target: 'user@gpu' } })
    assert.equal(dup.ok, false)
    const persisted = loadMachines(home).machines
    assert.equal(persisted.some((m) => m.id === 'gpu'), true)

    const removed = applyMachineAction(home, { action: 'remove', id: 'gpu' })
    assert.equal(removed.ok, true)
    assert.equal(removed.machines.some((m) => m.id === 'gpu'), false)
    const missing = applyMachineAction(home, { action: 'remove', id: 'gpu' })
    assert.equal(missing.ok, false)

    const bad = applyMachineAction(home, { action: 'add', machine: { id: 'x', kind: 'ssh' } })
    assert.equal(bad.ok, false)

    const reset = applyMachineAction(home, { action: 'reset' })
    assert.equal(reset.ok, true)
    assert.deepEqual(reset.machines, DEFAULT_MACHINES)
    assert.equal(applyMachineAction(home, { action: 'nope' }).ok, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
