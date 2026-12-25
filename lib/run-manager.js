/**
 * One active vcflow run + the HTTP bridge the interpreter calls into.
 *
 * Flow:
 *   vcflow run  ──(stdout ready)──▶  our poll  ──▶  snapshot for the panel
 *        │
 *        ├─ POST /bridge/node-start ─▶ DSH subagent (agents.js) ─▶ POST /callback
 *        └─ POST /bridge/node-inject / node-cancel ─▶ sendMessage / interrupt
 */
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { createAgentRunner } from './agents.js'
import { loadProviderPacing } from './provider-pacing.js'
import { InterpreterRun, resolveBinary } from './interpreter.js'
import { promises as nodeFsPromises } from 'node:fs'
import { ensureWorkflowDirs, readWorkflowGraph, runsDir } from './workflows.js'
import { averageNodeCost, computePacing } from './pacing.js'

const MAX_BRIDGE_BODY = 4 * 1024 * 1024

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BRIDGE_BODY) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(text.length === 0 ? {} : JSON.parse(text))
      } catch (error) {
        reject(new Error(`invalid JSON: ${error.message}`))
      }
    })
    request.on('error', reject)
  })
}

function sendJson(response, status, payload) {
  const text = JSON.stringify(payload)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  response.end(text)
}

export function createRunManager({ ctx, home, log = () => {}, quota = null }) {
  const agentRunner = createAgentRunner(ctx, { log, providerPacing: loadProviderPacing(home, log) })
  const bridgeToken = randomBytes(18).toString('hex')
  let bridgeServer = null
  let bridgePort = 0
  let current = null
  let pollTimer = null
  let lastRun = null

  function ensureBridge() {
    if (bridgeServer !== null) return Promise.resolve(bridgePort)
    return new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => {
        void handleBridge(request, response)
      })
      server.on('error', error => {
        log(`[vcflow] bridge server error: ${error.message}`)
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        bridgePort = server.address().port
        bridgeServer = server
        log(`[vcflow] bridge listening on 127.0.0.1:${String(bridgePort)}`)
        resolve(bridgePort)
      })
    })
  }

  async function handleBridge(request, response) {
    try {
      const token = request.headers['x-vc-token']
      if (token !== bridgeToken) {
        sendJson(response, 401, { ok: false, error: 'unauthorized' })
        return
      }
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method not allowed' })
        return
      }
      const payload = await readJsonBody(request)
      const run = current
      if (pathname === '/bridge/node-start') {
        if (run === null || run.runId !== payload.runId) {
          sendJson(response, 409, { ok: false, error: 'run not active' })
          return
        }
        const startedAt = Date.now()
        run.events.push({ type: 'node-start', nodeId: payload.nodeId, attempt: payload.attempt, at: startedAt })
        // Reply immediately: the interpreter's ureq call has a 10s timeout and ignores
        // the body, so provider pacing may wait (e.g. 15s) before startActivation.
        // Failures are reported to the interpreter through the normal /callback path.
        sendJson(response, 200, { ok: true, accepted: true })
        void agentRunner
          .startNode({
            runId: run.runId,
            nodeId: payload.nodeId,
            attempt: payload.attempt,
            prompt: payload.prompt ?? '',
            attrs: payload.attrs ?? {},
            cwd: run.cwd,
            onResult: result => onAgentResult(run, result),
          })
          .catch(error => log(`[vcflow] node ${payload.nodeId} start failed: ${error instanceof Error ? error.message : String(error)}`))
        return
      }
      if (pathname === '/bridge/node-cancel') {
        const cancelled = await agentRunner.cancelNode(payload.nodeId, payload.attempt, run?.runId)
        run?.events.push({ type: 'node-cancel', nodeId: payload.nodeId, attempt: payload.attempt, at: Date.now() })
        sendJson(response, 200, { ok: true, cancelled })
        return
      }
      if (pathname === '/bridge/node-inject') {
        const delivered = await agentRunner.injectNode(payload.nodeId, payload.attempt, payload.text, run?.runId)
        run?.events.push({ type: 'node-inject', nodeId: payload.nodeId, attempt: payload.attempt, at: Date.now(), delivered })
        sendJson(response, 200, { ok: true, delivered })
        return
      }
      sendJson(response, 404, { ok: false, error: 'not found' })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  function onAgentResult(run, result) {
    if (quota !== null && result.usage !== undefined && result.usage !== null) {
      quota.record({
        runId: run.runId,
        node: result.nodeId,
        provider: result.usage.provider,
        model: result.usage.model,
        tokensIn: result.usage.tokensIn,
        tokensOut: result.usage.tokensOut,
        tokensEstimated: result.usage.estimated === true,
      }).catch(error => log(`[vcflow] quota record failed: ${error instanceof Error ? error.message : String(error)}`))
    }
    run.events.push({
      type: 'node-result',
      nodeId: result.nodeId,
      attempt: result.attempt,
      ok: result.ok,
      error: result.error ?? '',
      at: Date.now(),
    })
    if (run.interp === null || run.interp.exited) {
      log(`[vcflow] result dropped (interpreter exited): ${result.nodeId}#${String(result.attempt)}`)
      return
    }
    run.interp.callback({
      nodeId: result.nodeId,
      attempt: result.attempt,
      ok: result.ok,
      output: result.output ?? '',
      error: result.error ?? '',
    }).catch(error => {
      log(`[vcflow] callback failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  function stopPoll() {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function finishCurrent(reason) {
    if (current === null) return
    current.done = true
    current.finishedAt = Date.now()
    current.endReason = reason
    lastRun = current
    void persistState(current)
    stopPoll()
    log(`[vcflow] run ${current.runId} ended (${reason})`)
    // Release the interpreter process once the run is final; status is served from the in-memory snapshot.
    const interp = current.interp
    if (interp !== null && !interp.exited) {
      try { interp.kill() } catch (error) { log(`[vcflow] kill interpreter failed: ${error instanceof Error ? error.message : String(error)}`) }
    }
  }

  async function start({ file, cwd, inputs, maxConcurrency }) {
    if (current !== null && !current.done) {
      return { ok: false, error: `已有流程在运行：${current.name}` }
    }
    const bin = resolveBinary()
    if (bin === null) return { ok: false, error: '找不到 vcflow 解释器二进制（bin/vcflow[.exe]）' }
    if (quota !== null) {
      const gate = await quota.check()
      if (!gate.ok) return { ok: false, error: gate.message }
    }
    let effectiveConcurrency = maxConcurrency
    let pacing = null
    if (quota !== null) {
      try {
        const info = await quota.status()
        pacing = computePacing({
          quotaStatus: info,
          nodeCostCny: averageNodeCost(info.entries),
          baseConcurrency: maxConcurrency,
        })
        if (!pacing.ok) return { ok: false, error: pacing.message }
        effectiveConcurrency = pacing.maxConcurrency
        if (pacing.limited) log(`[vcflow] ${pacing.message}`)
      } catch (error) {
        log(`[vcflow] pacing skipped: ${error instanceof Error ? error.message : String(error)}`)
        pacing = null
      }
    }
    await ensureWorkflowDirs(home)
    const graphResult = await readWorkflowGraph(home, file)
    if (!graphResult.ok) return { ok: false, error: graphResult.error }
    const port = await ensureBridge()

    const runId = `vcflow-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`
    const token = randomBytes(18).toString('hex')
    const statePath = path.join(runsDir(home), `${runId}.json`)
    const run = {
      runId,
      name: graphResult.name,
      file: graphResult.name,
      cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd(),
      graph: graphResult.graph,
      source: graphResult.source,
      startedAt: Date.now(),
      finishedAt: null,
      done: false,
      events: [],
      state: null,
      interp: null,
      endReason: '',
      pacing,
    }
    current = run
    const interp = new InterpreterRun({
      bin,
      file: path.join(await workflowsDirOf(home), graphResult.name),
      runId,
      cwd: run.cwd,
      token,
      statePath,
      bridgeUrl: `http://127.0.0.1:${String(port)}`,
      bridgeToken,
      maxConcurrency: effectiveConcurrency,
      inputs: inputs ?? {},
      onLine: line => {
        if (line.type === 'stderr') run.events.push({ type: 'stderr', text: line.text, at: Date.now() })
        if (line.type === 'finished') run.events.push({ type: 'finished', at: Date.now() })
      },
      onExit: info => {
        if (!run.done) finishCurrent(info.kind === 'exit' ? `exit ${String(info.code)}` : `error ${info.error ?? ''}`)
      },
    })
    run.interp = interp
    interp.start()
    try {
      await Promise.race([
        interp.ready,
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('vcflow 未在 10 秒内就绪')), 10000)),
      ])
    } catch (error) {
      finishCurrent('start failed')
      interp.kill()
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    pollTimer = setInterval(() => {
      void pollOnce()
    }, 700)
    void pollOnce()
    return { ok: true, snapshot: snapshot() }
  }

  async function pollOnce() {
    const run = current
    if (run === null || run.done || run.interp === null) return
    try {
      const result = await run.interp.status()
      if (result.ok && result.body !== null) {
        run.state = result.body
        await persistState(run)
        if (result.body?.run?.finished === true) {
          finishCurrent('finished')
          return
        }
      }
    } catch (error) {
      log(`[vcflow] status poll failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The host process can write under ~/.dsh even when the interpreter binary cannot. */
  async function persistState(run) {
    if (run.state === null) return
    try {
      const file = path.join(runsDir(home), `${run.runId}.json`)
      const payload = {
        runId: run.runId,
        name: run.name,
        cwd: run.cwd,
        savedAt: new Date().toISOString(),
        state: run.state,
      }
      await nodeFsPromises.writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
    } catch (error) {
      log(`[vcflow] state persist failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function control(cmd) {
    const run = current
    if (run === null || run.done || run.interp === null) return { ok: false, error: '当前没有运行中的流程' }
    const result = await run.interp.control(cmd)
    void pollOnce()
    return result
  }

  /** Deliver a message to a running node subagent through the host's native sendMessage. */
  async function sendToNode(nodeId, text, runId) {
    const run = current
    if (run === null || run.done) return { ok: false, error: '当前没有运行中的流程' }
    if (typeof runId === 'string' && runId.length > 0 && runId !== run.runId) return { ok: false, error: 'runId 不匹配' }
    const nodes = Array.isArray(run.state?.nodes) ? run.state.nodes : []
    const node = nodes.find(n => n.id === nodeId)
    if (node === undefined) return { ok: false, error: `没有节点 ${nodeId}` }
    if (node.status !== 'running') return { ok: false, error: `节点 ${nodeId} 不在运行中（${String(node.status)}）` }
    const attempt = Number(node.attempts) > 0 ? Number(node.attempts) : 1
    const delivered = await agentRunner.injectNode(nodeId, attempt, text, run.runId)
    run.events.push({ type: 'node-inject', nodeId, attempt, at: Date.now(), delivered, source: 'message' })
    return delivered ? { ok: true, node: nodeId, attempt } : { ok: false, error: '消息未送达（子代理可能已结束或宿主不支持 sendMessage）' }
  }

  function snapshot() {
    const run = current ?? lastRun
    if (run === null) {
      return { ok: true, running: false, runId: null, name: null, file: null, state: null, graph: null, events: [], agents: 0 }
    }
    return {
      ok: true,
      running: !run.done,
      runId: run.runId,
      name: run.name,
      file: run.file,
      cwd: run.cwd,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      endReason: run.endReason,
      graph: run.graph,
      state: run.state,
      events: run.events.slice(-80),
      agents: agentRunner.liveCount,
      parentId: agentRunner.parentId,
      pacing: run.pacing ?? null,
    }
  }

  async function dispose() {
    stopPoll()
    if (current !== null && current.interp !== null && !current.interp.exited) {
      await current.interp.shutdown()
      current.interp.kill()
    }
    await agentRunner.dispose()
    if (bridgeServer !== null) {
      await new Promise(resolve => bridgeServer.close(resolve))
      bridgeServer = null
    }
  }

  return { start, control, sendToNode, snapshot, dispose, ensureBridge }
}

async function workflowsDirOf(home) {
  const { workflowsDir } = await import('./workflows.js')
  return workflowsDir(home)
}
