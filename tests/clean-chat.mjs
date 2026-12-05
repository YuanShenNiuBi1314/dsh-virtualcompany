import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sanitizeReply } from '../lib/company-api.js'
import { listProjects } from '../lib/project.js'

const home = process.env.VC_HOME ?? `${process.env.USERPROFILE ?? process.env.HOME}/.dsh`
const projects = await listProjects(home)
for (const project of projects) {
  const file = join(home, 'projects', project.slug, 'chat.jsonl')
  let raw
  try { raw = await readFile(file, 'utf8') } catch { continue }
  const lines = raw.split('\n').filter((line) => line.trim() !== '')
  let changed = 0
  const next = lines.map((line) => {
    try {
      const entry = JSON.parse(line)
      if (typeof entry.text !== 'string') return line
      const clean = sanitizeReply(entry.text)
      if (clean !== entry.text) { changed += 1; return JSON.stringify({ ...entry, text: clean }) }
      return line
    } catch { return line }
  })
  if (changed > 0) {
    await writeFile(file, `${next.join('\n')}\n`, 'utf8')
  }
  console.log(`${project.slug}: ${changed} 条清理`)
}
