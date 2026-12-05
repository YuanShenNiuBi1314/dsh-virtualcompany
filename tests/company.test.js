/**
 * 常驻公司 API 的单元测试：用内存里的假 webServer 直接调用路由处理器，
 * 不依赖真实 HTTP、鉴权或浏览器。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { test } from 'node:test'

import { createProject, ensureProjectDirs, projectDir } from '../lib/project.js'
import { registerCompanyApi } from '../lib/company-api.js'
import { taskLog } from '../lib/project.js'
import { appendJsonl } from '../lib/util.js'
import { loadTeam } from '../lib/team.js'

const CONFIG = {
  providers: {},
  models: {},
  weights: { rank: 0.4, balance: 0.3, cost: 0.3 },
  fx: { CNY: 1, USD: 7.1 },
}

function fakeCtx(routes) {
  return {
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            routes.push(route)
            return () => {}
          },
        }
      }
      return undefined
    },
    effect(fn) {
      return fn()
    },
  }
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(key, value) {
      this.headers[key] = value
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(String(chunk))
    },
    json() {
      return JSON.parse(this.chunks.join(''))
    },
  }
}

function fakeRequest(method, url, body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text, 'utf8')
    },
  }
}

async function setup() {
  const home = await mkdtemp(nodePath.join(tmpdir(), 'vc-company-'))
  const cwd = await mkdtemp(nodePath.join(tmpdir(), 'vc-cwd-'))
  const created = await createProject({
    home,
    cwd,
    title: '测试公司',
    text: '# 测试公司\n\n做一个本地小工具，OCR 与语音都要本地运行。',
    source: 'text',
  })
  await ensureProjectDirs(home, created.state.slug)
  const routes = []
  registerCompanyApi(fakeCtx(routes), { home, config: CONFIG, log: () => {}, core: false })
  const byPath = new Map()
  for (const route of routes) byPath.set(`${route.path}`, route)
  const call = async (path, method, url, body) => {
    const route = byPath.get(path)
    assert.ok(route !== undefined, `route ${path} registered`)
    const response = fakeResponse()
    await route.handler(fakeRequest(method, url, body), response)
    return response.json()
  }
  return { home, created, slug: created.state.slug, call, routes }
}

test('company API registers one route per path (no duplicate exact routes)', async () => {
  const { routes } = await setup()
  const paths = routes.map((route) => route.path)
  assert.equal(new Set(paths).size, paths.length, `duplicate paths: ${paths.join(',')}`)
  assert.equal(routes.length, 13)
})

test('lists companies, returns roster of seeded residents and empty nodes', async () => {
  const { slug, call } = await setup()
  const companies = await call('/virtualcompany/api/companies', 'GET', '/virtualcompany/api/companies')
  assert.equal(companies.ok, true)
  assert.ok(companies.companies.some((company) => company.slug === slug))

  const detail = await call('/virtualcompany/api/company', 'GET', `/virtualcompany/api/company?slug=${encodeURIComponent(slug)}`)
  assert.equal(detail.ok, true)
  assert.equal(detail.company.roster.residents.length, 20)
  assert.deepEqual(detail.company.nodes, [])
  assert.equal(detail.company.roster.domainVisible, false)
  const roles = detail.company.roster.residents.map((employee) => employee.role).sort()
  assert.deepEqual(roles, [
    'algo', 'backend', 'competitor', 'data', 'designer', 'docs', 'finance', 'frontend',
    'ops', 'planner', 'pmo', 'product', 'qa', 'release', 'researcher', 'reviewer',
    'security', 'tech-lead', 'user-research', 'visual',
  ])
})

test('roster add/update/remove and the company-level domain toggle persist', async () => {
  const { slug, call, home } = await setup()
  const added = await call('/virtualcompany/api/roster', 'POST', '/virtualcompany/api/roster', {
    slug,
    action: 'add',
    employee: { name: '安全评审', section: '评审', role: 'reviewer', provider: 'zhipu', model: 'glm-4.6' },
  })
  assert.equal(added.ok, true)
  assert.equal(added.roster.residents.length, 21)
  const target = added.roster.residents.find((employee) => employee.name === '安全评审')
  assert.equal(target.model.provider, 'zhipu')

  const updated = await call('/virtualcompany/api/roster', 'POST', '/virtualcompany/api/roster', {
    slug,
    action: 'update',
    employee: { id: target.id, name: '安全评审员', domainVisible: true },
  })
  assert.equal(updated.roster.residents.find((employee) => employee.id === target.id).name, '安全评审员')

  const toggled = await call('/virtualcompany/api/roster', 'POST', '/virtualcompany/api/roster', {
    slug,
    action: 'company',
    domainVisible: true,
  })
  assert.equal(toggled.roster.domainVisible, true)

  const removed = await call('/virtualcompany/api/roster', 'POST', '/virtualcompany/api/roster', {
    slug,
    action: 'remove',
    employee: { id: target.id },
  })
  assert.equal(removed.roster.residents.length, 20)

  const team = await loadTeam(home)
  assert.equal(team.companies[slug].domainVisible, true)
})

test('activity counts, nodes and same-domain commands visibility', async () => {
  const { home, slug, call } = await setup()
  const state = JSON.parse(await readFile(nodePath.join(projectDir(home, slug), 'project.json'), 'utf8'))
  state.schedule = {
    blocks: [{ id: 'B01', title: '立项' }],
    tasks: [
      { id: 'T001', blockId: 'B01', title: '基线', role: 'planner', status: 'done', dependsOn: [] },
      { id: 'T002', blockId: 'B01', title: '二次', role: 'planner', status: 'pending', dependsOn: ['T001'] },
    ],
  }
  await writeFile(nodePath.join(projectDir(home, slug), 'project.json'), JSON.stringify(state, null, 2), 'utf8')
  appendJsonl(taskLog(home, slug, 'T001'), { at: new Date().toISOString(), event: 'started', command: '读资料' })

  const hidden = await call('/virtualcompany/api/activity', 'GET', `/virtualcompany/api/activity?slug=${encodeURIComponent(slug)}`)
  assert.equal(hidden.ok, true)
  assert.equal(hidden.activity.counts.temporary, 1)
  assert.equal(hidden.activity.nodes[0].tasks.length, 2)
  assert.deepEqual(hidden.activity.recent, [])

  await call('/virtualcompany/api/roster', 'POST', '/virtualcompany/api/roster', { slug, action: 'company', domainVisible: true })
  const visible = await call('/virtualcompany/api/activity', 'GET', `/virtualcompany/api/activity?slug=${encodeURIComponent(slug)}`)
  assert.equal(visible.activity.domainVisible, true)
  assert.ok(visible.activity.recent.some((entry) => entry.taskId === 'T001'))
})

test('chat stores messages and replies offline without a provider key', async () => {
  const { slug, call } = await setup()
  const sent = await call('/virtualcompany/api/chat', 'POST', '/virtualcompany/api/chat', {
    slug,
    message: '把评审员拆成评审与安全两个常驻。',
  })
  assert.equal(sent.ok, true)
  assert.equal(sent.messages.length, 2)
  assert.equal(sent.messages[0].role, 'user')
  assert.equal(sent.messages[1].role, 'lead')
  assert.equal(sent.messages[1].offline, true)
  assert.match(sent.messages[1].text, /本地负责人摘要/)

  const history = await call('/virtualcompany/api/chat', 'GET', `/virtualcompany/api/chat?slug=${encodeURIComponent(slug)}`)
  assert.equal(history.messages.length, 2)
})
