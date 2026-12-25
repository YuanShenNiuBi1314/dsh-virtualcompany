/**
 * Per-provider start spacing (MiniMax token-plan style balancer).
 *
 * Config lives in `<home>/virtualcompany-v2/provider-pacing.json`:
 *   { "providers": { "minimax": { "minIntervalMs": 15000 }, "*": { "minIntervalMs": 0 } } }
 *
 * Every subagent start for a provider waits until at least `minIntervalMs`
 * has passed since the previous start for that provider. Waiting happens on the
 * JS side before `subagents.startActivation`; the bridge replies immediately so
 * the Rust interpreter's 10s HTTP timeout is not affected.
 */
import { existsSync, readFileSync } from 'node:fs'
import nodePath from 'node:path'

export function providerPacingFile(home) {
  return nodePath.join(home, 'virtualcompany-v2', 'provider-pacing.json')
}

function normalizeProviders(raw) {
  const providers = {}
  if (raw === null || typeof raw !== 'object') return { providers }
  const source = raw.providers !== null && typeof raw.providers === 'object' ? raw.providers : raw
  for (const [id, rule] of Object.entries(source)) {
    if (rule === null || typeof rule !== 'object') continue
    const ms = Number(rule.minIntervalMs)
    if (Number.isFinite(ms) && ms > 0) providers[id] = { minIntervalMs: Math.floor(ms) }
  }
  return { providers }
}

/** Load provider pacing config; missing/broken file → { providers: {} }. */
export function loadProviderPacing(home, log = () => {}) {
  const file = providerPacingFile(home)
  try {
    if (!existsSync(file)) return { providers: {} }
    return normalizeProviders(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    log(`[vcflow] provider-pacing.json unreadable: ${error instanceof Error ? error.message : String(error)}`)
    return { providers: {} }
  }
}

export function createProviderGate({ providers = {}, now = () => Date.now(), sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const rules = providers !== null && typeof providers === 'object' ? providers : {}
  const nextAt = new Map()
  const chains = new Map()

  function intervalFor(provider) {
    if (typeof provider !== 'string' || provider.length === 0) return 0
    const rule = rules[provider] ?? rules['*']
    if (rule === null || typeof rule !== 'object') return 0
    const ms = Number(rule.minIntervalMs)
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0
  }

  async function waitUnlocked(provider) {
    const interval = intervalFor(provider)
    if (interval <= 0) return 0
    const due = nextAt.get(provider) ?? 0
    const t = now()
    let waited = 0
    if (t < due) {
      waited = due - t
      await sleep(waited)
    }
    nextAt.set(provider, now() + interval)
    return waited
  }

  /** Serialized per provider: concurrent starts for one provider are spaced out. */
  function wait(provider) {
    const key = String(provider ?? '')
    const previous = chains.get(key) ?? Promise.resolve()
    const current = previous.then(() => waitUnlocked(key), () => waitUnlocked(key))
    chains.set(key, current.then(() => undefined, () => undefined))
    return current
  }

  return { wait, intervalFor }
}
