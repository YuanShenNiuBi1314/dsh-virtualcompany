/**
 * Workflow file store.  Workflows live under `<home>/virtualcompany-v2/workflows/*.vcwf`
 * and are plain text (the vcflow language).  Validation is delegated to the Rust parser.
 */
import { mkdir, readdir, readFile, stat, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { parseWorkflow, resolveBinary } from './interpreter.js'

export function workflowsDir(home) {
  return path.join(home, 'virtualcompany-v2', 'workflows')
}

export function runsDir(home) {
  return path.join(home, 'virtualcompany-v2', 'runs')
}

/** Reject traversal and odd characters; always returns a bare `*.vcwf` name. */
export function safeWorkflowName(name) {
  const base = path.basename(String(name ?? '').trim())
  if (base.length === 0 || base === '.' || base === '..') return null
  const withExt = base.endsWith('.vcwf') ? base : `${base}.vcwf`
  if (!/^[A-Za-z0-9 _.-]+\.vcwf$/.test(withExt)) return null
  return withExt
}

export async function ensureWorkflowDirs(home) {
  await mkdir(workflowsDir(home), { recursive: true })
  await mkdir(runsDir(home), { recursive: true })
}

export async function listWorkflows(home) {
  await ensureWorkflowDirs(home)
  const names = await readdir(workflowsDir(home))
  const out = []
  for (const name of names) {
    if (!name.endsWith('.vcwf')) continue
    try {
      const info = await stat(path.join(workflowsDir(home), name))
      out.push({ name, title: name.replace(/\.vcwf$/, ''), updatedAt: info.mtimeMs, bytes: info.size })
    } catch {
      // file vanished
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function readWorkflow(home, name) {
  const safe = safeWorkflowName(name)
  if (safe === null) return { ok: false, error: '非法的流程文件名' }
  try {
    const source = await readFile(path.join(workflowsDir(home), safe), 'utf8')
    return { ok: true, name: safe, source }
  } catch (error) {
    return { ok: false, error: `读取失败：${error.message}` }
  }
}

export async function writeWorkflow(home, name, source) {
  const safe = safeWorkflowName(name)
  if (safe === null) return { ok: false, error: '非法的流程文件名' }
  await ensureWorkflowDirs(home)
  await writeFile(path.join(workflowsDir(home), safe), String(source ?? ''), 'utf8')
  return { ok: true, name: safe }
}

export async function deleteWorkflow(home, name) {
  const safe = safeWorkflowName(name)
  if (safe === null) return { ok: false, error: '非法的流程文件名' }
  try {
    await unlink(path.join(workflowsDir(home), safe))
    return { ok: true, name: safe }
  } catch (error) {
    return { ok: false, error: `删除失败：${error.message}` }
  }
}

/**
 * Validate source text by writing a temp workflow and running the Rust parser.
 * The temp file is kept inside the runs dir so the containment rule holds.
 */
export async function validateSource(home, source) {
  await ensureWorkflowDirs(home)
  const bin = resolveBinary()
  if (bin === null) return { ok: false, error: '找不到 vcflow 解释器二进制（bin/vcflow[.exe]）' }
  const temp = path.join(runsDir(home), `.validate-${Date.now().toString(36)}.vcwf`)
  await writeFile(temp, String(source ?? ''), 'utf8')
  try {
    return parseWorkflow(bin, temp)
  } finally {
    try {
      await unlink(temp)
    } catch {
      // ignore
    }
  }
}

export async function readWorkflowGraph(home, name) {
  const file = await readWorkflow(home, name)
  if (!file.ok) return file
  const bin = resolveBinary()
  if (bin === null) return { ok: false, error: '找不到 vcflow 解释器二进制（bin/vcflow[.exe]）' }
  const result = parseWorkflow(bin, path.join(workflowsDir(home), file.name))
  return result.ok ? { ok: true, name: file.name, source: file.source, graph: result.graph } : { ok: false, error: result.error }
}
