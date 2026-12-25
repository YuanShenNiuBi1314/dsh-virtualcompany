/**
 * Small append-only store for agent → user direct messages shown in the panel.
 * Subagent → subagent messages go through the DSH host's native
 * `subagents.sendMessage` (see run-manager.sendToNode) and are not persisted here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import nodePath from 'node:path'

export function createMessageStore({ home, log = () => {} }) {
  const dir = nodePath.join(home, 'virtualcompany-v2')
  const file = nodePath.join(dir, 'messages.json')
  const MAX = 500
  let seq = 0

  function load() {
    try {
      if (!existsSync(file)) return []
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(raw) ? raw : []
    } catch (error) {
      log(`[vc2] messages load failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  function save(list) {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, JSON.stringify(list.slice(-MAX), null, 2), 'utf8')
    } catch (error) {
      log(`[vc2] messages save failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function add({ from = 'agent', to = 'user', text = '', runId } = {}) {
    const list = load()
    const message = {
      id: `msg-${Date.now().toString(36)}-${(++seq).toString(36)}`,
      at: Date.now(),
      from: String(from),
      to: String(to),
      text: String(text ?? ''),
      ...(typeof runId === 'string' && runId.length > 0 ? { runId } : {}),
      read: false,
    }
    list.push(message)
    save(list)
    return message
  }

  function list(limit = 100) {
    const n = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 100
    return load().slice(-n)
  }

  function markRead() {
    const list = load()
    let changed = 0
    for (const message of list) {
      if (message.read !== true) {
        message.read = true
        changed += 1
      }
    }
    if (changed > 0) save(list)
    return changed
  }

  return { add, list, markRead, file }
}
