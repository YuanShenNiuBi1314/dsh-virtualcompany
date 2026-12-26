/**
 * vcflow (Rust workflow interpreter) process wrapper.
 *
 * Wire protocol (see rust/src/main.rs):
 *   stdout lines: {"type":"ready","port":N,"token":"T","runId":"..."} then
 *                 {"type":"finished","runId":"..."}
 *   HTTP: GET /status, GET /graph, POST /control, POST /callback, POST /input,
 *         POST /shutdown — every request carries `x-vc-token`.
 *   bridge calls: POST <bridgeUrl>/bridge/node-start | node-cancel | node-inject
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const libDir = path.dirname(fileURLToPath(import.meta.url))
export const pluginRoot = path.resolve(libDir, '..')

/** Locate the vcflow binary: VCFLOW_BIN → <root>/bin/vcflow[.exe] → <root>/vcflow[.exe] */
export function resolveBinary(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0 && existsSync(explicit)) return path.resolve(explicit)
  const env = process.env.VCFLOW_BIN
  if (typeof env === 'string' && env.length > 0 && existsSync(env)) return path.resolve(env)
  const name = process.platform === 'win32' ? 'vcflow.exe' : 'vcflow'
  for (const candidate of [path.join(pluginRoot, 'bin', name), path.join(pluginRoot, name)]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Parse a workflow file through the Rust parser; returns { ok, graph | error }. */
export function parseWorkflow(bin, file) {
  if (bin === null) return { ok: false, error: '找不到 vcflow 解释器二进制（bin/vcflow[.exe]）' }
  const res = spawnSync(bin, ['parse', file, '--json'], { encoding: 'utf8', windowsHide: true })
  if (res.error !== undefined) return { ok: false, error: res.error.message }
  if (res.status !== 0) {
    const message = String(res.stderr ?? res.stdout ?? '').trim() || `vcflow parse exited ${String(res.status)}`
    return { ok: false, error: message }
  }
  try {
    return { ok: true, graph: JSON.parse(res.stdout) }
  } catch (error) {
    return { ok: false, error: `vcflow parse 输出不是 JSON：${error.message}` }
  }
}

export class InterpreterRun {
  /**
   * @param {object} options
   * @param {string} options.bin
   * @param {string} options.file
   * @param {string} options.runId
   * @param {string} options.cwd
   * @param {string} options.token
   * @param {string} options.statePath
   * @param {string} [options.bridgeUrl]
   * @param {string} [options.bridgeToken]
   * @param {number} [options.maxConcurrency]
   * @param {Record<string, string>} [options.inputs]
   * @param {(line: object) => void} [options.onLine]
   * @param {(event: { kind: string, code?: number, error?: string }) => void} [options.onExit]
   */
  constructor(options) {
    this.options = options
    this.port = null
    this.token = options.token
    this.lastState = null
    this.exited = false
    this.process = null
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    // nobody awaits `ready` in failure paths: silence unhandled rejection
    this.ready.catch(() => {})
  }

  start() {
    const o = this.options
    const args = ['run', o.file, '--run-id', o.runId, '--listen', '0', '--token', o.token]
    if (typeof o.statePath === 'string' && o.statePath.length > 0) args.push('--state', o.statePath)
    if (typeof o.bridgeUrl === 'string' && o.bridgeUrl.length > 0) args.push('--bridge', o.bridgeUrl, '--bridge-token', o.bridgeToken ?? '')
    if (typeof o.maxConcurrency === 'number' && o.maxConcurrency > 0) args.push('--max-concurrency', String(o.maxConcurrency))
    for (const [key, value] of Object.entries(o.inputs ?? {})) args.push('--input', `${key}=${value}`)

    this.process = spawn(o.bin, args, { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const lines = createInterface({ input: this.process.stdout })
    lines.on('line', line => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return
      }
      if (parsed.type === 'ready') {
        this.port = parsed.port
        if (typeof parsed.token === 'string' && parsed.token.length > 0) this.token = parsed.token
        this.resolveReady({ port: this.port, token: this.token })
      }
      o.onLine?.(parsed)
    })
    this.process.stderr.on('data', chunk => {
      const text = String(chunk).trim()
      if (text.length > 0) o.onLine?.({ type: 'stderr', text })
    })
    this.process.on('error', error => {
      this.exited = true
      this.rejectReady(error)
      o.onExit?.({ kind: 'error', error: error.message })
    })
    this.process.on('exit', (code, signal) => {
      this.exited = true
      this.rejectReady(new Error(`vcflow exited before ready (code ${String(code)})`))
      o.onExit?.({ kind: 'exit', code: code ?? -1, error: signal === null ? '' : String(signal) })
    })
    return this
  }

  async request(pathname, init = {}) {
    if (this.port === null) await this.ready
    const url = `http://127.0.0.1:${String(this.port)}${pathname}`
    const response = await fetch(url, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-vc-token': this.token,
        ...(init.headers ?? {}),
      },
      signal: init.signal ?? AbortSignal.timeout(8000),
    })
    const text = await response.text()
    let body = null
    try {
      body = text.length > 0 ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }
    if (!response.ok) {
      const error = body?.error ?? `HTTP ${String(response.status)}`
      return { ok: false, error, status: response.status, body }
    }
    return { ok: true, body }
  }

  async status() {
    const result = await this.request('/status')
    if (result.ok && result.body !== null && typeof result.body === 'object') this.lastState = result.body
    return result
  }

  async graph() {
    return this.request('/graph')
  }

  async control(cmd) {
    return this.request('/control', { method: 'POST', body: JSON.stringify(cmd) })
  }

  async input(name, value) {
    return this.request('/input', { method: 'POST', body: JSON.stringify({ name, value }) })
  }

  async callback(payload) {
    return this.request('/callback', { method: 'POST', body: JSON.stringify(payload) })
  }

  async shutdown() {
    try {
      return await this.request('/shutdown', { method: 'POST', body: '{}' })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  kill() {
    if (this.process !== null && !this.exited) {
      try {
        this.process.kill()
      } catch {
        // already dead
      }
    }
  }
}
