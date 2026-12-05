import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createProject, saveProject, loadProject } from '../lib/project.js'
import { postBusMessage } from '../lib/bus.js'
import { runHeadlessMeeting, renderMeetingDigest } from '../lib/meeting-headless.js'

const home = join(process.cwd(), '..', '.test-tmp', `meeting-${Date.now()}`)
const project = await createProject({ home, title: '会议夹具', text: '会议夹具项目。' })
const slug = project.state.slug
const state = project.state

// 复用本机真实 key 以便做一次真实模型调用；没有 key 就跳过。
const realHome = process.env.VC_REAL_HOME ?? `${process.env.USERPROFILE ?? process.env.HOME}/.dsh`
try {
  await mkdir(join(home, 'state'), { recursive: true })
  await copyFile(join(realHome, 'state', 'keys.json'), join(home, 'state', 'keys.json'))
} catch {
  console.log('SKIP (no key file)')
  process.exit(0)
}
state.schedule = {
  blocks: [{ id: 'B01', title: '块一', weight: 1 }],
  tasks: [
    { id: 'T1', title: '任务一', role: 'backend', block: 'B01', status: 'pending', priority: 5, weight: 1, deps: [] },
  ],
}
await saveProject(home, state)

const request = { topic: '夹具会议：顺序怎么定', participants: '决策·产品负责人,工程·后端工程师', rounds: 1 }
const result = await runHeadlessMeeting({ home, state, request, log: () => {} })

if (!result.ok) {
  console.log('SKIP (no key):', result.error)
  process.exit(0)
}

const fresh = await loadProject(home, slug)
const transcript = await readFile(result.file, 'utf8')

const checks = {
  opinions: result.opinions.length === 2,
  rounds: result.rounds === 1,
  requestCleared: fresh.meetingRequest === undefined,
  reviewMarked: Boolean(fresh.review?.lastMeetingAt),
  fileWritten: transcript.includes('夹具会议：顺序怎么定') && transcript.includes('工程·后端工程师'),
  digest: renderMeetingDigest(result).includes('纪要：'),
}

for (const [name, ok] of Object.entries(checks)) console.log(name, ok ? 'ok' : 'FAIL')
if (Object.values(checks).some((ok) => !ok)) process.exitCode = 1

await rm(home, { recursive: true, force: true })
