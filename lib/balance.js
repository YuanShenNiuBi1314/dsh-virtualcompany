/**
 * Provider balance + quota service.
 *
 * Order of preference per provider:
 *   1. a real balance API (DeepSeek, MiniMax wallet, MiniMax plan quota),
 *   2. a console screenshot OCR'd by the local vision model (Zhipu balance,
 *      Alibaba Bailian balance),
 *   3. "unknown", which the scheduler treats as the lowest balance band.
 *
 * Results are cached on disk per project so a schedule refresh does not hammer
 * every console on every call.
 */

import nodePath from 'node:path'
import { readJson, writeJson, nowIso, table } from './util.js'
import { extractAmount, findScreenshot, ocrImage } from './ocr.js'

const DEFAULT_TTL_MS = 10 * 60 * 1000

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms)
}

export function resolveKey(provider, config = {}, env = process.env) {
  const configured = config.apiKey ?? config.key
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  const envName = provider.apiKeyEnv
  if (typeof envName === 'string' && typeof env[envName] === 'string' && env[envName] !== '') return env[envName]
  return null
}

async function getJson(url, key, { timeoutMs = 15_000, headers = {} } = {}) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...headers },
    signal: timeoutSignal(timeoutMs),
  })
  const text = await response.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, ok: response.ok, body, text }
}

/* ------------------------------------------------------------------ parsing */

/** DeepSeek: { is_available, balance_infos: [{ currency, total_balance }] } */
export function parseDeepSeekBalance(body) {
  const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : []
  const cny = infos.find(info => String(info.currency).toUpperCase() === 'CNY')
  const usd = infos.find(info => String(info.currency).toUpperCase() === 'USD')
  const pick = cny ?? usd ?? infos[0]
  if (pick === undefined) return { known: false }
  return {
    known: true,
    amount: Number(pick.total_balance),
    currency: String(pick.currency ?? 'CNY').toUpperCase(),
    granted: pick.granted_balance,
    toppedUp: pick.topped_up_balance,
    available: body?.is_available,
  }
}

/** MiniMax wallet: tolerate several field names. */
export function parseWallet(body) {
  const candidates = [
    body?.available_amount, body?.availableAmount, body?.balance, body?.total_amount,
    body?.data?.available_amount, body?.data?.balance, body?.data?.amount,
  ]
  const amount = candidates.find(value => value !== undefined && Number.isFinite(Number(value)))
  const currency = body?.currency ?? body?.data?.currency ?? 'CNY'
  if (amount === undefined) return { known: false }
  return { known: true, amount: Number(amount), currency: String(currency).toUpperCase() }
}

/**
 * MiniMax Token Plan / M Plan remains. The payload differs by region and plan
 * tier, so this folds any remaining/limit pair it can find and reports a
 * headroom fraction (remaining / total) when one exists.
 */
export function parseQuota(body) {
  const pairs = []
  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    const keys = Object.keys(value)
    const numeric = new Map()
    for (const key of keys) {
      const raw = value[key]
      const number = typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
      if (typeof number === 'number' && Number.isFinite(number)) numeric.set(key.toLowerCase(), number)
    }
    const remainKey = [...numeric.keys()].find(key => /remain|left|available|usable/.test(key))
    const totalKey = [...numeric.keys()].find(key => /total|limit|quota|max/.test(key))
    if (remainKey !== undefined) {
      pairs.push({
        path,
        remaining: numeric.get(remainKey),
        total: totalKey === undefined ? null : numeric.get(totalKey),
        remainKey,
        totalKey: totalKey ?? null,
      })
    }
    for (const key of keys) visit(value[key], `${path}.${key}`)
  }
  visit(body, '')

  const known = pairs.length > 0
  const fractions = pairs.filter(pair => pair.total !== null && pair.total > 0).map(pair => pair.remaining / pair.total)
  const headroom = fractions.length > 0 ? Math.min(...fractions) : null
  return { known, pairs: pairs.slice(0, 12), headroom, weight: pairs.length }
}

/* ------------------------------------------------------------------ service */

export class BalanceService {
  constructor({ home, projectDir = null, config = {}, providers, fx = {}, log = () => {} }) {
    this.home = home
    this.projectDir = projectDir
    this.config = config
    this.providers = providers
    this.fx = fx
    this.log = log
    this.cacheFile = nodePath.join(home, 'state', 'balance.json')
    this.memory = null
  }

  async loadCache() {
    if (this.memory !== null) return this.memory
    this.memory = await readJson(this.cacheFile, { entries: {} })
    return this.memory
  }

  async saveCache() {
    await writeJson(this.cacheFile, this.memory)
  }

  screenshotDirs() {
    const dirs = []
    if (this.projectDir !== null) dirs.push(nodePath.join(this.projectDir, 'balance-shots'))
    dirs.push(nodePath.join(this.home, 'balance-shots'))
    if (typeof this.config.screenshotDir === 'string') dirs.push(this.config.screenshotDir)
    return dirs
  }

  async refreshOne(id, { force = false, allowOcr = true } = {}) {
    const provider = this.providers[id]
    if (provider === undefined) throw new Error(`unknown provider: ${id}`)
    const cache = await this.loadCache()
    const cached = cache.entries[id]
    const ttl = this.config.ttlMs ?? DEFAULT_TTL_MS
    if (!force && cached !== undefined && Date.now() - Date.parse(cached.at) < ttl) return cached

    const entry = await this.probe(provider, { allowOcr })
    cache.entries[id] = entry
    await this.saveCache()
    this.log({ event: 'balance.refresh', provider: id, source: entry.source, known: entry.known, error: entry.error })
    return entry
  }

  async probe(provider, { allowOcr }) {
    const key = resolveKey(provider, this.config.providers?.[provider.id] ?? {})
    const attempts = []
    const urls = [provider.balance?.request?.url, ...(provider.balance?.urlAlternatives ?? [])].filter(Boolean)

    for (const url of urls) {
      try {
        const result = await getJson(url, key, { timeoutMs: this.config.timeoutMs ?? 15_000 })
        attempts.push({ url, status: result.status })
        if (!result.ok) continue
        const parsed = provider.id.startsWith('minimax') && /token_plan|coding_plan/.test(url)
          ? parseQuota(result.body)
          : provider.id === 'deepseek'
            ? parseDeepSeekBalance(result.body)
            : provider.id.startsWith('minimax')
              ? parseWallet(result.body)
              : parseQuota(result.body)
        if (parsed.known) {
          return this.finish(provider, { ...parsed, source: 'api', url, raw: result.body })
        }
      } catch (error) {
        attempts.push({ url, error: error instanceof Error ? error.message : String(error) })
      }
    }

    // Zhipu quota API is separate from its (OCR-only) balance.
    const quotaUrl = provider.balance?.quota?.url
    if (quotaUrl !== undefined) {
      try {
        const result = await getJson(quotaUrl, key)
        attempts.push({ url: quotaUrl, status: result.status })
        if (result.ok) {
          const parsed = parseQuota(result.body)
          if (parsed.known) return this.finish(provider, { ...parsed, source: 'quota-api', url: quotaUrl, raw: result.body })
        }
      } catch (error) {
        attempts.push({ url: quotaUrl, error: error instanceof Error ? error.message : String(error) })
      }
    }

    const needsOcr = provider.balance?.kind === 'ocr' || provider.balance?.ocrUrl !== undefined
    if (allowOcr && needsOcr && this.config.ocr?.enabled !== false) {
      const shot = await findScreenshot(provider.id, this.screenshotDirs())
      if (shot !== null) {
        try {
          const ocr = await ocrImage({ filePath: shot, config: this.config.ocr ?? {} })
          const amount = normalizeOcr(ocr.parsed, ocr.text)
          return this.finish(provider, {
            ...amount,
            source: 'ocr',
            url: shot,
            model: ocr.model,
            raw: ocr.text.slice(0, 2000),
          })
        } catch (error) {
          attempts.push({ ocr: error instanceof Error ? error.message : String(error) })
        }
      } else {
        attempts.push({ ocr: `no screenshot in ${this.screenshotDirs().join(' ; ')}` })
      }
    }

    return this.finish(provider, { known: false, source: 'none', attempts })
  }

  finish(provider, parsed) {
    const amount = Number.isFinite(parsed?.amount) ? parsed.amount : null
    const rate = this.fx[parsed?.currency ?? provider.currency] ?? 1
    const amountCny = parsed?.known === true && amount !== null ? amount * rate : null
    return {
      provider: provider.id,
      label: provider.label,
      at: nowIso(),
      known: parsed?.known === true,
      kind: parsed?.headroom !== undefined && parsed.headroom !== null ? 'quota' : 'currency',
      amount,
      currency: parsed?.currency ?? provider.currency,
      amountCny: amountCny === null ? null : Math.round(amountCny * 100) / 100,
      headroom: parsed?.headroom ?? null,
      source: parsed?.source ?? 'none',
      url: parsed?.url ?? null,
      model: parsed?.model ?? null,
      detail: summarize(parsed),
      attempts: parsed?.attempts ?? [],
      error: parsed?.known === true
        ? null
        : (parsed?.attempts ?? []).some(attempt => attempt.status === 401)
          ? '当前没有可用的 key（余额接口返回 HTTP 401）'
          : 'no readable balance source',
    }
  }

  async refresh({ ids = null, force = false, allowOcr = true } = {}) {
    const targets = ids ?? Object.keys(this.providers).filter(id => this.providers[id].enabled !== false)
    const entries = {}
    for (const id of targets) {
      try {
        entries[id] = await this.refreshOne(id, { force, allowOcr })
      } catch (error) {
        entries[id] = { provider: id, at: nowIso(), known: false, source: 'none', error: error instanceof Error ? error.message : String(error) }
      }
    }
    return entries
  }

  /** Scoring view: normalized rank value per provider. */
  async snapshot({ ids = null, refresh = false } = {}) {
    const targets = ids ?? Object.keys(this.providers)
    const cache = await this.loadCache()
    const entries = {}
    for (const id of targets) {
      let entry = cache.entries[id]
      if (refresh || entry === undefined) entry = await this.refreshOne(id, { force: refresh })
      entries[id] = entry
    }
    const money = Object.values(entries).filter(entry => entry.known && Number.isFinite(entry.amountCny))
    const maxMoney = money.length === 0 ? 0 : Math.max(...money.map(entry => entry.amountCny))
    const out = {}
    for (const [id, entry] of Object.entries(entries)) {
      const headroom = Number.isFinite(entry.headroom) ? entry.headroom : null
      const moneyRatio = entry.amountCny !== null && maxMoney > 0 ? entry.amountCny / maxMoney : null
      const value = entry.kind === 'quota' && headroom !== null ? headroom : moneyRatio
      out[id] = {
        known: entry.known === true && value !== null,
        amountCny: entry.amountCny,
        headroom,
        value,
        kind: entry.kind,
        source: entry.source,
        at: entry.at,
      }
    }
    return out
  }

  /** Format only what is already cached — no network, no OCR. */
  async formatCached() {
    const cache = await this.loadCache()
    const entries = Object.values(cache.entries).filter(entry => entry !== null && entry !== undefined)
    if (entries.length === 0) return '（还没有余额快照：virtualcompany_balance refresh=true 或 virtualcompany_ocr_balance 之后才有）'
    return table(['provider', 'value', 'source', 'at'], entries.map(entry => [
      entry.provider,
      entry.known ? (entry.kind === 'quota' ? `${Math.round((entry.headroom ?? 0) * 100)}%` : `${entry.currency} ${entry.amount}`) : '未知',
      entry.source,
      entry.at,
    ]))
  }

  async format({ refresh = false, ids = null } = {}) {
    const entries = await this.refresh({ ids, force: refresh })
    const rows = Object.values(entries).map(entry => [
      entry.provider,
      entry.known ? (entry.kind === 'quota' ? `${Math.round((entry.headroom ?? 0) * 100)}% 剩余` : `${entry.currency} ${entry.amount}`) : '未知',
      entry.kind === 'quota' ? '额度' : '余额',
      entry.source,
      entry.error === null ? (entry.detail ?? '') : entry.error,
    ])
    return table(['provider', 'value', 'kind', 'source', 'detail'], rows)
  }
}

function normalizeOcr(parsed, text) {
  const candidate = parsed?.available_balance ?? parsed?.balance ?? parsed?.amount
  if (Number.isFinite(Number(candidate))) {
    const currency = /USD|\$|美元/.test(String(parsed?.currency ?? '')) ? 'USD' : 'CNY'
    return { known: true, amount: Number(candidate), currency }
  }
  const fallback = extractAmount(text)
  if (fallback.amount === null) return { known: false }
  return { known: true, amount: fallback.amount, currency: fallback.currency ?? 'CNY' }
}

function summarize(parsed) {
  if (parsed?.known !== true) return ''
  if (parsed.headroom !== undefined && parsed.headroom !== null) {
    return `${Math.round(parsed.headroom * 100)}% remaining across ${parsed.weight ?? parsed.pairs?.length ?? 0} bucket(s)`
  }
  return `${parsed.currency ?? ''} ${parsed.amount}`.trim()
}
