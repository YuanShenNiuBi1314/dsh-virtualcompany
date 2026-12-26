/**
 * Registry of active vcflow runs (root + nested `kind "workflow"` children) and
 * the HTTP bridge every interpreter calls back into.
 *
 * Flow:
 *   vcflow run  ──(stdout ready)──▶  poll  ──▶  snapshot for the panel
 *        │
 *        ├─ POST /bridge/node-start ─▶ DSH subagent / shell / child workflow ─▶ POST /callback
 *        └─ POST /bridge/node-inject / node-cancel ─▶ sendMessage / interrupt / cascade cancel
 *
 * Every bridge payload carries the originating runId so child interpreters share
 * one bridge without steering each other's nodes.
 */
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { readFile, realpath } from 'node:fs/promises'
import { createAgentRunner } from './agents.js'
import { loadProviderPacing } from './provider-pacing.js'
import { InterpreterRun, parseWorkflow, resolveBinary } from './interpreter.js'
import { promises as nodeFsPromises } from 'node:fs'
import { ensureWorkflowDirs, readWorkflowGraph, resolveChildWorkflow, runsDir, workflowsDir } from './workflows.js'
import { averageNodeCost, computePacing } from './pacing.js'

const MAX_BRIDGE_BODY = 4 * 1024 * 1024
const BINARY_MISSING = '找不到 vcflow 解释器二进制（bin/vcflow[.exe]）'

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

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export function createRunManager({ ctx, home, log = () => {}, quota = null, pollIntervalMs = 700, maxWorkflowDepth = 4 }) {
  const agentRunner = createAgentRunner(ctx, { log, providerPacing: loadProviderPacing(home, log) })
  const bridgeToken = randomBytes(18).toString('hex')
  const depthLimit = Number.isInteger(maxWorkflowDepth) && maxWorkflowDepth >= 0 ? maxWorkflowDepth : 4
  let bridgeServer = null
  let bridgePort = 0
  /** Active runs (root + all descendants): runId -> Run */
  const runs = new Map()
  let rootRunId = null
  let lastRun = null
  let pollTimer = null

  function activeRoot() {
    return rootRunId !== null ? runs.get(rootRunId) ?? null : null
  }

  function findRun(runId) {
    if (typeof runId === 'string' && runId.length > 0) return runs.get(runId) ?? null
    return activeRoot()
  }

  function newRunId() {
    let id = `vcflow-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    while (runs.has(id)) id = `vcflow-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    return id
  }

  function emit(run, event) {
    if (run === null || run === undefined) return
    run.events.push({ ...event, at: Date.now() })
  }

  function stopPoll() {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function finalizeRun(run, reason) {
    if (run.done) return
    run.done = true
    run.finishedAt = Date.now()
    run.endReason = reason
    runs.delete(run.runId)
    void persistState(run)
    void agentRunner.cancelRun(run.runId).catch(error => log(`[vcflow] cancel run ${run.runId} failed: ${errorText(error)}`))
    if (run.interp !== null && !run.interp.exited) {
      try { run.interp.kill() } catch (error) { log(`[vcflow] kill interpreter failed: ${errorText(error)}`) }
    }
  }

  async function finishRoot(run, reason) {
    if (run.done || run.finishing) return
    // Block new node-start requests while descendants are being cancelled so
    // a freshly accepted workflow node cannot slip into the run being ended.
    run.finishing = true
    await cancelDescendants(run)
    finalizeRun(run, reason)
    lastRun = run
    if (rootRunId === run.runId) rootRunId = null
    if (runs.size === 0) stopPoll()
    log(`[vcflow] run ${run.runId} ended (${reason})`)
  }

  async function cancelChildTree(parentRun, record) {
    if (record.cancelled || record.settled) return
    record.cancelled = true
    record.settled = true
    parentRun.children.delete(record.key)
    const child = record.childRun
    if (child !== null && child !== undefined) {
      for (const sub of [...child.children.values()]) await cancelChildTree(child, sub)
      try {
        await agentRunner.cancelRun(child.runId)
      } catch (error) {
        log(`[vcflow] cancel run ${child.runId} failed: ${errorText(error)}`)
      }
      finalizeRun(child, 'cancelled')
    }
    emit(parentRun, {
      type: 'child.finished',
      childRunId: record.childRunId,
      nodeId: record.nodeId,
      attempt: record.attempt,
      file: record.file,
      ok: false,
      error: `childRunId=${record.childRunId}: cancelled`,
    })
  }

  async function cancelDescendants(run) {
    for (const record of [...run.children.values()]) {
      await cancelChildTree(run, record)
    }
  }

  async function failChild(parent, record, reason) {
    if (record.cancelled || record.settled) return
    record.settled = true
    parent.children.delete(record.key)
    const child = record.childRun
    if (child !== null && child !== undefined) {
      // Per the contract, failChild finalizes only the child run here; any
      // nested runs still registered are cancelled by the next poll because
      // their parent run is gone. Keeping this synchronous also prevents an
      // in-flight pollRun from mislabeling this failure as `cancelled`.
      finalizeRun(child, 'failed')
    }
    const full = `childRunId=${record.childRunId}: ${reason}`
    emit(parent, {
      type: 'child.finished',
      childRunId: record.childRunId,
      nodeId: record.nodeId,
      attempt: record.attempt,
      file: record.file,
      ok: false,
      error: full,
    })
    deliverParentResult(parent, { nodeId: record.nodeId, attempt: record.attempt, ok: false, output: '', error: full })
  }

  function deliverParentResult(parentRun, result) {
    if (parentRun.done || parentRun.interp === null || parentRun.interp.exited) return
    void parentRun.interp
      .callback({
        nodeId: result.nodeId,
        attempt: result.attempt,
        ok: result.ok,
        output: result.output ?? '',
        error: result.error ?? '',
      })
      .catch(error => log(`[vcflow] callback failed: ${errorText(error)}`))
  }

  async function completeChild(parent, record, child) {
    if (record.cancelled || record.settled) return
    const state = child.state
    if (!(state?.run?.finished === true && Number(state?.run?.endReached ?? 0) > 0)) {
      await failChild(parent, record, 'child workflow finished without reaching end (endReached=0)')
      return
    }
    const nodes = Array.isArray(state.nodes) ? state.nodes : []
    let out
    if (record.output !== undefined) {
      const target = String(record.output).trim()
      if (target.length === 0) {
        await failChild(parent, record, 'output must not be empty after template rendering')
        return
      }
      const node = nodes.find(n => n.id === target)
      if (node === undefined) {
        await failChild(parent, record, `output node '${target}' not found in child workflow`)
        return
      }
      out = node.output ?? ''
    } else {
      const events = Array.isArray(state.events) ? state.events : []
      out = events
        .filter(e => e.kind === 'edge.end')
        .map(e => {
          const node = nodes.find(n => n.id === e.from)
          return `## ${e.from}\n${node?.output ?? ''}`
        })
        .join('\n\n')
    }
    record.settled = true
    parent.children.delete(record.key)
    finalizeRun(child, 'finished')
    emit(parent, {
      type: 'child.finished',
      childRunId: record.childRunId,
      nodeId: record.nodeId,
      attempt: record.attempt,
      file: record.file,
      ok: true,
      error: '',
    })
    deliverParentResult(parent, { nodeId: record.nodeId, attempt: record.attempt, ok: true, output: out, error: '' })
  }

  async function onChildExit(child, info) {
    if (child.done) return
    const parent = child.parentRunId !== null ? runs.get(child.parentRunId) ?? null : null
    const record = parent?.children.get(child.parentNodeKey)
    if (parent === null || record === undefined) {
      await cancelDescendants(child)
      finalizeRun(child, 'cancelled')
      return
    }
    if (record.cancelled || record.settled) {
      await cancelDescendants(child)
      finalizeRun(child, 'cancelled')
      return
    }
    if (record.starting) {
      // The process died before the ready handshake.  `interp.ready` rejects
      // in the same tick; let startWorkflowNode report that error message
      // (e.g. "child interpreter not ready within 10s" / the ready error)
      // instead of racing it with an "exited before finishing" failure.
      // Remember the exit in case ready already resolved concurrently.
      record.pendingExit = info
      return
    }
    const state = child.state
    if (state?.run?.finished === true && Number(state?.run?.endReached ?? 0) > 0) {
      await completeChild(parent, record, child)
      return
    }
    if (info.kind === 'exit') {
      await failChild(parent, record, `child interpreter exited before finishing (exit ${String(info.code)})`)
    } else {
      await failChild(parent, record, `child interpreter error: ${info.error ?? ''}`)
    }
  }

  async function buildChildInputs(parentRun, attrs) {
    if (parentRun.interp !== null && !parentRun.interp.exited) {
      try {
        const result = await parentRun.interp.status()
        if (result.ok && result.body !== null && result.body !== undefined) parentRun.state = result.body
      } catch {
        // best-effort refresh; fall back to the last polled snapshot
      }
    }
    // Use a null-prototype map so legitimate input names such as `__proto__`
    // become own enumerable keys instead of hitting Object.prototype's setter.
    const inputs = Object.create(null)
    const inherited = parentRun.state?.inputs
    if (inherited !== null && typeof inherited === 'object' && !Array.isArray(inherited)) {
      for (const [key, value] of Object.entries(inherited)) {
        if (typeof value === 'string') inputs[key] = value
      }
    }
    let overrides = attrs?.inputs
    if (overrides === undefined) overrides = {}
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      return { ok: false, reason: 'workflow inputs must be an object' }
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === 'string') inputs[key] = value
      else if (typeof value === 'number' || typeof value === 'boolean') inputs[key] = String(value)
      else return { ok: false, reason: `workflow inputs.${key} must be string, number or boolean` }
    }
    for (const key of Object.keys(inputs)) {
      if (key.length === 0) return { ok: false, reason: 'input name must not be empty' }
      if (key.includes('=')) return { ok: false, reason: `input name '${key}' contains '='` }
    }
    return { ok: true, inputs }
  }

  async function startWorkflowNode(parentRun, payload) {
    const nodeId = payload.nodeId
    const attempt = payload.attempt
    const attrs = payload.attrs ?? {}
    const spec = typeof attrs.workflow === 'string' ? attrs.workflow : ''
    const childRunId = newRunId()
    const key = `${nodeId}#${attempt}`
    const record = {
      key,
      nodeId,
      attempt,
      childRunId,
      file: spec,
      output: typeof attrs.output === 'string' ? attrs.output : undefined,
      childRun: null,
      cancelled: false,
      settled: false,
      starting: false,
      pendingExit: null,
    }
    parentRun.children.set(key, record)
    emit(parentRun, {
      type: 'child.started',
      childRunId,
      nodeId,
      attempt,
      file: spec,
      parentRunId: parentRun.runId,
    })

    const aborted = async () => {
      if (!record.cancelled && !parentRun.done && parentRun.finishing !== true) return false
      if (!record.cancelled) await cancelChildTree(parentRun, record)
      return true
    }

    if (String(attrs.kind ?? '') !== 'workflow') {
      await failChild(parentRun, record, 'not a workflow node')
      return
    }
    const depth = parentRun.depth + 1
    if (depth > depthLimit) {
      await failChild(parentRun, record, `workflow nesting depth ${depth} exceeds limit ${depthLimit}`)
      return
    }

    const resolved = await resolveChildWorkflow(home, parentRun.filePath, spec)
    if (await aborted()) return
    if (!resolved.ok) {
      await failChild(parentRun, record, resolved.reason)
      return
    }
    record.file = resolved.rel

    const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
    const cycleIndex = parentRun.ancestorFiles.findIndex(file => sameFile(file, resolved.filePath))
    if (cycleIndex >= 0) {
      await failChild(
        parentRun,
        record,
        `workflow recursion cycle: ${[...parentRun.ancestorRels.slice(cycleIndex), resolved.rel].join(' -> ')}`,
      )
      return
    }

    const bin = resolveBinary()
    if (bin === null) {
      await failChild(parentRun, record, BINARY_MISSING)
      return
    }
    let source
    try {
      source = await readFile(resolved.filePath, 'utf8')
    } catch (error) {
      await failChild(parentRun, record, `cannot read workflow file '${resolved.rel}': ${errorText(error)}`)
      return
    }
    if (await aborted()) return

    const parsed = parseWorkflow(bin, resolved.filePath)
    if (!parsed.ok) {
      await failChild(parentRun, record, `workflow parse failed: ${parsed.error}`)
      return
    }
    const graph = parsed.graph

    const built = await buildChildInputs(parentRun, attrs)
    if (await aborted()) return
    if (!built.ok) {
      await failChild(parentRun, record, built.reason)
      return
    }

    const child = {
      runId: childRunId,
      parentRunId: parentRun.runId,
      parentNodeId: nodeId,
      parentNodeKey: key,
      depth,
      name: graph.name,
      file: resolved.rel,
      rel: resolved.rel,
      filePath: resolved.filePath,
      ancestorFiles: [...parentRun.ancestorFiles, resolved.filePath],
      ancestorRels: [...parentRun.ancestorRels, resolved.rel],
      cwd: parentRun.cwd,
      graph,
      source,
      startedAt: Date.now(),
      finishedAt: null,
      done: false,
      finishing: false,
      events: [],
      state: null,
      interp: null,
      endReason: '',
      pacing: parentRun.pacing ?? null,
      maxConcurrency: parentRun.maxConcurrency,
      children: new Map(),
      pollInFlight: false,
    }
    runs.set(childRunId, child)
    record.childRun = child

    const interp = new InterpreterRun({
      bin,
      file: resolved.filePath,
      runId: childRunId,
      cwd: parentRun.cwd,
      token: randomBytes(18).toString('hex'),
      statePath: '',
      bridgeUrl: `http://127.0.0.1:${String(bridgePort)}`,
      bridgeToken,
      maxConcurrency: parentRun.maxConcurrency,
      inputs: built.inputs,
      onLine: line => {
        if (line.type === 'stderr') emit(child, { type: 'stderr', text: line.text })
        if (line.type === 'finished') emit(child, { type: 'finished' })
      },
      onExit: info => {
        void onChildExit(child, info).catch(error => {
          log(`[vcflow] child exit handling failed for ${child.runId}: ${errorText(error)}`)
        })
      },
    })
    child.interp = interp
    record.starting = true
    interp.start()

    let timer = null
    let readyError = null
    try {
      await Promise.race([
        interp.ready,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('child interpreter not ready within 10s')), 10000)
        }),
      ])
    } catch (error) {
      readyError = error
    }
    if (timer !== null) clearTimeout(timer)
    record.starting = false
    if (readyError !== null) {
      if (await aborted()) {
        if (!child.done) finalizeRun(child, 'cancelled')
        return
      }
      interp.kill()
      await failChild(parentRun, record, errorText(readyError))
      return
    }

    const pendingExit = record.pendingExit
    if (pendingExit !== null) {
      record.pendingExit = null
      await onChildExit(child, pendingExit)
      return
    }

    if (await aborted()) {
      if (!child.done) finalizeRun(child, 'cancelled')
      return
    }
  }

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
      const payloadRunId = typeof payload.runId === 'string' ? payload.runId : ''
      const run = findRun(payloadRunId)
      if (pathname === '/bridge/node-start') {
        if (run === null || run.done || run.finishing === true || (payloadRunId.length > 0 && run.runId !== payloadRunId)) {
          sendJson(response, 409, { ok: false, error: 'run not active' })
          return
        }
        emit(run, { type: 'node-start', nodeId: payload.nodeId, attempt: payload.attempt })
        // Reply immediately: the interpreter's ureq call has a 10s timeout and ignores
        // the body, so provider pacing may wait (e.g. 15s) before startActivation.
        // Failures are reported to the interpreter through the normal /callback path.
        sendJson(response, 200, { ok: true, accepted: true })
        if (String(payload.attrs?.kind ?? 'agent') === 'workflow') {
          void startWorkflowNode(run, payload).catch(error => {
            log(`[vcflow] workflow node ${payload.nodeId}#${payload.attempt} start failed: ${errorText(error)}`)
            const record = run.children.get(`${payload.nodeId}#${payload.attempt}`)
            if (record !== undefined) {
              void failChild(run, record, errorText(error)).catch(failError => {
                log(`[vcflow] workflow node ${payload.nodeId}#${payload.attempt} failure report failed: ${errorText(failError)}`)
              })
            }
          })
          return
        }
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
          .catch(error => log(`[vcflow] node ${payload.nodeId} start failed: ${errorText(error)}`))
        return
      }
      if (pathname === '/bridge/node-cancel') {
        emit(run, { type: 'node-cancel', nodeId: payload.nodeId, attempt: payload.attempt })
        const record = run?.children.get(`${payload.nodeId}#${payload.attempt}`)
        if (record !== undefined) {
          await cancelChildTree(run, record)
          sendJson(response, 200, { ok: true, cancelled: true })
          return
        }
        const cancelled = await agentRunner.cancelNode(payload.nodeId, payload.attempt, run?.runId ?? payload.runId)
        sendJson(response, 200, { ok: true, cancelled })
        return
      }
      if (pathname === '/bridge/node-inject') {
        const record = run?.children.get(`${payload.nodeId}#${payload.attempt}`)
        let delivered = false
        if (record === undefined) {
          delivered = await agentRunner.injectNode(payload.nodeId, payload.attempt, payload.text, run?.runId ?? payload.runId)
        }
        emit(run, { type: 'node-inject', nodeId: payload.nodeId, attempt: payload.attempt, delivered })
        sendJson(response, 200, { ok: true, delivered })
        return
      }
      sendJson(response, 404, { ok: false, error: 'not found' })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: errorText(error) })
    }
  }

  function onAgentResult(run, result) {
    if (quota !== null && result.usage !== undefined && result.usage !== null) {
      quota
        .record({
          runId: run.runId,
          node: result.nodeId,
          provider: result.usage.provider,
          model: result.usage.model,
          tokensIn: result.usage.tokensIn,
          tokensOut: result.usage.tokensOut,
          tokensEstimated: result.usage.estimated === true,
        })
        .catch(error => log(`[vcflow] quota record failed: ${errorText(error)}`))
    }
    if (run.done) return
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
    run.interp
      .callback({
        nodeId: result.nodeId,
        attempt: result.attempt,
        ok: result.ok,
        output: result.output ?? '',
        error: result.error ?? '',
      })
      .catch(error => {
        log(`[vcflow] callback failed: ${errorText(error)}`)
      })
  }

  async function start({ file, cwd, inputs, maxConcurrency }) {
    const existing = activeRoot()
    if (existing !== null && !existing.done) {
      return { ok: false, error: `已有流程在运行：${existing.name}` }
    }
    const bin = resolveBinary()
    if (bin === null) return { ok: false, error: BINARY_MISSING }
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
        log(`[vcflow] pacing skipped: ${errorText(error)}`)
        pacing = null
      }
    }
    await ensureWorkflowDirs(home)
    const graphResult = await readWorkflowGraph(home, file)
    if (!graphResult.ok) return { ok: false, error: graphResult.error }
    const port = await ensureBridge()
    const graphFilePath = await realpath(path.join(workflowsDir(home), graphResult.name))

    const runId = newRunId()
    const token = randomBytes(18).toString('hex')
    const statePath = path.join(runsDir(home), `${runId}.json`)
    const run = {
      runId,
      parentRunId: null,
      parentNodeId: null,
      parentNodeKey: null,
      depth: 0,
      name: graphResult.name,
      file: graphResult.name,
      rel: graphResult.name,
      filePath: graphFilePath,
      ancestorFiles: [graphFilePath],
      ancestorRels: [graphResult.name],
      cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd(),
      graph: graphResult.graph,
      source: graphResult.source,
      startedAt: Date.now(),
      finishedAt: null,
      done: false,
      finishing: false,
      events: [],
      state: null,
      interp: null,
      endReason: '',
      pacing,
      maxConcurrency: effectiveConcurrency,
      children: new Map(),
      pollInFlight: false,
    }
    runs.set(runId, run)
    rootRunId = runId
    const interp = new InterpreterRun({
      bin,
      file: graphFilePath,
      runId,
      cwd: run.cwd,
      token,
      statePath,
      bridgeUrl: `http://127.0.0.1:${String(port)}`,
      bridgeToken,
      maxConcurrency: effectiveConcurrency,
      inputs: inputs ?? {},
      onLine: line => {
        if (line.type === 'stderr') emit(run, { type: 'stderr', text: line.text })
        if (line.type === 'finished') emit(run, { type: 'finished' })
      },
      onExit: info => {
        if (!run.done) void finishRoot(run, info.kind === 'exit' ? `exit ${String(info.code)}` : `error ${info.error ?? ''}`)
      },
    })
    run.interp = interp
    interp.start()
    let timer = null
    try {
      await Promise.race([
        interp.ready,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('vcflow 未在 10 秒内就绪')), 10000)
        }),
      ])
    } catch (error) {
      if (timer !== null) clearTimeout(timer)
      await finishRoot(run, 'start failed')
      interp.kill()
      return { ok: false, error: errorText(error) }
    }
    if (timer !== null) clearTimeout(timer)
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        void pollAll()
      }, pollIntervalMs)
    }
    void pollAll()
    return { ok: true, snapshot: snapshot() }
  }

  function pollAll() {
    for (const run of [...runs.values()]) void pollRun(run)
    if (runs.size === 0) stopPoll()
  }

  async function pollRun(run) {
    if (run.done || run.pollInFlight || run.interp === null) return
    run.pollInFlight = true
    try {
      if (run.parentRunId !== null) {
        // A child run whose parent disappeared (e.g. the parent interpreter
        // crashed and its run was finalized) must be cleaned up even while it
        // is still running; otherwise it keeps polling and consuming tokens.
        const parent = runs.get(run.parentRunId) ?? null
        const record = parent?.children.get(run.parentNodeKey)
        if (parent === null || parent.done || record === undefined || record.cancelled) {
          await cancelDescendants(run)
          finalizeRun(run, 'cancelled')
          return
        }
      }
      const result = await run.interp.status()
      if (run.done) return
      if (result.ok && result.body !== null) {
        run.state = result.body
        await persistState(run)
        if (run.done) return
        if (result.body?.run?.finished === true) {
          if (run.parentRunId === null) {
            await finishRoot(run, 'finished')
          } else {
            const parent = runs.get(run.parentRunId) ?? null
            const record = parent?.children.get(run.parentNodeKey)
            if (parent === null || record === undefined || record.cancelled) {
              await cancelDescendants(run)
              finalizeRun(run, 'cancelled')
            } else {
              await completeChild(parent, record, run)
            }
          }
        }
      }
    } catch (error) {
      log(`[vcflow] status poll failed: ${errorText(error)}`)
    } finally {
      run.pollInFlight = false
    }
  }

  /** The host process can write under ~/.dsh even when the interpreter binary cannot. */
  async function persistState(run) {
    if (run.state === null) return
    try {
      const file = path.join(runsDir(home), `${run.runId}.json`)
      const payload = {
        runId: run.runId,
        parentRunId: run.parentRunId ?? null,
        parentNodeId: run.parentNodeId ?? null,
        name: run.name,
        cwd: run.cwd,
        savedAt: new Date().toISOString(),
        state: run.state,
      }
      await nodeFsPromises.writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
    } catch (error) {
      log(`[vcflow] state persist failed: ${errorText(error)}`)
    }
  }

  async function control(cmd) {
    const run = activeRoot()
    if (run === null || run.done || run.interp === null) return { ok: false, error: '当前没有运行中的流程' }
    if (cmd?.op === 'kill' && (cmd.node === undefined || cmd.node === null || cmd.node === '')) {
      await finishRoot(run, 'killed')
      return { ok: true }
    }
    const result = await run.interp.control(cmd)
    void pollRun(run)
    return result
  }

  /** Deliver a message to a running node subagent through the host's native sendMessage. */
  async function sendToNode(nodeId, text, runId) {
    const run = activeRoot()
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
    const run = activeRoot() ?? lastRun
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
    for (const run of [...runs.values()]) {
      for (const record of [...run.children.values()]) {
        if (!record.cancelled) await cancelChildTree(run, record)
      }
    }
    for (const run of [...runs.values()]) {
      if (run.parentRunId === null && run.interp !== null && !run.interp.exited) {
        try {
          await run.interp.shutdown()
        } catch {
          // ignore
        }
        run.interp.kill()
      }
    }
    for (const run of [...runs.values()]) finalizeRun(run, 'disposed')
    runs.clear()
    rootRunId = null
    await agentRunner.dispose()
    if (bridgeServer !== null) {
      await new Promise(resolve => bridgeServer.close(resolve))
      bridgeServer = null
    }
  }

  return { start, control, sendToNode, snapshot, dispose, ensureBridge }
}
