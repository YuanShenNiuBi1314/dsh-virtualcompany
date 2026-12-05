import { registerCompanyApi } from '../lib/company-api.js'

const handlers = new Map()
const ctx = {
  get(name) {
    if (name === 'webServer') {
      return {
        register(route) {
          handlers.set(route.path, route.handler)
          return () => {}
        },
      }
    }
    if (name === 'connection') return { requestRejection: () => 0 }
    return undefined
  },
  effect(fn) {
    fn()
    return () => {}
  },
}

const home = process.env.DSH_HOME || (process.env.USERPROFILE + '/.dsh')
registerCompanyApi(ctx, { home, config: {}, log: (m) => console.log('[log]', m) })

const route = handlers.get('/virtualcompany/api/chat')
console.log('route found:', typeof route)

const slug = process.argv[2] ?? 'demo'
const body = JSON.stringify({ slug, message: '用一句中文说明你在本项目里的职责' })
const request = { method: 'POST', url: '/virtualcompany/api/chat' }
const chunks = [Buffer.from(body)]
request[Symbol.asyncIterator] = async function* () { for (const c of chunks) yield c

}

let status = 200
let payload = ''
const response = {
  set statusCode(v) { status = v },
  get statusCode() { return status },
  setHeader() {},
  end(text) { payload = text ?? '' },
  write(text) { payload += text },
}

await route(request, response)
console.log('status:', status)
console.log(payload.slice(0, 900))
