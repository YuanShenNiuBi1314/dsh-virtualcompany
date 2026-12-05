/**
 * MiniMax Token Plan (M Plan) balancer.
 *
 * The plan has two independent windows — a 5-hour window and a 7-day window —
 * that start on first use and refresh at the end of the window regardless of
 * usage. Quota limits and request-rate limits are counted separately, so a run
 * can be throttled with 429 while plenty of quota remains. The balancer's job is
 * to pace rounds so the quota lasts the window instead of letting a 429 stop the
 * whole company.
 *
 * Model:
 *   tokensPerPercent — measured tokens of model work per 1% of plan quota
 *   tokensLeft       = headroom * 100 * tokensPerPercent
 *   roundsLeft       = tokensLeft / avgTokensPerRound
 *   interval         = clamp(remainingWindowMs / roundsLeft, min, max)
 *
 * Calibration is conservative: never synthetic-load by default, only sample the
 * quota endpoint and fold in real usage from the gateway.
 */

import nodePath from 'node:path'
import { readJson, writeJson, nowIso, formatDuration, clamp } from './util.js'

export const SHORT_WINDOW_MS = 5 * 60 * 60 * 1000
export const LONG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function defaultBalancer() {
  return {
    version: 1,
    provider: 'minimax-plan',
    calibration: {
      tokensPerPercent: null,
      samples: [],
      calibratedAt: null,
      shortWindow: { observed: 0, complete: false },
      longWindow: { observed: 0, complete: false },
    },
    pace: {
      avgTokensPerRound: 12_000,
      intervalMs: 15_000,
      adaptiveMultiplier: 1,
      cooldownUntil: null,
      updatedAt: null,
    },
    windows: { short: null, long: null },
    samples: [],
    events: [],
  }
}

/**
 * Pure pacing calculation.
 * @returns {{intervalMs:number, roundsLeft:number|null, tokensLeft:number|null, reason:string}}
 */
export function deriveInterval(input) {
  const opts = { minIntervalMs: 5_000, maxIntervalMs: 30 * 60 * 1000, ...(input.options ?? {}) }
  const { headroom, avgTokensPerRound, tokensPerPercent, remainingWindowMs } = input
  const adaptive = input.adaptiveMultiplier ?? 1
  if (!Number.isFinite(headroom) || headroom === null) {
    return { intervalMs: opts.minIntervalMs, roundsLeft: null, tokensLeft: null, reason: 'no quota headroom yet — minimum pace' }
  }
  if (!Number.isFinite(tokensPerPercent) || tokensPerPercent === null || tokensPerPercent <= 0) {
    return { intervalMs: Math.round(opts.minIntervalMs * adaptive), roundsLeft: null, tokensLeft: null, reason: 'quota not calibrated — minimum pace' }
  }
  const tokensLeft = headroom * 100 * tokensPerPercent
  const roundsLeft = avgTokensPerRound > 0 ? tokensLeft / avgTokensPerRound : null
  if (roundsLeft === null || roundsLeft <= 0) {
    return { intervalMs: opts.minIntervalMs, roundsLeft: null, tokensLeft, reason: 'round cost unknown' }
  }
  const evenPace = Math.max(0, remainingWindowMs) / roundsLeft
  const intervalMs = clamp(Math.round(evenPace * adaptive), opts.minIntervalMs, opts.maxIntervalMs)
  return {
    intervalMs,
    roundsLeft: Math.round(roundsLeft),
    tokensLeft: Math.round(tokensLeft),
    reason: `spread ${Math.round(headroom * 100)}% quota over ${formatDuration(remainingWindowMs)} (≈${Math.round(roundsLeft)} rounds left)`,
  }
}

/** Fold a quota sample into window bookkeeping and calibration. */
export function observeQuota(state, { headroom, at = Date.now(), source = 'api' }) {
  const next = structuredClone(state)
  next.samples.push({ at, headroom, source })
  next.samples = next.samples.slice(-500)
  const last = next.windows.short
  if (last === null || last === undefined) {
    next.windows.short = { startedAt: at, endsAt: at + SHORT_WINDOW_MS, baselineHeadroom: headroom }
  } else if (headroom > last.baselineHeadroom + 0.2) {
    // Headroom jumped back up → the short window rolled over.
    next.windows.short = { startedAt: at, endsAt: at + SHORT_WINDOW_MS, baselineHeadroom: headroom }
  }
  if (next.windows.long === null || next.windows.long === undefined) {
    next.windows.long = { startedAt: at, endsAt: at + LONG_WINDOW_MS, baselineHeadroom: headroom }
  }
  // Calibrate against the current 5-hour window's starting headroom: the drop
  // so far, paired with every token sample recorded inside that window.
  const window = next.windows.short
  const spentPct = (window.baselineHeadroom - headroom) * 100
  const tokens = next.calibration.samples
    .filter(sample => sample.at >= window.startedAt)
    .reduce((sum, sample) => sum + sample.tokens, 0)
  if (spentPct > 0.5 && tokens > 0) {
    next.calibration.tokensPerPercent = Math.round(tokens / spentPct)
    next.calibration.calibratedAt = nowIso()
  }
  return next
}

/** Record real model usage and adjust the pace. */
export function noteUsage(state, { tokens, at = Date.now() }) {
  const next = structuredClone(state)
  next.calibration.samples.push({ at, tokens })
  next.calibration.samples = next.calibration.samples.slice(-2000)
  const recent = next.calibration.samples.slice(-40)
  const avg = recent.reduce((sum, sample) => sum + sample.tokens, 0) / Math.max(1, recent.length)
  if (avg > 0) next.pace.avgTokensPerRound = Math.round(avg)
  const window = next.windows.short ?? { endsAt: at + SHORT_WINDOW_MS }
  const plan = deriveInterval({
    headroom: next.samples.at(-1)?.headroom ?? null,
    avgTokensPerRound: next.pace.avgTokensPerRound,
    tokensPerPercent: next.calibration.tokensPerPercent,
    remainingWindowMs: window.endsAt - at,
    adaptiveMultiplier: next.pace.adaptiveMultiplier,
    options: next.options ?? {},
  })
  next.pace.intervalMs = plan.intervalMs
  next.pace.updatedAt = nowIso()
  return next
}

/** Record a 429 (or success) and update the adaptive multiplier + cooldown. */
export function noteRateLimit(state, { retryAfterMs = 30_000, status = 429, at = Date.now() }) {
  const next = structuredClone(state)
  next.events.push({ at, status, retryAfterMs })
  next.events = next.events.slice(-200)
  if (status === 429) {
    next.pace.adaptiveMultiplier = Math.min(4, (next.pace.adaptiveMultiplier ?? 1) * 1.5)
    next.pace.cooldownUntil = new Date(at + retryAfterMs).toISOString()
  } else {
    next.pace.adaptiveMultiplier = Math.max(1, (next.pace.adaptiveMultiplier ?? 1) * 0.95)
  }
  next.pace.updatedAt = nowIso()
  return next
}

export class Balancer {
  constructor({ home, log = () => {} }) {
    this.file = nodePath.join(home, 'state', 'minimax-balancer.json')
    this.log = log
    this.state = null
  }

  async load() {
    if (this.state !== null) return this.state
    this.state = { ...defaultBalancer(), ...(await readJson(this.file, {})) }
    return this.state
  }

  async save() {
    await writeJson(this.file, this.state)
  }

  async observe({ headroom, source = 'api' }) {
    this.state = observeQuota(await this.load(), { headroom, source })
    await this.save()
    return this.state
  }

  async usage(tokens) {
    this.state = noteUsage(await this.load(), { tokens })
    await this.save()
    return this.state
  }

  async rateLimited({ retryAfterMs, status }) {
    this.state = noteRateLimit(await this.load(), { retryAfterMs, status })
    await this.save()
    return this.state
  }

  /** Milliseconds still to wait before the next round. */
  async waitMs(now = Date.now()) {
    const state = await this.load()
    const cooldown = state.pace.cooldownUntil === null ? 0 : Date.parse(state.pace.cooldownUntil) - now
    return Math.max(0, Math.max(cooldown, state.pace.intervalMs))
  }

  async plan(now = Date.now()) {
    const state = await this.load()
    const headroom = state.samples.at(-1)?.headroom ?? null
    const window = state.windows.short ?? { endsAt: now + SHORT_WINDOW_MS }
    return {
      ...deriveInterval({
        headroom,
        avgTokensPerRound: state.pace.avgTokensPerRound,
        tokensPerPercent: state.calibration.tokensPerPercent,
        remainingWindowMs: window.endsAt - now,
        adaptiveMultiplier: state.pace.adaptiveMultiplier,
      }),
      headroom,
      avgTokensPerRound: state.pace.avgTokensPerRound,
      tokensPerPercent: state.calibration.tokensPerPercent,
      cooldownUntil: state.pace.cooldownUntil,
      windowEndsAt: new Date(window.endsAt).toISOString(),
    }
  }

  /** Human-readable status block. */
  async format() {
    const state = await this.load()
    const plan = await this.plan()
    const lines = [
      'MiniMax Token Plan balancer',
      `- quota headroom: ${plan.headroom === null ? 'unknown' : `${Math.round(plan.headroom * 100)}%`}`,
      `- tokens per 1% quota: ${plan.tokensPerPercent === null ? 'not calibrated (run stress/probe with real rounds)' : `${plan.tokensPerPercent} tokens`}`,
      `- avg tokens per round: ${plan.avgTokensPerRound}`,
      `- current interval: ${formatDuration(plan.intervalMs)} (adaptive ×${state.pace.adaptiveMultiplier})`,
      `- 5h window ends: ${plan.windowEndsAt}`,
      `- cooldown: ${plan.cooldownUntil ?? 'none'}`,
      `- reason: ${plan.reason}`,
      `- samples: ${state.samples.length}, usage records: ${state.calibration.samples.length}, rate-limit events: ${state.events.length}`,
    ]
    return lines.join('\n')
  }
}
