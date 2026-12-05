/**
 * Boot-time autostart for a virtual company.
 *
 * Windows: a .cmd in the user's Startup folder that runs `vc resume`.
 * macOS/Linux: a small script in ~/.config/autostart (freedesktop) is written
 * only when asked; otherwise the command prints the line to add by hand.
 */

import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const MARKER = 'virtualcompany-autostart'

function startupDir() {
  if (process.platform === 'win32') {
    return path.join(
      process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
    )
  }
  return path.join(os.homedir(), '.config', 'autostart')
}

function ext() {
  return process.platform === 'win32' ? 'cmd' : 'desktop'
}

export function autostartPath() {
  return path.join(startupDir(), `${MARKER}.${ext()}`)
}

export async function autostartStatus() {
  const file = autostartPath()
  try {
    const text = await fs.readFile(file, 'utf8')
    return { enabled: true, path: file, text }
  } catch {
    return { enabled: false, path: file }
  }
}

/** Locate the DeepSeek Harness launcher so boot can start the app and the company. */
export function dshBinaryPath() {
  const explicit = process.env.VC_DSH_BIN
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit
  if (process.platform !== 'win32') return null
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const candidates = [
    path.join(local, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(local, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(programFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

export async function enableAutostart({ slug, scriptPath, nodePath = process.execPath, startApp = true }) {
  const file = autostartPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  const args = `resume --slug "${slug}"`
  const owner = `owner --loop --interval 15 --slug "${slug}"`
  const app = startApp ? dshBinaryPath() : null
  const body =
    process.platform === 'win32'
      ? [
          '@echo off',
          `rem ${MARKER}`,
          app === null ? 'rem DSH launcher not found; set VC_DSH_BIN to enable app autostart' : `start "" "${app}"`,
          app === null ? '' : 'timeout /t 8 >nul',
          `"${nodePath}" "${scriptPath}" ${args}`,
          `start "" /min "${nodePath}" "${scriptPath}" ${owner}`,
          '',
        ]
          .filter((line) => line !== '')
          .join('\r\n') + '\r\n'
      : app === null
        ? `[Desktop Entry]\nType=Application\nName=Virtual Company (${slug})\nExec="${nodePath}" "${scriptPath}" ${args}\nX-GNOME-Autostart-enabled=true\n`
        : `[Desktop Entry]\nType=Application\nName=Virtual Company (${slug})\nExec=sh -c '${app} & sleep 8; "${nodePath}" "${scriptPath}" ${args}'\nX-GNOME-Autostart-enabled=true\n`
  await fs.writeFile(file, body, 'utf8')
  return { enabled: true, path: file, app: app ?? null, startsApp: app !== null }
}

export async function disableAutostart() {
  const file = autostartPath()
  try {
    await fs.unlink(file)
    return { enabled: false, path: file, removed: true }
  } catch {
    return { enabled: false, path: file, removed: false }
  }
}
