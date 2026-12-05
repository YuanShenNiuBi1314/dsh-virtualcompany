/**
 * Live view of running subagents.
 *
 * Subagents are silent by design: they write into their own workspace instead of
 * talking to the user. So "live" here means evidence on disk, not a chat stream:
 *
 *  - `logs/tasks/<taskId>.jsonl` in the project — conductor start/finish events;
 *  - `worktrees/<taskId>/logs/<taskId>.jsonl` — the child's own progress notes,
 *    written by the scaffold's `scripts/task.mjs --event progress --note "..."`;
 *  - `worktrees/<taskId>/docs/tasks/<taskId>.md` — the deliverable being written,
 *    which can be shown as a growing preview while the task is still running.
 *
 * Everything is read defensively: a task whose workspace was cleaned up or whose
 * log is half-written must not break the panel.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import nodePath from 'node:path'
import { nowIso } from './util.js'
import { projectDir, taskLog } from './project.js'

const NOTE_LIMIT = 40
const PREVIEW_LIMIT = 4000

async function readJsonl(file, limit = NOTE_LIMIT) {
  try {
    const text = await readFile(file, 'utf8')
    const rows = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const value = JSON.parse(trimmed)
        if (value !== null && typeof value === 'object') rows.push(value)
      } catch {
        // 正在写入的半行直接跳过
      }
    }
    return rows.slice(-limit)
  } catch {
    return []
  }
}

async function statSafe(file) {
  try {
    return await stat(file)
  } catch {
    return null
  }
}

async function readPreview(file) {
  try {
    const info = await statSafe(file)
    if (info === null) return null
    const text = await readFile(file, 'utf8')
    return {
      path: file,
      bytes: info.size,
      updatedAt: info.mtime.toISOString(),
      text: text.slice(0, PREVIEW_LIMIT),
      truncated: text.length > PREVIEW_LIMIT,
    }
  } catch {
    return null
  }
}

/** Merge conductor events and the child's own progress notes, oldest first. */
function mergeNotes(conductorRows, childRows) {
  const merged = []
  for (const row of conductorRows) {
    merged.push({
      at: String(row.at ?? ''),
      source: 'conductor',
      event: String(row.event ?? 'event'),
      note: row.summary ?? row.error ?? (row.verdict !== undefined ? `结论 ${row.verdict}` : ''),
      tokens: Number(row.tokens ?? 0) || 0,
    })
  }
  for (const row of childRows) {
    merged.push({
      at: String(row.at ?? ''),
      source: 'agent',
      event: String(row.event ?? 'progress'),
      note: String(row.note ?? ''),
      tokens: Number(row.tokens ?? 0) || 0,
    })
  }
  merged.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  return merged.slice(-NOTE_LIMIT)
}

function elapsedOf(startedAt) {
  const started = Date.parse(String(startedAt ?? ''))
  if (!Number.isFinite(started)) return null
  return Math.max(0, Date.now() - started)
}

/**
 * Build the live snapshot for one project.
 * @returns {Promise<{slug: string, at: string, tasks: object[], summary: object}>}
 */
export async function liveSnapshot(home, slug, state) {
  const dir = projectDir(home, slug)
  const tasks = state.schedule?.tasks ?? []
  const blocks = state.schedule?.blocks ?? []
  const blockTitle = new Map(blocks.map((block) => [block.id, block.title]))

  const rows = []
  for (const task of tasks) {
    if (task.status === 'pending' && task.result === undefined) continue
    const worktree = nodePath.join(dir, 'worktrees', task.id)
    const childLog = nodePath.join(worktree, 'logs', `${task.id}.jsonl`)
    const artifactFile = nodePath.join(worktree, 'docs', 'tasks', `${task.id}.md`)
    const mergedArtifact = nodePath.join(dir, 'scaffold', 'docs', 'tasks', `${task.id}.md`)

    const [conductorRows, childRows, artifact, merged, worktreeInfo] = await Promise.all([
      readJsonl(taskLog(home, slug, task.id)),
      readJsonl(childLog),
      readPreview(artifactFile),
      readPreview(mergedArtifact),
      statSafe(worktree),
    ])
    const notes = mergeNotes(conductorRows, childRows)
    const lastNote = notes.at(-1) ?? null

    rows.push({
      id: task.id,
      title: task.title,
      block: task.block ?? task.blockId ?? '',
      blockTitle: blockTitle.get(task.block ?? task.blockId) ?? '',
      role: task.role ?? '',
      status: task.status,
      provider: task.chosen?.provider ?? null,
      model: task.chosen?.model ?? null,
      name: task.assigned?.name ?? null,
      childId: task.assigned?.childId ?? null,
      workspace: task.assigned?.workspace ?? (worktreeInfo === null ? null : worktree),
      startedAt: task.assigned?.startedAt ?? null,
      elapsedMs: task.status === 'running' ? elapsedOf(task.assigned?.startedAt) : (task.result?.latencyMs ?? null),
      heartbeatAt: lastNote?.at ?? null,
      notes,
      artifact: artifact,
      mergedArtifact: merged,
      summary: task.result?.summary ?? null,
      confidence: task.result?.confidence ?? null,
      open: task.result?.open ?? [],
    })
  }

  // 正在跑的最先看，其次是刚结束的。
  const rank = { running: 0, blocked: 1, failed: 1, done: 2, pending: 3 }
  rows.sort((a, b) => {
    const byStatus = (rank[a.status] ?? 9) - (rank[b.status] ?? 9)
    if (byStatus !== 0) return byStatus
    const aAt = Date.parse(String(a.heartbeatAt ?? a.startedAt ?? '')) || 0
    const bAt = Date.parse(String(b.heartbeatAt ?? b.startedAt ?? '')) || 0
    return bAt - aAt
  })

  const count = (status) => tasks.filter((task) => task.status === status).length
  return {
    slug,
    at: nowIso(),
    summary: {
      total: tasks.length,
      running: count('running'),
      done: count('done'),
      blocked: count('blocked') + count('failed'),
      pending: count('pending'),
      liveAgents: count('running'),
    },
    tasks: rows,
  }
}

/** List task ids with a workspace on disk (used by tests and diagnostics). */
export async function workspaceTaskIds(home, slug) {
  const root = nodePath.join(projectDir(home, slug), 'worktrees')
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  } catch {
    return []
  }
}

export function hasLiveData(home, slug) {
  return existsSync(nodePath.join(projectDir(home, slug), 'logs', 'tasks'))
}
