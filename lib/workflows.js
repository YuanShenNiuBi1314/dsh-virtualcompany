/**
 * Workflow file store.  Workflows live under `<home>/virtualcompany-v2/workflows/*.vcwf`
 * and are plain text (the vcflow language).  Validation is delegated to the Rust parser.
 */
import { mkdir, readdir, readFile, realpath, stat, writeFile, unlink } from 'node:fs/promises'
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

/**
 * Resolve a child workflow referenced by a `kind "workflow"` node.
 * Paths are relative to the parent workflow's directory and must stay inside
 * the workflows root (checked lexically before stat and again after realpath).
 */
export async function resolveChildWorkflow(home, parentFile, spec) {
  await ensureWorkflowDirs(home)
  const raw = String(spec ?? '').trim()
  if (raw.length === 0) return { ok: false, code: 'empty', reason: 'workflow path is empty' }
  if (raw.includes('\0')) return { ok: false, code: 'invalid', reason: `workflow path contains invalid characters: ${raw}` }
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || /^[\\/]/.test(raw)) {
    return { ok: false, code: 'absolute', reason: `workflow path must be relative to the parent workflow directory: ${raw}` }
  }
  let normalized = raw.replace(/\\/g, '/')
  if (!normalized.toLowerCase().endsWith('.vcwf')) normalized = `${normalized}.vcwf`

  const rootReal = await realpath(workflowsDir(home))
  const parentDirReal = await realpath(path.dirname(parentFile))
  const candidate = path.resolve(parentDirReal, normalized)

  const containedRel = (root, target) => {
    // Containment is compared case-insensitively on Windows, but the returned
    // relative path must preserve the on-disk casing (contract §2.1 step 9).
    const rel = path.relative(root, target)
    const check = process.platform === 'win32' ? path.relative(root.toLowerCase(), target.toLowerCase()) : rel
    if (check === '' || check === '..' || check.startsWith(`..${path.sep}`) || path.isAbsolute(check)) return null
    return rel
  }

  const lexicalRel = containedRel(rootReal, candidate)
  if (lexicalRel === null) {
    return { ok: false, code: 'escape', reason: `workflow path escapes the workflows directory: ${raw}` }
  }
  try {
    const info = await stat(candidate)
    if (!info.isFile()) {
      return { ok: false, code: 'not-file', reason: `workflow file is not a regular file: ${lexicalRel}`, rel: lexicalRel }
    }
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { ok: false, code: 'missing', reason: `workflow file not found: ${lexicalRel}`, rel: lexicalRel }
    }
    return { ok: false, code: 'unreadable', reason: `workflow file cannot be read: ${lexicalRel}`, rel: lexicalRel }
  }
  let real
  try {
    real = await realpath(candidate)
  } catch {
    return { ok: false, code: 'unreadable', reason: `workflow file cannot be read: ${lexicalRel}`, rel: lexicalRel }
  }
  const realRel = containedRel(rootReal, real)
  if (realRel === null) {
    return { ok: false, code: 'escape', reason: `workflow path escapes the workflows directory: ${raw}` }
  }
  return { ok: true, filePath: real, rel: realRel.split(path.sep).join('/') }
}
