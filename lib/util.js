/**
 * Small, dependency-free helpers shared by the Virtual Company engine.
 *
 * Everything here is pure except the filesystem helpers, which are deliberately
 * narrow: atomic JSON writes, append-only JSONL, and directory creation.
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import nodePath from 'node:path'

export const VERSION = 1

/** ISO timestamp used in every durable record. */
export function nowIso() {
  return new Date().toISOString()
}

/** Short stable id, safe in file names. */
export function shortId(prefix = 'id') {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

/** File-system-safe slug. */
export function slugify(input, fallback = 'project') {
  const base = String(input ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return base === '' ? fallback : base
}

export function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
  return dir
}

/** Read JSON, returning `fallback` for a missing or corrupt file. */
export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Atomic write: temp file in the same directory, then rename. */
/** Write a UTF-8 text file, creating its directory chain first. */
export async function writeFileSafe(file, content) {
  await ensureDir(nodePath.dirname(file))
  await writeFile(file, content, 'utf8')
  return file
}

export async function writeJson(file, value) {
  await ensureDir(nodePath.dirname(file))
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temp, file)
  return file
}

/** Append one JSON line; creates parent directories. */
export function appendJsonl(file, record) {
  mkdirSync(nodePath.dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify({ at: nowIso(), ...record })}\n`, 'utf8')
}

export async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function round(value, digits = 4) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Rank helper: 0 → 0.8, 1 → 0.6, 2 → 0.4, beyond → decreasing. */
export function rankScore(index) {
  const table = [0.8, 0.6, 0.4]
  if (index >= 0 && index < table.length) return table[index]
  return Math.max(0.1, 0.4 - 0.1 * (index - 2))
}

/**
 * Tercile bands over a numeric series.
 * Returns a map key → 0.8 (best), 0.6 (middle), 0.4 (worst).
 */
export function tercileScores(entries, valueOf) {
  const sorted = [...entries].sort((a, b) => valueOf(b) - valueOf(a))
  const out = new Map()
  const n = sorted.length
  if (n === 0) return out
  let sharedBand = null
  let previousValue = null
  sorted.forEach((entry, index) => {
    const value = valueOf(entry)
    if (sharedBand !== null && value === previousValue) {
      out.set(entry, [0.8, 0.6, 0.4][sharedBand])
      return
    }
    const position = n === 1 ? 0 : index / (n - 1)
    const band = position < 1 / 3 ? 0 : position < 2 / 3 ? 1 : 2
    sharedBand = band
    previousValue = value
    out.set(entry, [0.8, 0.6, 0.4][band])
  })
  return out
}

/** Deterministic chunking. */
export function chunk(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export function unique(values) {
  return [...new Set(values)]
}

/** Format a number of milliseconds as a compact human duration. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 === 0 ? '' : `${s % 60}s`}`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60 === 0 ? '' : `${m % 60}m`}`
}

/** Render a compact aligned table for tool output. */
export function table(headers, rows) {
  const widths = headers.map((header, column) =>
    Math.max(String(header).length, ...rows.map(row => String(row[column] ?? '').length)))
  const line = cells => cells.map((cell, column) => String(cell ?? '').padEnd(widths[column])).join('  ')
  return [line(headers), widths.map(width => '─'.repeat(width)).join('  '), ...rows.map(line)].join('\n')
}

/** Split a text document into a heading hierarchy — used by intake. */
export function headings(text) {
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (match !== null) out.push({ level: match[1].length, title: match[2].trim() })
  }
  return out
}

/** First N non-empty, non-heading lines of a document. */
export function leadParagraphs(text, count = 6) {
  return String(text)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .slice(0, count)
}
