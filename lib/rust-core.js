import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import nodePath from 'node:path'

/**
 * Node adapter for the Rust core (virtualcompany-core).
 *
 * The Rust binary owns every hot path: project state reads, order ordering,
 * weekly quota roll-up, live-log aggregation and the small mutations the panel
 * performs. Node keeps only the DSH-facing adapter (tools, routes, client).
 *
 * If the binary is missing or dies, `available()` returns false and callers fall
 * back to the JavaScript implementations, so the plugin never hard-fails.
 */

const BINARY_NAME = process.platform === 'win32' ? 'virtualcompany-core.exe' : 'virtualcompany-core'
const START_TIMEOUT_MS = 8000

let core = null
let starting = null
let lastError = ''

function candidatePaths() {
  const here = nodePath.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const packageRoot = nodePath.resolve(here, '..')
  const repoRoot = nodePath.resolve(packageRoot, '..')
  const paths = []
  if (typeof process.env.VC_CORE_BIN === 'string' && process.env.VC_CORE_BIN !== '') paths.push(process.env.VC_CORE_BIN)
  paths.push(nodePath.join(packageRoot, 'core', BINARY_NAME))
  paths.push(nodePath.join(repoRoot, 'virtualcompany-core', 'target', 'release', BINARY_NAME))
  paths.push(nodePath.join(repoRoot, 'virtualcompany-core', 'target', 'debug', BINARY_NAME))
  return paths
}

export function binaryPath() {
  for (const candidate of candidatePaths()) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function available() {
  return core !== null && core.alive
}

export function status() {
  return {
    available: available(),
    binary: binaryPath() ?? null,
    pid: core?.pid ?? null,
    port: core?.port ?? null,
    error: lastError,
  }
}

async function spawnCore(home) {
  const binary = binaryPath()
  if (binary === null) {
    lastError = 'virtualcompany-core binary not found (run: cargo build --release in virtualcompany-core)'
    return null
  }
  if (process.env.VC_CORE === '0') return Promise.resolve(null)
  const child = spawn(binary, ['--home', home], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  })
  const instance = { child, port: 0, token: '', alive: true, pid: child.pid, home }
  let buffer = ''
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const timer = setTimeout(() => rejectReady(new Error('core start timeout')), START_TIMEOUT_MS)

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.startsWith('LISTEN ')) instance.port = Number(line.slice(7))
      if (line.startsWith('TOKEN ')) instance.token = line.slice(6)
      if (instance.port > 0 && instance.token !== '') {
        clearTimeout(timer)
        resolveReady(instance)
      }
      index = buffer.indexOf('\n')
    }
  })
  child.stderr.on('data', (chunk) => {
    lastError = chunk.toString('utf8').trim().slice(0, 500)
  })
  // Never hold the parent event loop open: the core is a helper, not a daemon
  // the host should wait on (tests and one-shot CLI calls must be able to exit).
  child.unref()
  if (typeof child.stdout.unref === 'function') child.stdout.unref()
  if (typeof child.stderr.unref === 'function') child.stderr.unref()
  child.on('exit', (code) => {
    instance.alive = false
    if (core === instance) core = null
    lastError = `core exited (code ${code ?? 'null'})`
  })
  child.on('error', (error) => {
    instance.alive = false
    lastError = error.message
    rejectReady(error)
  })
  return ready
}

let queue = Promise.resolve()

export async function ensureCore(home) {
  const run = async () => {
    if (available() && core.home === home) return core
    if (core !== null) stop()
    const instance = await spawnCore(home)
    if (instance !== null) core = instance
    return instance
  }
  queue = queue.then(run, run)
  return queue
}

export async function call(path, { method = 'GET', query = {}, body = null } = {}) {
  const instance = core
  if (instance === null || !instance.alive) return { ok: false, error: 'core not running', core: false }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && `${value}` !== '') params.set(key, `${value}`)
  }
  const suffix = params.toString() === '' ? '' : `?${params.toString()}`
  try {
    const response = await fetch(`http://127.0.0.1:${instance.port}${path}${suffix}`, {
      method,
      headers: { 'x-vc-token': instance.token, 'content-type': 'application/json' },
      body: body === null ? undefined : JSON.stringify(body),
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) return { ok: false, error: payload?.error ?? `core http ${response.status}`, core: true }
    return { ok: true, data: payload }
  } catch (error) {
    lastError = error.message
    return { ok: false, error: error.message, core: true }
  }
}

export function stop() {
  if (core !== null && core.alive) {
    core.child.kill()
    core = null
  }
}
