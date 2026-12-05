/**
 * Provider gateway: one place that talks to every provider's OpenAI-compatible
 * chat endpoint. Responsibilities:
 *  - resolve the API key (environment → profile state → session credentials)
 *  - respect the MiniMax Token Plan balancer (pacing + 429 cooldown)
 *  - retry transient failures with backoff, never retry a quota error forever
 *  - record tokens, cache hits and cost into the usage ledger
 */

import nodePath from 'node:path'
import { appendJsonl, ensureDir, formatDuration, nowIso, readJson, writeJson } from './util.js'

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

export function cacheHitRatio(usage) {
  const prompt = usage?.prompt_tokens ?? usage?.input_tokens ?? 0
  const cached = usage?.prompt_tokens_details?.cached_tokens
    ?? usage?.cache_read_input_tokens
    ?? usage?.prompt_cache_hit_tokens
    ?? 0
  if (!prompt) return 0
  return Math.max(0, Math.min(1, cached / prompt))
}

/** CNY cost for one request, from the catalog price ($/M tokens). */
export function costCny(model, usage, fx) {
  const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? 0
  const completionTokens = usage?.completion_tokens ?? 0
  const hit = cacheHitRatio(usage)
  const priceMiss = model.price?.in ?? model.pricing?.input ?? 0
  const priceIn = model.price?.cacheIn ?? model.pricing?.inputCacheHit ?? priceMiss
  const priceOut = model.price?.out ?? model.pricing?.output ?? 0
  const fxRate = typeof fx === 'number' && Number.isFinite(fx) ? fx : 7.1
  const currencyFx = model.currency === 'USD' ? fxRate : 1
  const inputCost = promptTokens * (hit * priceIn + (1 - hit) * priceMiss)
  const outputCost = completionTokens * priceOut
  return Math.round((inputCost + outputCost) * currencyFx * 10000) / 10000
}

export class Gateway {
  constructor({ catalog, home, balancer = null, keyResolver, log = () => {}, timeoutMs = 300_000, maxRetries = 4 }) {
    this.catalog = catalog
    this.home = home
    this.balancer = balancer
    this.keyResolver = keyResolver
    this.log = log
    this.timeoutMs = timeoutMs
    this.maxRetries = maxRetries
    this.ledgerFile = nodePath.join(home, 'state', 'usage.jsonl')
    this.pacingFile = nodePath.join(home, 'state', 'pacing.json')
  }

  provider(id) {
    const provider = this.catalog.providers.find(item => item.id === id)
    if (provider === undefined) throw new Error(`unknown provider "${id}"`)
    return provider
  }

  model(providerId, modelId) {
    const model = this.catalog.models.find(item => item.provider === providerId && item.id === modelId)
    if (model === undefined) throw new Error(`unknown model "${providerId}/${modelId}"`)
    return model
  }

  async key(provider) {
    const fromResolver = await this.keyResolver?.(provider)
    if (typeof fromResolver === 'string' && fromResolver !== '') return fromResolver
    const fromEnv = process.env[provider.apiKeyEnv]
    if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
    return null
  }

  async record(entry) {
    await ensureDir(nodePath.dirname(this.ledgerFile))
    appendJsonl(this.ledgerFile, entry)
  }

  sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      }, { once: true })
    })
  }

  /**
   * One chat completion.
   * @param {{providerId:string, model:string, messages:any[], maxTokens?:number, temperature?:number,
   *   signal?:AbortSignal, taskId?:string, projectSlug?:string, runId?:string, purpose?:string}} request
   */
  async chat(request) {
    const provider = this.provider(request.providerId)
    const model = this.model(request.providerId, request.model)
    const apiKey = await this.key(provider)
    if (apiKey === null) {
      return { ok: false, error: `missing API key for ${provider.label} (${provider.apiKeyEnv})`, provider: provider.id, model: model.id }
    }
    if (provider.id === 'minimax-plan' && this.balancer !== null) {
      const wait = await this.balancer.waitMs()
      if (wait > 0) {
        this.log(`[gateway] minimax-plan pacing: waiting ${formatDuration(wait)}`)
        await this.sleep(wait, request.signal)
      }
    }
    const startedAt = Date.now()
    let lastError = null
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.post(provider, model, apiKey, request)
        if (response.ok) {
          const result = this.success(provider, model, request, response, startedAt)
          await this.record({ ...result.ledger, at: nowIso() })
          if (provider.id === 'minimax-plan' && this.balancer !== null) {
            await this.balancer.usage(result.usage.totalTokens)
            await this.balancer.rateLimited({ status: 200 })
          }
          return result
        }
        lastError = response.error
        const retryAfterMs = response.retryAfterMs ?? Math.min(60_000, 2 ** attempt * 1_000)
        if (provider.id === 'minimax-plan' && this.balancer !== null) {
          await this.balancer.rateLimited({ status: response.status, retryAfterMs })
        }
        this.log(`[gateway] ${provider.id}/${model.id} attempt ${attempt + 1} failed: ${response.error} (retry in ${formatDuration(retryAfterMs)})`)
        if (!RETRYABLE.has(response.status) || attempt === this.maxRetries) break
        await this.sleep(retryAfterMs, request.signal)
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        this.log(`[gateway] ${provider.id}/${model.id} attempt ${attempt + 1} threw: ${lastError}`)
        if (attempt === this.maxRetries) break
        await this.sleep(Math.min(60_000, 2 ** attempt * 1_000), request.signal)
      }
    }
    await this.record({
      at: nowIso(), ok: false, provider: provider.id, model: model.id, taskId: request.taskId ?? null,
      projectSlug: request.projectSlug ?? null, error: lastError, latencyMs: Date.now() - startedAt,
    })
    return { ok: false, error: lastError ?? 'unknown provider error', provider: provider.id, model: model.id }
  }

  async post(provider, model, apiKey, request) {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`
    const body = {
      model: model.apiModel ?? model.id,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 4096,
      temperature: request.temperature ?? 0.3,
      stream: false,
    }
    if (Array.isArray(request.tools) && request.tools.length > 0) {
      body.tools = request.tools
      body.tool_choice = request.toolChoice ?? 'auto'
    }
    if (provider.extraBody !== undefined) Object.assign(body, provider.extraBody)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs)
    const onAbort = () => controller.abort(request.signal?.reason)
    request.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let payload = null
      try { payload = JSON.parse(text) } catch { payload = null }
      if (!response.ok || payload?.error !== undefined || payload?.base_resp?.status_code > 0) {
        const minimaxCode = payload?.base_resp?.status_code
        const errorMessage = payload?.error?.message ?? payload?.base_resp?.status_msg ?? text.slice(0, 400)
        const retryAfter = Number(response.headers.get('retry-after') ?? 0)
        const rateLimited = response.status === 429 || minimaxCode === 1002 || minimaxCode === 1008
        return {
          ok: false,
          status: rateLimited ? 429 : response.status || 500,
          error: `${rateLimited ? 'rate limited: ' : ''}${errorMessage || `HTTP ${response.status}`}`,
          retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : undefined,
        }
      }
      return { ok: true, payload, status: response.status }
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
    }
  }

  success(provider, model, request, response, startedAt) {
    const payload = response.payload
    const choice = payload?.choices?.[0]
    const text = choice?.message?.content ?? ''
    const usage = payload?.usage ?? {}
    const promptTokens = usage.prompt_tokens ?? 0
    const completionTokens = usage.completion_tokens ?? 0
    const totalTokens = usage.total_tokens ?? promptTokens + completionTokens
    const cost = costCny(model, usage, this.catalog.fx)
    const rawToolCalls = choice?.message?.tool_calls
    const toolCalls = Array.isArray(rawToolCalls)
      ? rawToolCalls.map(call => ({
        id: call?.id ?? '',
        name: call?.function?.name ?? '',
        argumentsText: call?.function?.arguments ?? '{}',
      }))
      : []
    return {
      ok: true,
      text: typeof text === 'string' ? text : JSON.stringify(text),
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      provider: provider.id,
      model: model.id,
      usage: { promptTokens, completionTokens, totalTokens, cacheHit: cacheHitRatio(usage) },
      costCny: cost,
      latencyMs: Date.now() - startedAt,
      ledger: {
        ok: true,
        provider: provider.id,
        model: model.id,
        taskId: request.taskId ?? null,
        projectSlug: request.projectSlug ?? null,
        runId: request.runId ?? null,
        purpose: request.purpose ?? null,
        tokensIn: promptTokens,
        tokensOut: completionTokens,
        totalTokens,
        cacheHit: cacheHitRatio(usage),
        costCny: cost,
        latencyMs: Date.now() - startedAt,
      },
    }
  }

  /** Aggregate spend from the ledger, optionally filtered by project. */
  async spend({ projectSlug, sinceMs } = {}) {
    const file = this.ledgerFile
    const fs = await import('node:fs/promises')
    const raw = await fs.readFile(file, 'utf8').catch(() => '')
    const cutoff = sinceMs === undefined ? 0 : Date.now() - sinceMs
    let total = 0
    let tokens = 0
    let count = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      if (!entry.ok) continue
      if (projectSlug !== undefined && entry.projectSlug !== projectSlug) continue
      if (Date.parse(entry.at) < cutoff) continue
      total += entry.costCny ?? 0
      tokens += entry.totalTokens ?? 0
      count += 1
    }
    return { costCny: Math.round(total * 10000) / 10000, tokens, requests: count }
  }
}

/** Resolve a key from explicit config, then <home>/state/keys.json, then env. */
export async function makeKeyResolver({ home, keys = {} }) {
  const stored = await readJson(nodePath.join(home, 'state', 'keys.json'), {})
  return async provider => {
    const direct = keys?.[provider.id] ?? stored?.[provider.id]
    if (typeof direct === 'string' && direct !== '') return direct
    const fromEnv = provider.apiKeyEnv === undefined ? null : process.env[provider.apiKeyEnv]
    return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : null
  }
}

/** Persist a provider key for later sessions (chmod 600 best effort). */
export async function storeKey(home, providerId, key) {
  const file = nodePath.join(home, 'state', 'keys.json')
  const stored = await readJson(file, {})
  stored[providerId] = key
  await writeJson(file, stored)
  return file
}
