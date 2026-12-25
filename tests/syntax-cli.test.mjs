// System-level syntax tests through the real Rust `vcflow parse` binary.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveBinary } from '../lib/interpreter.js'
import { validateSource } from '../lib/workflows.js'

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), 'vc2-syn-'))
}

const VALID = `
workflow "demo" {
  input topic = "vc"
  default provider "deepseek"
  default model "deepseek-flash"

  node probe {
    kind "shell"
    machine "ssh:gpu-box"
    command "echo ok"
  }
  node build {
    kind "shell"
    machine "wsl"
    distro "Ubuntu"
    command "cargo test"
  }
  node plan {
    model "pro/deepseek-v4-pro"
    retry 2
    join "all"
    timeout "30s"
    prompt "plan {input.topic}"
  }
  edge start -> probe
  edge probe -> plan when probe.ok
  edge probe -> end otherwise
  edge plan -> build
  edge build -> end
}`

test('the Rust binary is present', () => {
  assert.notEqual(resolveBinary(), null)
})

test('valid workflow parses: name, inputs, defaults, kinds, guards', async () => {
  const home = tempHome()
  try {
    const res = await validateSource(home, VALID)
    assert.equal(res.ok, true, res.error)
    const g = res.graph
    assert.equal(g.name, 'demo')
    assert.deepEqual(g.inputs, [{ name: 'topic', default: 'vc' }])
    assert.equal(g.nodes.length, 3)

    const probe = g.nodes.find(n => n.id === 'probe')
    assert.equal(probe.attrs.kind, 'shell')
    assert.equal(probe.attrs.machine, 'ssh:gpu-box')
    assert.equal(probe.attrs.provider, 'deepseek')
    assert.equal(probe.attrs.model, 'deepseek-flash')

    const build = g.nodes.find(n => n.id === 'build')
    assert.equal(build.attrs.machine, 'wsl')
    assert.equal(build.attrs.distro, 'Ubuntu')

    const plan = g.nodes.find(n => n.id === 'plan')
    assert.equal(plan.attrs.retry, 2)
    assert.equal(plan.attrs.join, 'all')
    assert.equal(plan.attrs.timeout, '30s')
    assert.equal(plan.prompt, 'plan {input.topic}')

    const guarded = g.edges.find(e => e.from === 'probe' && e.to === 'plan')
    assert.equal(guarded.when, 'probe.ok')
    const otherwise = g.edges.find(e => e.from === 'probe' && e.to === 'end')
    assert.equal(otherwise.otherwise, true)
    assert.equal(g.edges.length, 5)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('invalid workflows report clear errors', async () => {
  const home = tempHome()
  try {
    const cases = [
      ['workflow "x" {\n node a { prompt "p" }\n node a { prompt "q" }\n edge start -> a\n}', /duplicate node 'a'/],
      ['workflow "x" {\n node a { prompt "p" }\n edge start -> ghost\n}', /unknown node 'ghost'/],
      ['workflow "x" {\n node a { kind "shell" }\n edge start -> a\n}', /needs a 'command/],
      ['workflow "x" {\n node a { kind "shell" machine "ssh:" command "ls" }\n edge start -> a\n}', /machine must be host\|wsl\|ssh:<host>/],
      ['workflow "x" {\n node a { model "m" }\n edge start -> a\n}', /missing prompt/],
      ['workflow "x" {\n node a { prompt "p" join "some" }\n edge start -> a\n}', /join must be any\|all/],
      ['workflow "x" {\n node a { prompt "p" retry -1 }\n edge start -> a\n}', /retry|expects a value/],
      ['workflow "x" {\n node a { prompt "p" }\n edge start -> a\n edge a -> end otherwise\n}', /otherwise/],
      ['workflow "x" {\n node a { prompt "p" }\n edge start -> a when a.ok &&\n}', /expression|trailing|unexpected/],
      ['workflow "x" {\n node a { kind "weird" prompt "p" }\n edge start -> a\n}', /unknown kind/],
    ]
    for (const [src, pattern] of cases) {
      const res = await validateSource(home, src)
      assert.equal(res.ok, false, `expected failure for: ${src}`)
      assert.match(res.error, pattern)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
