// `kind "workflow"` child-workflow nodes: input inheritance, output selection,
// failure propagation, path safety, depth/cycle detection and cascade cancel.
// These tests drive the real vcflow interpreter (VCFLOW_BIN) with a fake ctx:
// every scenario uses shell nodes only, so no DSH subagent service is needed.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createRunManager } from '../lib/run-manager.js'
import { parseWorkflow, resolveBinary } from '../lib/interpreter.js'
import { runsDir } from '../lib/workflows.js'

const POLL_MS = 25
const platformSleep = process.platform === 'win32'
  ? 'ping -n 4 127.0.0.1 >nul & echo late>late-marker.txt'
  : 'sleep 3; echo late > late-marker.txt'

function guardSupport() {
  const bin = resolveBinary()
  if (bin === null) return false
  const dir = mkdtempSync(path.join(tmpdir(), 'vcflow-node-guard-'))
  try {
    const file = path.join(dir, 'guard.vcwf')
    writeFileSync(file, [
      'workflow "guard" {',
      '  input a = "1"',
      '  node call {',
      '    kind "workflow"',
      '    workflow "x"',
      '    inputs { a "2" }',
      '    output "y"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
      '}',
    ].join('\n'), 'utf8')
    return parseWorkflow(bin, file).ok === true
  } catch {
    return false
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

const supported = guardSupport()
const skip = supported ? false : 'set VCFLOW_BIN to the rebuilt vcflow'

const CHILD_WORKFLOW = (workflowName, nodeText) => `workflow "${workflowName}" {\n${nodeText}\n}\n`

async function workspace(files) {
  const home = mkdtempSync(path.join(tmpdir(), 'vcflow-node-'))
  const wfDir = path.join(home, 'virtualcompany-v2', 'workflows')
  mkdirSync(wfDir, { recursive: true })
  for (const [name, source] of Object.entries(files)) {
    const target = path.join(wfDir, name)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, source, 'utf8')
  }
  return { home, wfDir }
}

function managerFor(home, extra = {}) {
  const logs = []
  const manager = createRunManager({
    ctx: { get: () => undefined },
    home,
    log: text => logs.push(String(text)),
    pollIntervalMs: POLL_MS,
    ...extra,
  })
  return { manager, logs }
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  throw new Error(`timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`)
}

function nodeOf(snap, id) {
  return (snap?.state?.nodes ?? []).find(node => node.id === id)
}

function eventOf(snap, type, predicate = () => true) {
  return (snap?.events ?? []).find(event => event.type === type && predicate(event))
}

async function runRoot(manager, file, opts = {}, nodeId = 'call') {
  const started = await manager.start({ file, ...opts })
  assert.equal(started.ok, true, `start ${file} failed: ${JSON.stringify(started)}`)
  const runId = started.snapshot.runId
  return await waitFor(() => {
    const snap = manager.snapshot()
    if (snap.runId !== runId || snap.running) return null
    const node = nodeOf(snap, nodeId)
    return node === undefined ? null : { snap, node }
  }, `${file} root to finish`)
}

async function dispose(manager) {
  await Promise.race([
    manager.dispose(),
    new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('dispose() hung for 10s')), 10000)
      timer.unref?.()
    }),
  ])
}

function readRunFile(home, runId) {
  const file = path.join(runsDir(home), `${runId}.json`)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

test('workflow node: child inherits parent inputs and applies node input overrides', { skip }, async () => {
  const { home } = await workspace({
    'root.vcwf': CHILD_WORKFLOW('root', [
      '  input brief = "A"',
      '  input keep = "K"',
      '  node call {',
      '    kind "workflow"',
      '    workflow "child"',
      '    inputs { brief = "B"; flag true; n 2 }',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'child.vcwf': CHILD_WORKFLOW('child', [
      '  input brief = "x"',
      '  input keep = "y"',
      '  input flag = "false"',
      '  input n = "0"',
      '  node echo {',
      '    kind "shell"',
      '    command "echo {input.brief}-{input.keep}-{input.flag}-{input.n}"',
      '  }',
      '  edge start -> echo',
      '  edge echo -> end',
    ].join('\n')),
  })
  const { manager, logs } = managerFor(home)
  try {
    const { snap, node } = await runRoot(manager, 'root', { inputs: { brief: 'A' } })
    assert.equal(node.status, 'done', `node error: ${node.error}; logs: ${logs.join(' | ')}`)
    assert.equal(node.output, '## echo\nB-K-true-2')
    assert.deepEqual(snap.state.inputs, { brief: 'A', keep: 'K' })

    const childEvent = eventOf(snap, 'child.started', event => event.nodeId === 'call')
    assert.ok(childEvent, 'root events include child.started')
    assert.equal(childEvent.parentRunId, snap.runId)
    assert.equal(childEvent.file, 'child')

    const payload = await waitFor(() => {
      const read = readRunFile(home, childEvent.childRunId)
      return read !== null && read.state !== null ? read : null
    }, 'child state file')
    assert.equal(payload.parentRunId, snap.runId)
    assert.equal(payload.parentNodeId, 'call')
    assert.deepEqual(payload.state.inputs, { brief: 'B', keep: 'K', flag: 'true', n: '2' })
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
  }
})

test('workflow node: prototype-named inputs are inherited, overridden and forwarded', { skip }, async () => {
  const { home } = await workspace({
    'protoroot.vcwf': CHILD_WORKFLOW('protoroot', [
      '  input __proto__ = "inherited"',
      '  input plain = "keep"',
      '  node over {',
      '    kind "workflow"',
      '    workflow "protochild"',
      '    inputs { __proto__ "override"; constructor "ctor" }',
      '  }',
      '  node inherit {',
      '    kind "workflow"',
      '    workflow "protochild"',
      '  }',
      '  edge start -> over',
      '  edge over -> inherit',
      '  edge inherit -> end',
    ].join('\n')),
    'protochild.vcwf': CHILD_WORKFLOW('protochild', [
      '  input __proto__ = "default"',
      '  input constructor = "defaultctor"',
      '  input plain = "defaultplain"',
      '  node echo {',
      '    kind "shell"',
      '    command "echo {input.plain}"',
      '  }',
      '  edge start -> echo',
      '  edge echo -> end',
    ].join('\n')),
  })
  const { manager, logs } = managerFor(home)
  try {
    const { snap, node } = await runRoot(manager, 'protoroot', {}, 'inherit')
    assert.equal(node.status, 'done', `node error: ${node.error}; logs: ${logs.join(' | ')}`)
    const rootInputs = snap.state.inputs
    assert.equal(Object.prototype.hasOwnProperty.call(rootInputs, '__proto__'), true)
    assert.equal(rootInputs.__proto__, 'inherited')

    const overEvent = eventOf(snap, 'child.started', event => event.nodeId === 'over')
    const inheritEvent = eventOf(snap, 'child.started', event => event.nodeId === 'inherit')
    assert.ok(overEvent, 'over child started')
    assert.ok(inheritEvent, 'inherit child started')

    const over = await waitFor(() => {
      const read = readRunFile(home, overEvent.childRunId)
      return read !== null && read.state !== null ? read : null
    }, 'over child state file')
    assert.equal(Object.prototype.hasOwnProperty.call(over.state.inputs, '__proto__'), true)
    assert.equal(over.state.inputs.__proto__, 'override')
    assert.equal(over.state.inputs.constructor, 'ctor')
    assert.equal(over.state.inputs.plain, 'keep')

    const inherit = await waitFor(() => {
      const read = readRunFile(home, inheritEvent.childRunId)
      return read !== null && read.state !== null ? read : null
    }, 'inherit child state file')
    assert.equal(Object.prototype.hasOwnProperty.call(inherit.state.inputs, '__proto__'), true)
    assert.equal(inherit.state.inputs.__proto__, 'inherited')
    assert.equal(inherit.state.inputs.plain, 'keep')
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
  }
})

test('workflow node: output selects a child node, default output lists all edge.end sources', { skip }, async () => {
  const { home } = await workspace({
    'selected.vcwf': CHILD_WORKFLOW('selected', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "firstchild"',
      '    output "first"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'firstchild.vcwf': CHILD_WORKFLOW('firstchild', [
      '  node first {',
      '    kind "shell"',
      '    command "echo A"',
      '  }',
      '  node second {',
      '    kind "shell"',
      '    command "echo B"',
      '  }',
      '  edge start -> first',
      '  edge first -> second',
      '  edge second -> end',
    ].join('\n')),
    'default.vcwf': CHILD_WORKFLOW('default', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "branching"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'branching.vcwf': CHILD_WORKFLOW('branching', [
      '  node a {',
      '    kind "shell"',
      '    command "echo A"',
      '  }',
      '  node b {',
      '    kind "shell"',
      '    command "echo B"',
      '  }',
      '  edge start -> a',
      '  edge a -> b',
      '  edge a -> end',
      '  edge b -> end',
    ].join('\n')),
    'single.vcwf': CHILD_WORKFLOW('single', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "one"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'one.vcwf': CHILD_WORKFLOW('one', [
      '  node b {',
      '    kind "shell"',
      '    command "echo B"',
      '  }',
      '  edge start -> b',
      '  edge b -> end',
    ].join('\n')),
  })
  const { manager, logs } = managerFor(home)
  try {
    const selected = await runRoot(manager, 'selected')
    assert.equal(selected.node.status, 'done', `error: ${selected.node.error}; logs: ${logs.join(' | ')}`)
    assert.equal(selected.node.output, 'A')

    const branching = await runRoot(manager, 'default')
    assert.equal(branching.node.status, 'done', `error: ${branching.node.error}`)
    assert.equal(branching.node.output, '## a\nA\n\n## b\nB')

    const single = await runRoot(manager, 'single')
    assert.equal(single.node.status, 'done', `error: ${single.node.error}`)
    assert.equal(single.node.output, '## b\nB')
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
  }
})

test('workflow node: child parse errors and unfinished children fail the parent node', { skip }, async () => {
  const { home } = await workspace({
    'syntaxroot.vcwf': CHILD_WORKFLOW('syntaxroot', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "badchild"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'badchild.vcwf': 'workflow "badchild" {\n  node a {\n',
    'proberoot.vcwf': CHILD_WORKFLOW('proberoot', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "probe"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'probe.vcwf': CHILD_WORKFLOW('probe', [
      '  node probe {',
      '    kind "shell"',
      '    command "exit 1"',
      '  }',
      '  edge start -> probe',
      '  edge probe -> end when probe.ok',
    ].join('\n')),
  })
  const { manager, logs } = managerFor(home)
  try {
    const syntax = await runRoot(manager, 'syntaxroot')
    assert.equal(syntax.node.status, 'failed')
    assert.match(syntax.node.error, /childRunId=/)
    assert.match(syntax.node.error, /workflow parse failed/)
    const syntaxFinished = eventOf(syntax.snap, 'child.finished', event => event.nodeId === 'call')
    assert.ok(syntaxFinished, 'child.finished event recorded')
    assert.equal(syntaxFinished.ok, false)
    assert.equal(syntaxFinished.error, syntax.node.error)

    const probe = await runRoot(manager, 'proberoot')
    assert.equal(probe.node.status, 'failed', `logs: ${logs.join(' | ')}`)
    assert.match(probe.node.error, /childRunId=/)
    assert.match(probe.node.error, /without reaching end \(endReached=0\)/)
    const probeFinished = eventOf(probe.snap, 'child.finished', event => event.nodeId === 'call')
    assert.ok(probeFinished, 'child.finished event recorded')
    assert.equal(probeFinished.ok, false)
    assert.equal(probeFinished.error, probe.node.error)
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
  }
})

test('workflow node: path escape, absolute, missing and normalised relative paths', { skip }, async () => {
  const escapeCwd = mkdtempSync(path.join(tmpdir(), 'vcflow-node-cwd-'))
  const evil = CHILD_WORKFLOW('evil', [
    '  node write {',
    '    kind "shell"',
    '    command "echo ran > escaped.txt"',
    '  }',
    '  edge start -> write',
    '  edge write -> end',
  ].join('\n'))
  const { home } = await workspace({
    'escape.vcwf': CHILD_WORKFLOW('escape', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "../evil"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'absolute.vcwf': CHILD_WORKFLOW('absolute', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "C:/vcflow-evil"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'missing.vcwf': CHILD_WORKFLOW('missing', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "nope"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'normalised.vcwf': CHILD_WORKFLOW('normalised', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "sub/../ok"',
      '    output "echo"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'ok.vcwf': CHILD_WORKFLOW('ok', [
      '  node echo {',
      '    kind "shell"',
      '    command "echo OK"',
      '  }',
      '  edge start -> echo',
      '  edge echo -> end',
    ].join('\n')),
  })
  // The escaped workflow lives outside workflows/ and must never be parsed or run.
  writeFileSync(path.join(home, 'virtualcompany-v2', 'evil.vcwf'), evil, 'utf8')
  const { manager, logs } = managerFor(home)
  try {
    const escape = await runRoot(manager, 'escape', { cwd: escapeCwd })
    assert.equal(escape.node.status, 'failed', `logs: ${logs.join(' | ')}`)
    assert.match(escape.node.error, /escapes the workflows directory/)

    const absolute = await runRoot(manager, 'absolute', { cwd: escapeCwd })
    assert.equal(absolute.node.status, 'failed')
    assert.match(absolute.node.error, /must be relative/)

    const missing = await runRoot(manager, 'missing', { cwd: escapeCwd })
    assert.equal(missing.node.status, 'failed')
    assert.match(missing.node.error, /not found/)

    const normalised = await runRoot(manager, 'normalised')
    assert.equal(normalised.node.status, 'done', `error: ${normalised.node.error}`)
    assert.equal(normalised.node.output, 'OK')

    assert.equal(existsSync(path.join(escapeCwd, 'escaped.txt')), false, 'escaped workflow was not executed')
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
    rmSync(escapeCwd, { recursive: true, force: true })
  }
})

test('workflow node: depth limit, self reference and ancestor cycle detection', { skip }, async () => {
  const { home } = await workspace({
    'shallow.vcwf': CHILD_WORKFLOW('shallow', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "leaf"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'leaf.vcwf': CHILD_WORKFLOW('leaf', [
      '  node echo {',
      '    kind "shell"',
      '    command "echo leaf"',
      '  }',
      '  edge start -> echo',
      '  edge echo -> end',
    ].join('\n')),
    'root.vcwf': CHILD_WORKFLOW('root', [
      '  node call {',
      '    kind "workflow"',
      '    workflow "root"',
      '  }',
      '  edge start -> call',
      '  edge call -> end',
    ].join('\n')),
    'a.vcwf': CHILD_WORKFLOW('a', [
      '  node callb {',
      '    kind "workflow"',
      '    workflow "b"',
      '  }',
      '  edge start -> callb',
      '  edge callb -> end',
    ].join('\n')),
    'b.vcwf': CHILD_WORKFLOW('b', [
      '  node calla {',
      '    kind "workflow"',
      '    workflow "a"',
      '  }',
      '  edge start -> calla',
      '  edge calla -> end',
    ].join('\n')),
  })
  const { manager: shallowManager, logs: shallowLogs } = managerFor(home, { maxWorkflowDepth: 0 })
  const { manager } = managerFor(home)
  try {
    const shallow = await runRoot(shallowManager, 'shallow')
    assert.equal(shallow.node.status, 'failed', `logs: ${shallowLogs.join(' | ')}`)
    assert.match(shallow.node.error, /nesting depth 1 exceeds limit 0/)

    const self = await runRoot(manager, 'root')
    assert.equal(self.node.status, 'failed')
    assert.match(self.node.error, /recursion cycle: root\.vcwf -> root\.vcwf/)

    const a = await runRoot(manager, 'a', {}, 'callb')
    assert.equal(a.snap.state.run.endReached > 0, true)
    const childEvent = eventOf(a.snap, 'child.started', event => event.nodeId === 'callb')
    assert.ok(childEvent, 'a started child b')
    const bFailed = await waitFor(() => {
      const payload = readRunFile(home, childEvent.childRunId)
      const events = payload?.state?.events
      if (!Array.isArray(events)) return null
      return events.find(event => event.kind === 'node.failed' && /recursion cycle: a\.vcwf -> b\.vcwf -> a\.vcwf/.test(String(event.error ?? ''))) ?? null
    }, 'b run file node.failed cycle event')
    assert.equal(bFailed.node, 'calla')
  } finally {
    await dispose(shallowManager)
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
  }
})

test('workflow node: killing a child node cancels its subtree; killing the root ends the whole tree', { skip }, async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vcflow-node-cancel-'))
  const { home } = await workspace({
    'cancelroot.vcwf': CHILD_WORKFLOW('cancelroot', [
      '  node sub {',
      '    kind "workflow"',
      '    workflow "slowchild"',
      '  }',
      '  edge start -> sub',
      '  edge sub -> end',
    ].join('\n')),
    'slowchild.vcwf': CHILD_WORKFLOW('slowchild', [
      '  node slow {',
      '    kind "shell"',
      `    command "${platformSleep}"`,
      '  }',
      '  edge start -> slow',
      '  edge slow -> end',
    ].join('\n')),
  })
  const { manager, logs } = managerFor(home)
  const marker = path.join(cwd, 'late-marker.txt')
  try {
    // 1) kill the workflow node by id → child tree cancelled, shell never finishes
    const started = await manager.start({ file: 'cancelroot', cwd })
    assert.equal(started.ok, true, JSON.stringify(started))
    const rootRunId = started.snapshot.runId
    const childStarted = await waitFor(
      () => eventOf(manager.snapshot(), 'child.started', event => event.nodeId === 'sub'),
      'child.started',
    )
    const childRunId = childStarted.childRunId
    await waitFor(() => nodeOf(manager.snapshot(), 'sub')?.status === 'running', 'root sub running')
    await waitFor(() => {
      const payload = readRunFile(home, childRunId)
      return payload?.state?.nodes?.some(node => node.id === 'slow' && node.status === 'running') === true
    }, 'child slow running')

    const kill = await manager.control({ op: 'kill', node: 'sub' })
    assert.equal(kill.ok, true, `kill node result: ${JSON.stringify(kill)}`)

    const finishedSnap = await waitFor(() => {
      const snap = manager.snapshot()
      return snap.running || snap.runId !== rootRunId ? null : snap
    }, 'root run to finish after kill')
    assert.equal(nodeOf(finishedSnap, 'sub')?.status, 'failed')
    const childFinished = eventOf(finishedSnap, 'child.finished', event => event.childRunId === childRunId)
    assert.ok(childFinished, `child.finished event; events: ${JSON.stringify(finishedSnap.events)}; logs: ${logs.join(' | ')}`)
    assert.equal(childFinished.ok, false)
    assert.match(childFinished.error, /cancelled/)

    await new Promise(resolve => setTimeout(resolve, 4000))
    assert.equal(existsSync(marker), false, 'cancelled child shell must not write the late marker')

    // 2) kill the root with no node → whole tree ends, child is cancelled too
    const second = await manager.start({ file: 'cancelroot', cwd })
    assert.equal(second.ok, true, JSON.stringify(second))
    const secondRunId = second.snapshot.runId
    const secondChild = await waitFor(
      () => eventOf(manager.snapshot(), 'child.started', event => event.nodeId === 'sub'),
      'second child.started',
    )
    await waitFor(() => nodeOf(manager.snapshot(), 'sub')?.status === 'running', 'second root sub running')
    await waitFor(() => {
      const payload = readRunFile(home, secondChild.childRunId)
      return payload?.state?.nodes?.some(node => node.id === 'slow' && node.status === 'running') === true
    }, 'second child slow running')

    const killRoot = await manager.control({ op: 'kill' })
    assert.equal(killRoot.ok, true, `kill root result: ${JSON.stringify(killRoot)}`)
    const killedSnap = await waitFor(() => {
      const snap = manager.snapshot()
      return snap.running || snap.runId !== secondRunId ? null : snap
    }, 'root run to finish after kill root')
    assert.equal(killedSnap.endReason, 'killed')
    const secondFinished = eventOf(killedSnap, 'child.finished', event => event.childRunId === secondChild.childRunId)
    assert.ok(secondFinished, `second child.finished event; events: ${JSON.stringify(killedSnap.events)}`)
    assert.equal(secondFinished.ok, false)
    assert.match(secondFinished.error, /cancelled/)

    await new Promise(resolve => setTimeout(resolve, 4000))
    assert.equal(existsSync(marker), false, 'root kill must cancel the child shell before it writes the marker')
  } finally {
    await dispose(manager)
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})
