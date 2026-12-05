/**
 * Local OCR for provider consoles that expose no balance API.
 *
 * Screenshots are captured by a browser automation adapter when one is
 * available (Playwright installed in the profile); otherwise the user drops a
 * PNG into `<virtualcompany home>/balance-shots/<provider>.png` and the adapter
 * picks the newest one. The OCR call itself is local: Ollama + a vision model.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import nodePath from 'node:path'

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp'])

/** Ask Ollama which models exist. */
export async function ollamaModels(baseUrl = 'http://127.0.0.1:11434') {
  const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`Ollama /api/tags returned HTTP ${response.status}`)
  const body = await response.json()
  return (body.models ?? []).map(model => model.name)
}

/** Prefer a vision model: configured name, else the first VL or vision model installed. */
export async function pickOcrModel(config = {}) {
  if (typeof config.model === 'string' && config.model !== '') {
    try {
      const installed = await ollamaModels(config.baseUrl)
      const match = installed.find(name => name === config.model || name.startsWith(`${config.model}:`))
      if (match !== undefined) return match
      return config.model
    } catch {
      return config.model
    }
  }
  try {
    const installed = await ollamaModels(config.baseUrl)
    return installed.find(name => /\bvl\b|vision|llava|qwen2?\.?5?-vl/i.test(name)) ?? null
  } catch {
    return null
  }
}

const OCR_PROMPT = `You read a Chinese cloud billing console screenshot.
Extract ONLY what is printed; never guess.
Return strict JSON with these fields:
{"currency":"CNY|USD|unknown","available_balance":<number or null>,"cash_balance":<number or null>,"credit_or_coupon":<number or null>,"quota_remaining":<string or null>,"other_numbers":[{"label":"...","value":"..."}]}
Rules: copy digits exactly including decimals; "余额/可用余额/剩余金额" is available_balance; coupon/代金券/资源包 goes to credit_or_coupon; if a field is not visible use null. Output JSON only.`

/**
 * OCR one image with Ollama.
 * @returns {Promise<{model: string, text: string, parsed: object|null}>}
 */
export async function ocrImage({ filePath, config = {}, prompt = OCR_PROMPT }) {
  const baseUrl = config.baseUrl ?? 'http://127.0.0.1:11434'
  const model = await pickOcrModel(config)
  if (model === null) {
    throw new Error('No local vision model found in Ollama. Install one, for example: ollama pull qwen3-vl:30b')
  }
  const image = (await readFile(filePath)).toString('base64')
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(config.timeoutMs ?? 120_000),
    body: JSON.stringify({
      model,
      prompt,
      images: [image],
      stream: false,
      format: 'json',
      options: { temperature: 0 },
    }),
  })
  if (!response.ok) throw new Error(`Ollama /api/generate returned HTTP ${response.status}`)
  const body = await response.json()
  const text = String(body.response ?? '').trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = parseLooseNumbers(text)
  }
  return { model, text, parsed }
}

/** Fallback parser for a model that ignored the JSON instruction. */
export function parseLooseNumbers(text) {
  const amount = extractAmount(text)
  return { currency: amount.currency, available_balance: amount.amount, raw: text }
}

const CURRENCY_PATTERN = /(?:¥|￥|RMB|CNY|人民币|USD|\$|美元)/i

/**
 * Pull the most plausible balance number out of free text.
 * Prefers an amount on the same line as a balance keyword.
 */
export function extractAmount(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const keyword = /(余额|可用|剩余|额度|balance|available|credit)/i
  const candidates = []
  for (const line of lines) {
    const numbers = [...line.matchAll(/-?\d[\d,，]*(?:\.\d+)?/g)]
      .map(match => Number(match[0].replace(/[,，]/g, '')))
      .filter(value => Number.isFinite(value))
    if (numbers.length === 0) continue
    const hasKeyword = keyword.test(line)
    const currency = CURRENCY_PATTERN.exec(line)?.[0]
    candidates.push({ line, numbers, hasKeyword, currency })
  }
  const pick = candidates.find(candidate => candidate.hasKeyword) ?? candidates[0]
  if (pick === undefined) return { amount: null, currency: null, line: null }
  const currency = pick.currency === undefined || pick.currency === null
    ? null
    : /USD|\$|美元/.test(pick.currency) ? 'USD' : 'CNY'
  return { amount: pick.numbers[0], currency, line: pick.line.trim() }
}

/** Newest screenshot for a provider in the configured search paths. */
export async function findScreenshot(provider, dirs) {
  let best = null
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    let entries
    try {
      entries = await readdir(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!IMAGE_EXT.has(nodePath.extname(name).toLowerCase())) continue
      if (!name.toLowerCase().startsWith(provider.toLowerCase())) continue
      const full = nodePath.join(dir, name)
      const info = await stat(full).catch(() => null)
      if (info !== null && (best === null || info.mtimeMs > best.mtimeMs)) best = { path: full, mtimeMs: info.mtimeMs }
    }
  }
  return best?.path ?? null
}

/**
 * Best-effort console screenshot through Playwright when the profile has it.
 * Never installs anything, never logs in for the user.
 */
export async function tryPlaywrightScreenshot({ url, outPath, profileDir, headless = true, timeoutMs = 45_000 }) {
  let playwright
  try {
    playwright = await import('playwright')
  } catch {
    return { ok: false, reason: 'playwright is not installed in this profile' }
  }
  let context
  try {
    context = await playwright.chromium.launchPersistentContext(profileDir, { headless, timeout: timeoutMs })
    const page = context.pages()[0] ?? await context.newPage()
    await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs })
    await page.screenshot({ path: outPath, fullPage: true })
    return { ok: true, path: outPath }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    await context?.close().catch(() => {})
  }
}
