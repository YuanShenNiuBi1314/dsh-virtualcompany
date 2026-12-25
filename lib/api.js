/**
 * Local HTTP API for the v2 panel (left sidebar) and right-sidebar task tab.
 *
 *   GET  /virtualcompany-v2/api/panel               snapshot + workflow list
 *   GET  /virtualcompany-v2/api/workflows           workflow list
 *   GET  /virtualcompany-v2/api/workflow?name=      source + parsed graph
 *   POST /virtualcompany-v2/api/workflow            { name, source } validate + save
 *   POST /virtualcompany-v2/api/validate            { source } → graph | error
 *   POST /virtualcompany-v2/api/run                 { name, cwd, inputs, maxConcurrency }
 *   POST /virtualcompany-v2/api/control             { op, node?, text?, attrs?, name?, value? }
 *   POST /virtualcompany-v2/api/inject              { node, text }
 */
import { resolveBinary } from './interpreter.js'
import { listWorkflows, readWorkflowGraph, validateSource, writeWorkflow } from './workflows.js'
import { renderAgentView, resolveRole, handleAgentSend } from './agent-view.js'
import { loadMachines, applyMachineAction } from './machines.js'

const MAX_BODY = 512 * 1024

function sendJson(response, status, payload) {
  const text = JSON.stringify(payload)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('content-length', Buffer.byteLength(text))
  response.end(text)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`invalid JSON: ${error.message}`)
  }
}

export function registerApi(ctx, { home, manager, owner, clarify = null, quota = null, providerIntel = null, messages = null, log = () => {} }) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return () => {}
  const connection = ctx.get('connection')
  const rejected = (request, response) => {
    try {
      const status = connection?.requestRejection?.(request)
      if (status !== undefined && status !== 0) {
        response.statusCode = status
        response.end()
        return true
      }
    } catch {
      // local loopback route; missing guard does not block
    }
    return false
  }
  const route = (path, methods, handler, allowToken = false) => {
    const allowed = Array.isArray(methods) ? methods : [methods]
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path,
      handler: async (request, response) => {
        // Token-gated script routes authenticate with x-vc-token instead of the GUI cookie.
        const hasToken = allowToken && typeof request.headers['x-vc-token'] === 'string' && request.headers['x-vc-token'].length > 0
        if (!hasToken && rejected(request, response)) return
        if (!allowed.includes(request.method)) {
          response.statusCode = 405
          response.setHeader('allow', allowed.join(', '))
          response.end()
          return
        }
        try {
          await handler(request, response)
        } catch (error) {
          sendJson(response, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    }), `virtualcompany-v2: ${allowed.join('/')} ${path}`)
  }

  route('/virtualcompany-v2/api/panel', 'GET', async (_request, response) => {
    sendJson(response, 200, {
      ok: true,
      snapshot: manager.snapshot(),
      workflows: await listWorkflows(home),
      binary: resolveBinary() !== null,
    })
  })

  route('/virtualcompany-v2/api/machines', ['GET', 'POST'], async (request, response) => {
    if (request.method === 'GET') {
      sendJson(response, 200, { ok: true, ...loadMachines(home) })
      return
    }
    const body = await readBody(request)
    sendJson(response, 200, applyMachineAction(home, body))
  })

  route('/virtualcompany-v2/api/messages', ['GET', 'POST'], async (request, response) => {
    if (request.method === 'GET') {
      sendJson(response, 200, { ok: true, messages: messages ? messages.list(200) : [] })
      return
    }
    const body = await readBody(request)
    const action = String(body.action ?? 'send')
    if (action === 'read') {
      const changed = messages ? messages.markRead() : 0
      sendJson(response, 200, { ok: true, changed })
      return
    }
    const to = String(body.to ?? 'user').trim() || 'user'
    const text = String(body.text ?? '').trim()
    if (text.length === 0) { sendJson(response, 200, { ok: false, error: 'text is empty' }); return }
    const from = String(body.from ?? 'user')
    const runId = typeof body.runId === 'string' ? body.runId : undefined
    if (to === 'user') {
      const message = messages ? messages.add({ from, to: 'user', text, runId }) : null
      sendJson(response, 200, message ? { ok: true, message } : { ok: false, error: 'message store missing' })
      return
    }
    const result = await manager.sendToNode(to, text, runId)
    if (result.ok && messages) messages.add({ from, to, text, runId })
    sendJson(response, 200, result)
  })

  const requestRole = (request) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const headerToken = request.headers['x-vc-token']
    const token = Array.isArray(headerToken)
      ? headerToken[0]
      : typeof headerToken === 'string' && headerToken.length > 0
        ? headerToken
        : url.searchParams.get('token')
    return resolveRole(token)
  }

  route('/virtualcompany-v2/api/agent/send', 'POST', async (request, response) => {
    const role = requestRole(request)
    if (role === null) {
      sendJson(response, 401, { ok: false, error: 'invalid token (owner=NBmanager, worker=worker)' })
      return
    }
    const body = await readBody(request)
    const result = await handleAgentSend({ role, body, messages, manager })
    const { status, ...payload } = result
    sendJson(response, status, payload)
  }, true)

  route('/virtualcompany-v2/api/agent/view', 'GET', async (request, response) => {
    const role = requestRole(request)
    if (role === null) {
      sendJson(response, 401, { ok: false, error: 'invalid token (owner=NBmanager, worker=worker)' })
      return
    }
    const messagesList = messages ? messages.list(200) : []
    const quotaStatus = role === 'owner' && quota ? await quota.status() : null
    let clarifyOpen = 0
    if (clarify) {
      try {
        const info = await clarify.list()
        clarifyOpen = typeof info?.open === 'number' ? info.open : 0
      } catch { /* the view must still render when the clarify store is unreadable */ }
    }
    sendJson(response, 200, {
      ok: true,
      role,
      view: renderAgentView({ role, snapshot: manager.snapshot(), quota: quotaStatus, clarify: { open: clarifyOpen }, messages: messagesList }),
    })
  }, true)

  route('/virtualcompany-v2/api/owner', 'GET', async (_request, response) => {
    sendJson(response, 200, { ok: true, owner: owner ? await owner.status() : null })
  })

  route('/virtualcompany-v2/api/owner/messages', 'GET', async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const max = Number(url.searchParams.get('max') ?? 60)
    sendJson(response, 200, { ok: true, ...(owner ? await owner.readHistory(Number.isFinite(max) ? max : 60) : { messages: [] }) })
  })

  route('/virtualcompany-v2/api/owner/start', 'POST', async (request, response) => {
    const body = await readBody(request)
    if (!owner) { sendJson(response, 200, { ok: false, error: 'owner manager missing' }); return }
    const state = await owner.ensure({ cwd: typeof body.cwd === 'string' ? body.cwd : undefined })
    sendJson(response, 200, { ok: true, owner: state })
  })

  route('/virtualcompany-v2/api/owner/send', 'POST', async (request, response) => {
    const body = await readBody(request)
    if (!owner) { sendJson(response, 200, { ok: false, error: 'owner manager missing' }); return }
    const text = String(body.text ?? '').trim()
    if (text.length === 0) { sendJson(response, 200, { ok: false, error: 'text is empty' }); return }
    const result = await owner.send(text)
    sendJson(response, 200, { ok: true, accepted: true, sessionId: result.sessionId, beforeSeq: result.beforeSeq })
  })

  route('/virtualcompany-v2/api/owner/wait', 'POST', async (request, response) => {
    const body = await readBody(request)
    if (!owner) { sendJson(response, 200, { ok: false, error: 'owner manager missing' }); return }
    const result = await owner.waitFor({
      afterSeq: typeof body.afterSeq === 'number' ? body.afterSeq : undefined,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 60000,
    })
    sendJson(response, 200, { ok: true, ...result })
  })

  route('/virtualcompany-v2/api/owner/reset', 'POST', async (_request, response) => {
    if (!owner) { sendJson(response, 200, { ok: false, error: 'owner manager missing' }); return }
    sendJson(response, 200, await owner.reset())
  })

  route('/virtualcompany-v2/api/clarify', 'GET', async (_request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    sendJson(response, 200, { ok: true, ...(await clarify.list()) })
  })

  route('/virtualcompany-v2/api/clarify/ask', 'POST', async (request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    const body = await readBody(request)
    try {
      const round = await clarify.ask({ title: body.title, context: body.context, questions: body.questions })
      sendJson(response, 200, { ok: true, round })
    } catch (error) {
      sendJson(response, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })

  route('/virtualcompany-v2/api/clarify/answer', 'POST', async (request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    const body = await readBody(request)
    sendJson(response, 200, await clarify.answer({
      roundId: String(body.roundId ?? ''),
      qid: String(body.qid ?? ''),
      optionId: body.optionId === undefined || body.optionId === null ? null : String(body.optionId),
      custom: typeof body.custom === 'string' ? body.custom : '',
    }))
  })

  route('/virtualcompany-v2/api/clarify/approve', 'POST', async (request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    const body = await readBody(request)
    sendJson(response, 200, await clarify.approveAll({ roundId: String(body.roundId ?? '') }))
  })

  route('/virtualcompany-v2/api/clarify/explain', 'POST', async (request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    const body = await readBody(request)
    sendJson(response, 200, await clarify.explain({
      roundId: String(body.roundId ?? ''),
      qid: String(body.qid ?? ''),
      optionId: String(body.optionId ?? ''),
    }))
  })

  route('/virtualcompany-v2/api/clarify/close', 'POST', async (request, response) => {
    if (!clarify) { sendJson(response, 200, { ok: false, error: 'clarify store missing' }); return }
    const body = await readBody(request)
    sendJson(response, 200, await clarify.close({ roundId: String(body.roundId ?? '') }))
  })

  route('/virtualcompany-v2/api/workflows', 'GET', async (_request, response) => {
    sendJson(response, 200, { ok: true, workflows: await listWorkflows(home), binary: resolveBinary() !== null })
  })

  route('/virtualcompany-v2/api/workflow', ['GET', 'POST'], async (request, response) => {
    if (request.method === 'GET') {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const result = await readWorkflowGraph(home, url.searchParams.get('name') ?? '')
      sendJson(response, 200, result)
      return
    }
    const body = await readBody(request)
    const name = String(body.name ?? '')
    const source = String(body.source ?? '')
    // Validate before saving so a broken workflow never replaces a working file.
    const parsed = await validateSource(home, source)
    if (!parsed.ok) {
      sendJson(response, 200, { ok: false, error: parsed.error })
      return
    }
    const saved = await writeWorkflow(home, name, source)
    if (!saved.ok) {
      sendJson(response, 200, saved)
      return
    }
    sendJson(response, 200, { ok: true, name: saved.name, graph: parsed.graph })
  })

  route('/virtualcompany-v2/api/validate', 'POST', async (request, response) => {
    const body = await readBody(request)
    sendJson(response, 200, await validateSource(home, String(body.source ?? '')))
  })

  route('/virtualcompany-v2/api/run', 'POST', async (request, response) => {
    const body = await readBody(request)
    const result = await manager.start({
      file: String(body.name ?? ''),
      cwd: typeof body.cwd === 'string' && body.cwd.length > 0 ? body.cwd : undefined,
      inputs: body.inputs ?? {},
      maxConcurrency: typeof body.maxConcurrency === 'number' ? body.maxConcurrency : undefined,
    })
    sendJson(response, 200, result)
  })

  route('/virtualcompany-v2/api/control', 'POST', async (request, response) => {
    const body = await readBody(request)
    sendJson(response, 200, await manager.control(body))
  })

  route('/virtualcompany-v2/api/inject', 'POST', async (request, response) => {
    const body = await readBody(request)
    sendJson(response, 200, await manager.control({ op: 'inject', node: String(body.node ?? ''), text: String(body.text ?? '') }))
  })

  route('/virtualcompany-v2/api/quota', ['GET', 'POST'], async (request, response) => {
    if (!quota) { sendJson(response, 200, { ok: false, error: 'quota store missing' }); return }
    if (request.method === 'GET') {
      sendJson(response, 200, await quota.status())
      return
    }
    const body = await readBody(request)
    if (body.reset === true) { sendJson(response, 200, await quota.resetSpent()); return }
    if (body.prices !== undefined) {
      const result = await quota.setPrices(body.prices)
      if (!result.ok) { sendJson(response, 200, result); return }
    }
    if (body.weeklyBudgetCny !== undefined) {
      sendJson(response, 200, await quota.setBudget(body.weeklyBudgetCny))
      return
    }
    sendJson(response, 200, await quota.status())
  })

  route('/virtualcompany-v2/api/providers', ['GET', 'POST'], async (request, response) => {
    if (!providerIntel) { sendJson(response, 200, { ok: false, error: 'provider intel missing' }); return }
    if (request.method === 'GET') {
      sendJson(response, 200, { ok: true, providers: await providerIntel.list() })
      return
    }
    const body = await readBody(request)
    const action = String(body.action ?? '')
    if (action === 'refresh') sendJson(response, 200, await providerIntel.refresh())
    else if (action === 'read') sendJson(response, 200, await providerIntel.read(String(body.id ?? '')))
    else if (action === 'save') sendJson(response, 200, await providerIntel.save(String(body.id ?? ''), String(body.markdown ?? '')))
    else if (action === 'models') sendJson(response, 200, { ok: true, models: await providerIntel.models(String(body.id ?? '')) })
    else sendJson(response, 200, { ok: false, error: `未知 action：${action}` })
  })
}
