/**
 * Cross-machine registry for virtual company v2.
 *
 * Stored in `<home>/virtualcompany-v2/machines.json`:
 *   { "machines": [ { "id": "host", "label": "本机", "kind": "host" },
 *                    { "id": "wsl", "label": "WSL", "kind": "wsl", "distro": "Ubuntu" },
 *                    { "id": "gpu-box", "label": "GPU 机器", "kind": "ssh", "target": "user@gpu" } ] }
 *
 * Workflow shell nodes reference machines with `machine "host" | "wsl" | "ssh:<target>"`.
 * The registry is for discovery/editing; execution still uses the node's own attrs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import nodePath from 'node:path'

export const MACHINE_KINDS = ['host', 'wsl', 'ssh']

export const DEFAULT_MACHINES = [
  { id: 'host', label: '本机', kind: 'host', target: '', distro: '' },
  { id: 'wsl', label: 'WSL Ubuntu', kind: 'wsl', target: '', distro: 'Ubuntu' },
]

export function machinesFile(home) {
  return nodePath.join(home, 'virtualcompany-v2', 'machines.json')
}

export function normalizeMachine(input) {
  if (input === null || typeof input !== 'object') return null
  const id = String(input.id ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/.test(id)) return null
  const kind = String(input.kind ?? 'host').trim().toLowerCase()
  if (!MACHINE_KINDS.includes(kind)) return null
  const target = String(input.target ?? '').trim()
  const distro = String(input.distro ?? '').trim()
  if (kind === 'ssh' && target.length === 0) return null
  return {
    id,
    label: String(input.label ?? id).trim() || id,
    kind,
    target,
    distro: kind === 'wsl' ? (distro.length > 0 ? distro : 'Ubuntu') : '',
  }
}

function defaults() {
  return DEFAULT_MACHINES.map((m) => ({ ...m }))
}

export function loadMachines(home) {
  const file = machinesFile(home)
  try {
    if (!existsSync(file)) return { machines: defaults() }
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.machines) ? raw.machines : [])
    const seen = new Set()
    const machines = []
    for (const item of list) {
      const m = normalizeMachine(item)
      if (m === null || seen.has(m.id)) continue
      seen.add(m.id)
      machines.push(m)
    }
    return { machines: machines.length > 0 ? machines : defaults() }
  } catch {
    return { machines: defaults() }
  }
}

export function saveMachines(home, machines) {
  const dir = nodePath.join(home, 'virtualcompany-v2')
  mkdirSync(dir, { recursive: true })
  const file = machinesFile(home)
  writeFileSync(file, JSON.stringify({ machines }, null, 2) + '\n', 'utf8')
  return { machines }
}

/** Apply an action (add/remove/reset) and persist; returns { ok, machines } or { ok:false, error }. */
export function applyMachineAction(home, body) {
  const action = String(body?.action ?? 'add').trim().toLowerCase()
  const current = loadMachines(home).machines
  if (action === 'reset') {
    const machines = defaults()
    saveMachines(home, machines)
    return { ok: true, machines }
  }
  if (action === 'remove') {
    const id = String(body?.id ?? '').trim()
    if (id.length === 0) return { ok: false, error: 'id is required' }
    const machines = current.filter((m) => m.id !== id)
    if (machines.length === current.length) return { ok: false, error: `machine ${id} not found` }
    saveMachines(home, machines)
    return { ok: true, machines }
  }
  if (action === 'add') {
    const machine = normalizeMachine(body?.machine)
    if (machine === null) return { ok: false, error: 'invalid machine (need id, kind host|wsl|ssh, and target for ssh)' }
    if (current.some((m) => m.id === machine.id)) return { ok: false, error: `machine ${machine.id} already exists` }
    const machines = [...current, machine]
    saveMachines(home, machines)
    return { ok: true, machines }
  }
  return { ok: false, error: `unknown action ${action}` }
}
