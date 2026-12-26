// resolveChildWorkflow containment and Windows case preservation (contract §2.1).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveChildWorkflow, workflowsDir } from '../lib/workflows.js'

async function withWorkflows(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vcflow-paths-'))
  try {
    const root = workflowsDir(home)
    await mkdir(path.join(root, 'SubDir'), { recursive: true })
    await writeFile(path.join(root, 'Root.vcwf'), 'workflow "root" {}\n', 'utf8')
    await writeFile(path.join(root, 'SubDir', 'MyChild.vcwf'), 'workflow "child" {}\n', 'utf8')
    await fn({ home, root })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('resolveChildWorkflow keeps the on-disk casing of rel (Windows-safe)', async () => {
  await withWorkflows(async ({ home, root }) => {
    const resolved = await resolveChildWorkflow(home, path.join(root, 'Root.vcwf'), 'SubDir/MyChild')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.rel, 'SubDir/MyChild.vcwf')
  })
})

test('resolveChildWorkflow missing-file message keeps the requested casing', async () => {
  await withWorkflows(async ({ home, root }) => {
    const unresolved = await resolveChildWorkflow(home, path.join(root, 'Root.vcwf'), 'SubDir/NoSuchFile')
    assert.equal(unresolved.ok, false)
    assert.equal(unresolved.code, 'missing')
    assert.ok(
      unresolved.reason.includes('SubDir/NoSuchFile.vcwf') || unresolved.reason.includes('SubDir\\NoSuchFile.vcwf'),
      `missing-file message must keep the requested casing: ${unresolved.reason}`,
    )
  })
})

test('resolveChildWorkflow still rejects paths escaping the workflows root', async () => {
  await withWorkflows(async ({ home, root }) => {
    for (const spec of ['../outside', '..\\outside', 'SubDir/../../outside']) {
      const resolved = await resolveChildWorkflow(home, path.join(root, 'Root.vcwf'), spec)
      assert.equal(resolved.ok, false, `${spec} must be rejected`)
      assert.equal(resolved.code, 'escape', `${spec} must be an escape`)
    }
    for (const spec of ['/abs/child', 'C:/abs/child']) {
      const resolved = await resolveChildWorkflow(home, path.join(root, 'Root.vcwf'), spec)
      assert.equal(resolved.ok, false, `${spec} must be rejected`)
      assert.equal(resolved.code, 'absolute', `${spec} must be absolute`)
    }
  })
})
