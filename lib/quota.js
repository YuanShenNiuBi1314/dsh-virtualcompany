/**
 * Weekly budget + usage ledger for virtualcompany v2.
 *
 * Prices are CNY per 1M tokens and are only defaults — override them with
 * `setPrices()` (persisted in quota.json) when you know a provider's real
 * tariff.  Input cost follows the 80% cache-hit / 20% cache-miss mix used by
 * the rest of the project: (0.8 * cacheIn + 0.2 * in) * tokensIn / 1e6.
 *
 * Token counts come from the subagent result when the host reports `usage`;
 * otherwise they are estimated from prompt/output length and flagged
 * `tokensEstimated: true`.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

export function quotaFile(home) {
  return path.join(home, 'virtualcompany-v2', 'quota.json')
}

export function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/** CNY per 1M tokens.  Keys may be "provider/model", "model" or "provider". */
export const DEFAULT_PRICES = {
  'deepseek-official/deepseek-flash': { in: 2, out: 8, cacheIn: 0.5 },
  'deepseek-official/deepseek-v4-pro': { in: 4, out: 16, cacheIn: 1 },
  'deepseek/deepseek-chat': { in: 2, out: 8, cacheIn: 0.5 },
  'deepseek/deepseek-reasoner': { in: 4, out: 16, cacheIn: 1 },
  'ollama': { in: 0, out: 0, cacheIn: 0 },
  'llama.cpp': { in: 0, out: 0, cacheIn: 0 },
}

function emptyState(now) {
  return { weeklyBudgetCny: 0, weekKey: isoWeekKey(new Date(now)), spentCny: 0, ledger: [], prices: {} }
}

function normalizeState(raw, now) {
  const base = emptyState(now)
  if (raw === null || typeof raw !== 'object') return base
  const state = {
    weeklyBudgetCny: typeof raw.weeklyBudgetCny === 'number' && raw.weeklyBudgetCny > 0 ? raw.weeklyBudgetCny : 0,
    weekKey: typeof raw.weekKey === 'string' && raw.weekKey.length > 0 ? raw.weekKey : base.weekKey,
    spentCny: typeof raw.spentCny === 'number' && raw.spentCny >= 0 ? raw.spentCny : 0,
    ledger: Array.isArray(raw.ledger) ? raw.ledger.filter(e => e !== null && typeof e === 'object') : [],
    prices: raw.prices !== null && typeof raw.prices === 'object' ? raw.prices : {},
  }
  // Roll over to a new ISO week: budget stays, spend resets.
  if (state.weekKey !== base.weekKey) {
    state.weekKey = base.weekKey
    state.spentCny = 0
    state.ledger = []
  }
  return state
}

export function createQuotaStore({ home, log = () => {} }) {
  let state = null

  async function load(now = Date.now()) {
    if (state !== null) return state
    try {
      const text = await fs.readFile(quotaFile(home), 'utf8')
      state = normalizeState(JSON.parse(text), now)
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`[vcflow] quota load failed: ${error instanceof Error ? error.message : String(error)}`)
      state = emptyState(now)
    }
    return state
  }

  async function save() {
    const file = quotaFile(home)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(state, null, 2), 'utf8')
  }

  function priceKey(provider, model) {
    const cleanProvider = typeof provider === 'string' ? provider.trim() : ''
    const cleanModel = typeof model === 'string' ? model.trim() : ''
    const candidates = []
    if (cleanModel.includes('/')) candidates.push(cleanModel)
    if (cleanProvider.length > 0 && cleanModel.length > 0) candidates.push(`${cleanProvider}/${cleanModel}`)
    if (cleanModel.length > 0) candidates.push(cleanModel)
    if (cleanProvider.length > 0) candidates.push(cleanProvider)
    for (const key of candidates) {
      const fromState = state?.prices?.[key]
      if (fromState !== null && typeof fromState === 'object') return { key, price: fromState }
      const fromDefault = DEFAULT_PRICES[key]
      if (fromDefault !== undefined) return { key, price: fromDefault }
    }
    return null
  }

  /** Effective cost in CNY for one call; null price => { cny: 0, priced: false }. */
  async function cost(provider, model, tokensIn, tokensOut) {
    const s = await load()
    const found = priceKey(provider, model)
    if (found === null) return { cny: 0, priced: false, priceKey: null }
    const { price } = found
    const inRate = typeof price.in === 'number' ? price.in : 0
    const outRate = typeof price.out === 'number' ? price.out : 0
    const cacheRate = typeof price.cacheIn === 'number' ? price.cacheIn : inRate
    const effectiveIn = 0.8 * cacheRate + 0.2 * inRate
    const tin = Number.isFinite(tokensIn) && tokensIn > 0 ? tokensIn : 0
    const tout = Number.isFinite(tokensOut) && tokensOut > 0 ? tokensOut : 0
    const cny = (effectiveIn * tin + outRate * tout) / 1_000_000
    return { cny: Math.round(cny * 1e6) / 1e6, priced: true, priceKey: found.key }
  }

  async function status(now = Date.now()) {
    const s = await load(now)
    if (s.weekKey !== isoWeekKey(new Date(now))) {
      s.weekKey = isoWeekKey(new Date(now))
      s.spentCny = 0
      s.ledger = []
    }
    const budget = s.weeklyBudgetCny > 0 ? s.weeklyBudgetCny : 0
    const remaining = budget > 0 ? Math.max(0, Math.round((budget - s.spentCny) * 1e6) / 1e6) : null
    return {
      ok: true,
      weekKey: s.weekKey,
      weeklyBudgetCny: budget,
      spentCny: Math.round(s.spentCny * 1e6) / 1e6,
      remainingCny: remaining,
      usedPct: budget > 0 ? Math.min(100, Math.round((s.spentCny / budget) * 1000) / 10) : null,
      exhausted: budget > 0 && s.spentCny >= budget,
      entries: s.ledger.slice(-20),
      entryCount: s.ledger.length,
      prices: { ...DEFAULT_PRICES, ...s.prices },
    }
  }

  async function check() {
    const info = await status()
    if (info.exhausted) {
      return {
        ok: false,
        exhausted: true,
        remainingCny: 0,
        message: `本周配额已用尽：已用 ¥${info.spentCny} / 预算 ¥${info.weeklyBudgetCny}（${info.weekKey}）。请在面板调高预算或等下周重置。`,
      }
    }
    return { ok: true, exhausted: false, remainingCny: info.remainingCny, message: '' }
  }

  async function setBudget(cny) {
    const s = await load()
    const value = Number(cny)
    if (!Number.isFinite(value) || value < 0) return { ok: false, error: 'weeklyBudgetCny 必须是非负数字' }
    s.weeklyBudgetCny = Math.round(value * 100) / 100
    await save()
    return { ok: true, ...(await status()) }
  }

  async function setPrices(map) {
    const s = await load()
    if (map === null || typeof map !== 'object') return { ok: false, error: 'prices 必须是对象' }
    for (const [key, value] of Object.entries(map)) {
      if (value === null || typeof value !== 'object') continue
      s.prices[key] = {
        in: Number(value.in ?? 0) || 0,
        out: Number(value.out ?? 0) || 0,
        cacheIn: Number(value.cacheIn ?? value.in ?? 0) || 0,
      }
    }
    await save()
    return { ok: true, prices: { ...DEFAULT_PRICES, ...s.prices } }
  }

  async function record(entry = {}) {
    const s = await load()
    const tokensIn = Number.isFinite(entry.tokensIn) ? Math.max(0, Math.round(entry.tokensIn)) : 0
    const tokensOut = Number.isFinite(entry.tokensOut) ? Math.max(0, Math.round(entry.tokensOut)) : 0
    const priced = await cost(entry.provider, entry.model, tokensIn, tokensOut)
    const row = {
      ts: Date.now(),
      runId: entry.runId ?? '',
      node: entry.node ?? '',
      provider: entry.provider ?? '',
      model: entry.model ?? '',
      tokensIn,
      tokensOut,
      tokensEstimated: entry.tokensEstimated === true,
      cny: priced.cny,
      priced: priced.priced,
    }
    s.ledger.push(row)
    if (s.ledger.length > 500) s.ledger = s.ledger.slice(-500)
    s.spentCny = Math.round((s.spentCny + row.cny) * 1e6) / 1e6
    await save()
    return { ok: true, entry: row, spentCny: s.spentCny }
  }

  async function resetSpent() {
    const s = await load()
    s.spentCny = 0
    s.ledger = []
    await save()
    return { ok: true, ...(await status()) }
  }

  return { load, status, check, setBudget, setPrices, record, resetSpent, cost }
}
