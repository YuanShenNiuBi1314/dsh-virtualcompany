import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { appendJsonl, ensureDir, nowIso } from './util.js'
import { ensureProjectDirs, projectDir } from './project.js'

async function readJsonl(file) {
  if (!existsSync(file)) return []
  const text = await readFile(file, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      // skip malformed line
    }
  }
  return rows
}

function memoryDir(home, slug) {
  return `${projectDir(home, slug)}/memory`
}

function memoryFile(home, slug, scope) {
  const name = String(scope ?? 'owner').trim() || 'owner'
  return `${memoryDir(home, slug)}/${name}.jsonl`
}

export async function addMemory(home, slug, { scope = 'owner', text, tags = [], from = 'owner' }) {
  const body = String(text ?? '').trim()
  if (body === '') throw new Error('memory text is empty')
  if (body.length > 2000) throw new Error('memory text too long (max 2000)')
  await ensureProjectDirs(home, slug)
  await ensureDir(memoryDir(home, slug))
  const entry = {
    at: nowIso(),
    scope: String(scope ?? 'owner'),
    from: String(from ?? 'owner'),
    text: body,
    tags: Array.isArray(tags) ? tags.map((tag) => String(tag)).slice(0, 8) : [],
  }
  await appendJsonl(memoryFile(home, slug, entry.scope), entry)
  return entry
}

export async function listMemory(home, slug, { scope = 'owner', limit = 20 } = {}) {
  const entries = await readJsonl(memoryFile(home, slug, scope))
  return { scope: String(scope ?? 'owner'), count: entries.length, entries: entries.slice(-Math.max(1, limit)) }
}

export async function memorySummary(home, slug, roles = []) {
  const owner = await listMemory(home, slug, { scope: 'owner', limit: 1 })
  const rows = []
  for (const role of roles) {
    const row = await listMemory(home, slug, { scope: role, limit: 1 })
    if (row.count > 0) rows.push({ role, count: row.count })
  }
  return { owner: owner.count, roles: rows, total: owner.count + rows.reduce((sum, row) => sum + row.count, 0) }
}
