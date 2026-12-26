// Agent preset mapping + shell spawn spec (host / WSL / ssh remote machines).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { presetFor, shellSpawnSpec } from '../lib/agents.js'

test('preset mapping: owner=ptc, resident=standard, temp=minimal', () => {
  assert.equal(presetFor({ preset: 'owner' }), 'ptc')
  assert.equal(presetFor({ preset: 'owner_continuous' }), 'ptc')
  assert.equal(presetFor({ preset: 'resident' }), 'standard')
  assert.equal(presetFor({ preset: 'standard' }), 'standard')
  assert.equal(presetFor({ preset: 'resident_standard' }), 'standard')
  assert.equal(presetFor({ preset: 'temp' }), 'minimal')
  assert.equal(presetFor({ preset: 'temporary' }), 'minimal')
  assert.equal(presetFor({ preset: 'minimal' }), 'minimal')
  // unknown / missing preset falls back to the standard resident preset
  assert.equal(presetFor({}), 'standard')
  assert.equal(presetFor({ preset: 'nope' }), 'standard')
})

test('shell spec: native host on win32 uses cmd.exe', () => {
  const spec = shellSpawnSpec({ command: 'echo hi' }, 'C:/work', 'win32')
  assert.equal(spec.file, 'cmd.exe')
  assert.deepEqual(spec.args, ['/d', '/s', '/c', 'echo hi'])
  assert.equal(spec.cwd, 'C:/work')
  assert.equal(spec.remote, null)
})

test('shell spec: native host on linux uses bash -lc', () => {
  const spec = shellSpawnSpec({ command: 'pytest -q' }, '/work', 'linux')
  assert.equal(spec.file, 'bash')
  assert.deepEqual(spec.args, ['-lc', 'pytest -q'])
  assert.equal(spec.cwd, '/work')
})

test('shell spec: wsl uses wsl.exe with base64 script', () => {
  const spec = shellSpawnSpec({ command: 'cargo test', machine: 'wsl', distro: 'Ubuntu-22.04', cwd: '/mnt/c/ws' }, 'C:/fallback', 'win32')
  assert.equal(spec.file, 'wsl.exe')
  assert.deepEqual(spec.args.slice(0, 4), ['-d', 'Ubuntu-22.04', '--', 'bash'])
  assert.equal(spec.args[4], '-c')
  const b64 = Buffer.from('cargo test', 'utf8').toString('base64')
  assert.ok(spec.args[5].includes(b64))
  assert.equal(spec.cwd, '/mnt/c/ws')
  assert.equal(spec.remote, null)
})

test('shell spec: ssh:<host> runs base64 script via ssh BatchMode', () => {
  const spec = shellSpawnSpec({ command: 'nvidia-smi && echo ok', machine: 'ssh:gpu-box', remoteShell: 'bash' }, 'C:/work')
  assert.equal(spec.file, 'ssh')
  assert.equal(spec.args[0], '-o')
  assert.equal(spec.args[1], 'BatchMode=yes')
  assert.equal(spec.args[2], 'gpu-box')
  assert.ok(spec.args[3].startsWith('echo '))
  assert.ok(spec.args[3].includes(Buffer.from('nvidia-smi && echo ok', 'utf8').toString('base64')))
  assert.ok(spec.args[3].endsWith('| base64 -d | bash'))
  assert.equal(spec.remote, 'gpu-box')
})

test('shell spec: ssh:// form accepted, empty host rejected', () => {
  const a = shellSpawnSpec({ command: 'ls', machine: 'ssh://dev@10.0.0.5' })
  assert.equal(a.argv, undefined)
  assert.equal(a.args[2], 'dev@10.0.0.5')
  assert.throws(() => shellSpawnSpec({ command: 'ls', machine: 'ssh:' }), /requires a host/)
  assert.throws(() => shellSpawnSpec({ command: 'ls', machine: 'ssh://' }), /requires a host/)
})

test('concurrent runs with the same nodeId#attempt do not collide on inject', async () => {
  const { createAgentRunner } = await import('../lib/agents.js')
  const sent = []
  let childSeq = 0
  const fakeCtx = {
    get(name) {
      if (name === 'agents') return { create: async () => ({ agent: { id: 'parent-1' }, dispose: () => {} }) }
      if (name === 'subagents') {
        return {
          startActivation: async () => ({ childId: `child-${++childSeq}`, result: new Promise(() => {}) }),
          sendMessage: async (parent, childId, content) => { sent.push({ parent: parent.id, childId, text: content[0].text }) },
          interrupt: () => {},
        }
      }
      return undefined
    },
  }
  const runner = createAgentRunner(fakeCtx)
  const args = { nodeId: 'n1', attempt: 1, prompt: 'p', attrs: { preset: 'resident' }, cwd: 'C:/x', onResult: () => {} }
  await runner.startNode({ ...args, runId: 'runA' })
  await runner.startNode({ ...args, runId: 'runB' })
  assert.equal(await runner.injectNode('n1', 1, 'hello A', 'runA'), true)
  assert.equal(await runner.injectNode('n1', 1, 'hello B', 'runB'), true)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].childId, 'child-1')
  assert.equal(sent[0].text, 'hello A')
  assert.equal(sent[1].childId, 'child-2')
  assert.equal(sent[1].text, 'hello B')
  assert.equal(await runner.cancelNode('n1', 1, 'runA'), true)
  assert.equal(await runner.injectNode('n1', 1, 'gone', 'runA'), false)
  assert.equal(await runner.injectNode('n1', 1, 'still here', 'runB'), true)
  await runner.dispose()
})

test('cancelRun during pending startActivation interrupts/disposes and never calls back', async () => {
  const { createAgentRunner } = await import('../lib/agents.js')
  let resolveActivation
  let resolveResult
  const calls = { interrupt: 0, dispose: 0 }
  const fakeCtx = {
    get(name) {
      if (name === 'agents') {
        return { create: async () => ({ agent: { id: 'parent-1' }, dispose: () => {} }) }
      }
      if (name === 'subagents') {
        return {
          startActivation: () => new Promise(resolve => { resolveActivation = resolve }),
          interrupt: () => { calls.interrupt += 1 },
          sendMessage: async () => {},
        }
      }
      return undefined
    },
  }
  const runner = createAgentRunner(fakeCtx)
  const results = []
  const started = runner.startNode({
    runId: 'r',
    nodeId: 'slow',
    attempt: 1,
    prompt: 'p',
    attrs: { kind: 'agent' },
    onResult: result => results.push(result),
  })
  for (let i = 0; i < 200 && resolveActivation === undefined; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.notEqual(resolveActivation, undefined)
  // The placeholder must already be visible to cancelRun while activation is pending.
  assert.equal(await runner.cancelRun('r'), 1)
  resolveActivation({
    childId: 'child-1',
    result: new Promise(resolve => { resolveResult = resolve }),
    dispose: async () => { calls.dispose += 1 },
  })
  await started
  assert.equal(calls.interrupt, 1)
  assert.equal(calls.dispose, 1)
  resolveResult({ ok: true, finalText: 'late' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(results.length, 0)
  await runner.dispose()
})
