import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerCompanyApi } from '../lib/company-api.js'
import { createProject, saveProject, loadProject } from '../lib/project.js'

const home = process.env.VC_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME, '.dsh')
const slug = process.argv[2] ?? '背单词软件-全本地'

let handler = null
const ctx = {
  get: (key) => (key === 'webServer' ? { register: (route) => { if (route.path === '/virtualcompany/api/chat') handler = route.handler; return () => {} } } : null),
  effect: (fn) => fn(),
}
registerCompanyApi(ctx, { home, config: {}, log: () => {}, core: false })
if (handler === null) { console.log('route missing'); process.exit(1) }

const chunks = []
const response = {
  statusCode: 200,
  setHeader() {},
  end(text) { chunks.push(text) },
}
const body = JSON.stringify({ slug, message: '开个会，议题：16 个待执行任务为什么一个都没启动，顺便定 T100 到 T104 的先后。' })
const request = {
  method: 'POST',
  url: '/virtualcompany/api/chat',
  headers: {},
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(body)
  },
}

await handler(request, response)
const payload = JSON.parse(chunks.join('') || '{}')
console.log('reply:', JSON.stringify(payload.messages?.at(-1)?.text ?? payload).slice(0, 600))
const state = await loadProject(home, slug)
console.log('meetingRequest:', JSON.stringify(state.meetingRequest))
console.log('queue:', (state.messageQueue ?? []).length)
