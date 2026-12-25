import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const source = readFileSync(path.join(root, 'client.js'), 'utf8')

function loadSerializer() {
  const start = source.indexOf('    function literalText(v) {')
  const end = source.indexOf('    function GraphEditor(')
  assert.ok(start > 0 && end > start, 'serializer functions found in client.js')
  const code = source.slice(start, end)
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${code}; return { literalText, serializeGraph }`)
  return factory()
}

const bin = path.join(root, 'bin', process.platform === 'win32' ? 'vcflow.exe' : 'vcflow')

const sample = {
  name: 'serialize-test',
  inputs: [
    { name: 'topic', default: '虚拟公司 "v2"' },
    { name: 'note', default: '' },
  ],
  nodes: [
    {
      id: 'plan',
      prompt: '请为 {input.topic} 写计划\n要求：换行、引号 "x"、反斜杠 \\ 、制表\t结束',
      attrs: { provider: 'deepseek', model: 'deepseek-flash', retry: 1, temperature: 0.2, timeout: '30s' },
    },
    {
      id: 'build',
      prompt: '按 {nodes.plan.output} 实现',
      attrs: { join: 'any', retry: 0 },
    },
    {
      id: 'sub',
      prompt: '',
      attrs: { kind: 'workflow', workflow: 'child.vcwf' },
    },
  ],
  edges: [
    { from: 'start', to: 'plan', when: null, otherwise: false },
    { from: 'plan', to: 'build', when: 'nodes.plan.ok', otherwise: false },
    { from: 'plan', to: 'build', when: null, otherwise: true },
    { from: 'build', to: 'end', when: null, otherwise: false },
  ],
}

test('serializeGraph round-trips through vcflow parse', () => {
  const { serializeGraph } = loadSerializer()
  const text = serializeGraph(sample)
  const dir = mkdtempSync(path.join(tmpdir(), 'vc2-graph-'))
  try {
    const file = path.join(dir, 'serialize-test.vcwf')
    writeFileSync(file, text, 'utf8')
    const res = spawnSync(bin, ['parse', file, '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0, `vcflow parse failed: ${res.stderr || res.stdout}`)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.name, 'serialize-test')
    assert.deepEqual(parsed.inputs, sample.inputs)
    assert.equal(parsed.nodes.length, 3)
    const plan = parsed.nodes.find((n) => n.id === 'plan')
    assert.equal(plan.prompt, sample.nodes[0].prompt)
    assert.equal(plan.attrs.prompt, sample.nodes[0].prompt)
    assert.equal(plan.attrs.retry, 1)
    assert.equal(plan.attrs.temperature, 0.2)
    assert.equal(plan.attrs.timeout, '30s')
    assert.equal(plan.attrs.provider, 'deepseek')
    assert.equal(plan.attrs.model, 'deepseek-flash')
    const sub = parsed.nodes.find((n) => n.id === 'sub')
    assert.equal(sub.attrs.kind, 'workflow')
    assert.equal(sub.attrs.workflow, 'child.vcwf')
    assert.deepEqual(
      parsed.edges.map((e) => ({ from: e.from, to: e.to, when: e.when === undefined ? null : e.when, otherwise: e.otherwise })),
      sample.edges,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('serializeGraph writes start/end pseudo edges and escapes literals', () => {
  const { serializeGraph, literalText } = loadSerializer()
  assert.equal(literalText('a"b\\c\nd\te'), '"a\\"b\\\\c\\nd\\te"')
  assert.equal(literalText(1), '1')
  assert.equal(literalText(true), 'true')
  const text = serializeGraph({ name: 'x', inputs: [], nodes: [{ id: 'a', prompt: 'p', attrs: {} }], edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'end' }] })
  assert.match(text, /edge start -> a/)
  assert.match(text, /edge a -> end/)
})
