import os from 'node:os'
import path from 'node:path'
import { liveSnapshot, hasLiveData } from '../lib/live.js'
import { loadProject } from '../lib/project.js'

const home = path.join(os.homedir(), '.dsh')
const slug = process.argv[2]
if (!slug) {
  console.error('用法：node tests/live-check.mjs <项目 slug>')
  process.exit(1)
}
const state = await loadProject(home, slug)
const snap = await liveSnapshot(home, slug, state)
console.log('hasLiveData:', await hasLiveData(home, slug))
console.log('summary:', JSON.stringify(snap.summary))
const one = snap.tasks[0]
console.log('first:', one === undefined ? 'none' : JSON.stringify({
  id: one.id, status: one.status, model: one.model, elapsedMs: one.elapsedMs,
  notes: one.notes.length, name: one.name, artifact: one.artifact === null ? null : one.artifact.path,
}))
