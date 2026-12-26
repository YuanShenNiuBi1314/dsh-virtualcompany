/**
 * DSH-native agent runner for workflow nodes.
 *
 * Every node of a vcflow workflow is executed by a real DSH subagent through the
 * host `subagents` service (same service the built-in Task tool uses).  A single
 * long-lived "parent" agent is created lazily through `agents.create` so the
 * subagents live in one tree and can be steered or interrupted.
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createProviderGate } from './provider-pacing.js'

/** preset aliases → DSH agent preset ids */
const PRESETS = {
  owner: 'ptc',
  owner_continuous: 'ptc',
  resident: 'standard',
  resident_standard: 'standard',
  standard: 'standard',
  temp: 'minimal',
  temporary: 'minimal',
  minimal: 'minimal',
  ptc: 'ptc',
  cordis: 'cordis',
}

export function presetFor(attrs = {}) {
  const raw = String(attrs.preset ?? attrs.mode ?? attrs.role ?? 'standard').toLowerCase()
  return PRESETS[raw] ?? 'standard'
}

/** Map workflow attrs (provider/model/reasoning/maxTokens) to DSH AgentOptions. */
export function agentOptionsFor(attrs = {}) {
  const out = {}
  let provider = typeof attrs.provider === 'string' ? attrs.provider : undefined
  let model = typeof attrs.model === 'string' ? attrs.model : undefined
  if (model !== undefined && provider === undefined && model.includes('/')) {
    const at = model.indexOf('/')
    provider = model.slice(0, at)
    model = model.slice(at + 1)
  }
  if (provider !== undefined) out.provider = provider
  if (model !== undefined) out.model = model
  if (typeof attrs.reasoning === 'string') out.reasoningEffort = attrs.reasoning
  if (typeof attrs.maxTokens === 'number') out.maxTokens = Math.trunc(attrs.maxTokens)
  if (typeof attrs.temperature === 'number') out.temperature = attrs.temperature
  return Object.keys(out).length === 0 ? undefined : out
}

/** Join the text blocks of a SubagentResult (or plain string) into one string. */
export function outputText(result) {
  if (typeof result === 'string') return result
  if (result === null || result === undefined) return ''
  const blocks = Array.isArray(result.output) ? result.output : Array.isArray(result.content) ? result.content : []
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.text === 'string' && block.type === undefined) parts.push(block.text)
  }
  const text = parts.join('\n').trim()
  if (text.length > 0) return text
  if (typeof result.text === 'string') return result.text
  return ''
}

function estimateUsage(provider, model, prompt, output, result) {
  let tokensIn = 0
  let tokensOut = 0
  let estimated = true
  const raw = result !== null && typeof result === 'object' ? result.usage : undefined
  if (raw !== null && typeof raw === 'object') {
    tokensIn = Number(raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens ?? raw.tokensIn ?? 0)
    tokensOut = Number(raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens ?? raw.tokensOut ?? 0)
    if (Number.isFinite(tokensIn) && Number.isFinite(tokensOut) && tokensIn + tokensOut > 0) estimated = false
  }
  if (estimated) {
    tokensIn = Math.ceil(String(prompt ?? '').length / 3)
    tokensOut = Math.ceil(String(output ?? '').length / 3)
  }
  return { provider, model, tokensIn: tokensIn || 0, tokensOut: tokensOut || 0, estimated }
}

function errorText(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Pure shell-spawn spec so remote/Windows/WSL behaviour is unit-testable. */
export function shellSpawnSpec(attrs, cwd, platform = process.platform) {
  const command = String(attrs?.command ?? '')
  const machine = String(attrs?.machine ?? 'host').toLowerCase()
  const distro = typeof attrs?.distro === 'string' && attrs.distro.length > 0 ? attrs.distro : 'Ubuntu'
  const workdir = typeof attrs?.cwd === 'string' && attrs.cwd.length > 0 ? attrs.cwd : cwd
  if (machine === 'wsl') {
    const encoded = Buffer.from(command, 'utf8').toString('base64')
    return { file: 'wsl.exe', args: ['-d', distro, '--', 'bash', '-c', `echo ${encoded} | base64 -d | bash`], cwd: workdir, remote: null }
  }
  if (machine.startsWith('ssh:') || machine.startsWith('ssh://')) {
    const target = machine.replace(/^ssh:\/\//, '').replace(/^ssh:/, '')
    if (target.length === 0) throw new Error('machine "ssh:<host>" requires a host')
    const encoded = Buffer.from(command, 'utf8').toString('base64')
    return {
      file: 'ssh',
      args: ['-o', 'BatchMode=yes', target, `echo ${encoded} | base64 -d | ${typeof attrs?.remoteShell === 'string' && attrs.remoteShell.length > 0 ? attrs.remoteShell : 'bash'}`],
      cwd,
      remote: target,
    }
  }
  if (platform === 'win32') return { file: 'cmd.exe', args: ['/d', '/s', '/c', command], cwd: workdir, remote: null }
  return { file: 'bash', args: ['-lc', command], cwd: workdir, remote: null }
}

export function createAgentRunner(ctx, { log = () => {}, providerPacing = null } = {}) {
  const providerGate = providerPacing !== null && providerPacing !== undefined ? createProviderGate(providerPacing) : null
  let parent = null
  let parentDispose = null
  /** key `runId#nodeId#attempt` → { activation, childId, runId, cancelled, settled } */
  const live = new Map()

  const service = () => (typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined)
  /** Live map key: scoping by runId keeps concurrent runs with equal node ids apart. */
  const keyOf = (runId, nodeId, attempt) =>
    runId === undefined || runId === null || runId === '' ? `${nodeId}#${attempt}` : `${runId}#${nodeId}#${attempt}`

  /** The user's current default model selection, recorded for subagents that stack no route. */
  function defaultSelection() {
    try {
      const svc = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : undefined
      const sel = typeof svc?.currentSelection === 'function' ? svc.currentSelection() : undefined
      if (sel !== undefined && sel !== null && typeof sel.provider === 'string' && typeof sel.model === 'string') {
        return { provider: sel.provider, model: sel.model }
      }
    } catch (error) {
      log(`[vcflow] agentDefaultModel unavailable: ${errorText(error)}`)
    }
    return undefined
  }

  async function ensureParent(cwd) {
    if (parent !== null) return parent
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    if (agents === undefined || typeof agents.create !== 'function') {
      throw new Error('宿主没有 agents.create，无法创建子智能体父会话')
    }
    const sessionId = `vcflow-parent-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const handle = await agents.create({
      sessionId,
      ...(typeof cwd === 'string' && cwd.length > 0 ? { meta: { cwd } } : {}),
      agentOptions: {},
    })
    if (handle === undefined || handle === null || handle.agent === undefined) {
      throw new Error('agents.create 未返回可用 agent')
    }
    parent = handle.agent
    parentDispose = typeof handle.dispose === 'function' ? handle.dispose : null
    log(`[vcflow] parent agent ready: ${parent.id}`)
    return parent
  }

  function cleanName(nodeId, attempt) {
    const base = String(nodeId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'node'
    return `vc-${base}-${attempt}-${randomBytes(2).toString('hex')}`
  }

  /**
   * Start one workflow node as a DSH subagent.
   * Resolves after the activation started; completion is delivered through `onResult`.
   */
  async function startNode({ runId, nodeId, attempt, prompt, attrs = {}, cwd, onResult }) {
    if (String(attrs?.kind ?? 'agent') === 'workflow') {
      onResult?.({
        nodeId,
        attempt,
        ok: false,
        output: '',
        error: `workflow node '${nodeId}#${attempt}' cannot be executed by agentRunner (kind "workflow")`,
      })
      return { childId: null }
    }
    const key = keyOf(runId, nodeId, attempt)
    if (String(attrs?.kind ?? 'agent') === 'shell') {
      try {
        return startShell({ key, runId, nodeId, attempt, attrs, cwd, onResult })
      } catch (error) {
        if (live.get(key) !== undefined) live.delete(key)
        onResult?.({ nodeId, attempt, ok: false, output: '', error: errorText(error) })
        return { childId: null }
      }
    }
    // Register a placeholder entry before the first await so cancelRun() can
    // tombstone an activation that is still being created or is waiting on a
    // provider gate.  Without this, cancelRun() finds nothing in `live` and the
    // subagent starts after the run was already cancelled.
    const entry = { activation: null, childId: null, owner: null, runId, cancelled: false, settled: false }
    live.set(key, entry)
    try {
      const svc = service()
      if (svc === undefined || typeof svc.startActivation !== 'function') {
        throw new Error('宿主没有 subagents.startActivation')
      }
      const owner = await ensureParent(cwd)
      entry.owner = owner
      if (entry.cancelled) return { childId: null }
      const defaults = defaultSelection()
      const explicit = agentOptionsFor(attrs)
      const agentOptions =
        explicit === undefined
          ? defaults
          : {
              ...(explicit.provider === undefined && defaults !== undefined ? { provider: defaults.provider } : {}),
              ...(explicit.model === undefined && defaults !== undefined ? { model: defaults.model } : {}),
              ...explicit,
            }
      if (agentOptions !== undefined && (typeof agentOptions.provider !== 'string' || typeof agentOptions.model !== 'string')) {
        log(`[vcflow] node ${nodeId}#${attempt} has no model route; the host may refuse to run it`)
      }
      if (providerGate !== null) {
        const pacingProvider = typeof agentOptions?.provider === 'string' ? agentOptions.provider : ''
        if (pacingProvider.length > 0) {
          const waited = await providerGate.wait(pacingProvider)
          if (entry.cancelled) return { childId: null }
          if (waited > 0) log(`[vcflow] provider ${pacingProvider} pacing: waited ${waited}ms before node ${nodeId}#${attempt}`)
        }
      }
      const base = {
        provider: 'spawn',
        label: `${runId}:${nodeId}#${attempt}`,
        name: cleanName(nodeId, attempt),
        prompt: [{ type: 'text', text: String(prompt ?? '') }],
        parent: owner,
        signal: new AbortController().signal,
        delivery: 'caller',
        agentPreset: presetFor(attrs),
        ...(typeof attrs.cwd === 'string' && attrs.cwd.length > 0 ? { cwd: attrs.cwd } : typeof cwd === 'string' ? { cwd } : {}),
        ...(agentOptions === undefined ? {} : { agentOptions }),
      }
      let activation
      try {
        activation = await svc.startActivation(base)
      } catch (error) {
        if (entry.cancelled) return { childId: null }
        // A host that does not know the requested preset should still run the node.
        if (base.agentPreset !== 'standard') {
          log(`[vcflow] preset ${base.agentPreset} rejected (${errorText(error)}); retrying as standard`)
          const { agentPreset: _drop, ...withoutPreset } = base
          activation = await svc.startActivation(withoutPreset)
        } else {
          throw error
        }
      }
      const usageProvider = typeof agentOptions?.provider === 'string' ? agentOptions.provider : ''
      const usageModel = typeof agentOptions?.model === 'string' ? agentOptions.model : ''
      const childId = activation.childId ?? activation.sessionId ?? activation.id
      entry.activation = activation
      entry.childId = childId ?? null
      if (entry.cancelled || live.get(key) !== entry) {
        // cancelRun() tombstoned this entry while startActivation was pending.
        // The entry was already marked cancelled, so cancelEntry() could not
        // interrupt/dispose the activation it did not have yet; do it now.
        entry.cancelled = true
        if (live.get(key) === entry) live.delete(key)
        log(`[vcflow] node ${nodeId}#${attempt} cancelled before activation settled; cleaning up`)
        // We will not attach the result callback below; observe the promise so
        // its later rejection cannot surface as an unhandled rejection.
        void Promise.resolve(activation.result).catch(() => {})
        await stopActivation(key, entry)
        return { childId: null }
      }
      log(`[vcflow] node ${nodeId}#${attempt} → subagent ${childId ?? 'unknown'}`)

      Promise.resolve(activation.result).then(
        result => {
          if (entry.cancelled) return
          entry.settled = true
          live.delete(key)
          const stopReason = result !== null && typeof result === 'object' && typeof result.stopReason === 'string' ? result.stopReason : undefined
          const failed = result !== null && typeof result === 'object' && (result.ok === false || (stopReason !== undefined && stopReason !== 'completed'))
          const output = outputText(result)
          if (failed) {
            let raw = ''
            try { raw = JSON.stringify(result) } catch { raw = String(result) }
            log(`[vcflow] node ${nodeId}#${attempt} ${stopReason ?? 'failed'}: ${raw.slice(0, 2000)}`)
          }
          onResult?.({
            nodeId,
            attempt,
            ok: !failed,
            output,
            error: failed ? String(result.diagnostic ?? result.error ?? result.errorText ?? (stopReason ? `subagent ${stopReason}` : 'subagent failed')) : '',
            usage: estimateUsage(usageProvider, usageModel, prompt, output, result),
          })
        },
        error => {
          if (entry.cancelled) return
          entry.settled = true
          live.delete(key)
          onResult?.({
            nodeId,
            attempt,
            ok: false,
            output: '',
            error: errorText(error),
            usage: estimateUsage(usageProvider, usageModel, prompt, '', undefined),
          })
        },
      )
      return { childId: childId ?? null }
    } catch (error) {
      if (entry.cancelled) return { childId: null }
      if (live.get(key) === entry) live.delete(key)
      onResult?.({
        nodeId,
        attempt,
        ok: false,
        output: '',
        error: errorText(error),
        usage: estimateUsage('', '', prompt, '', undefined),
      })
      return { childId: null }
    }
  }

  /**
   * Run a `kind shell` node: a plain command executed on the host or inside WSL
   * (machine "wsl" -> `wsl.exe -d <distro> -- bash -lc <command>`).
   */
  function startShell({ key, runId, nodeId, attempt, attrs, cwd, onResult }) {
    const command = String(attrs.command ?? '')
    const machine = String(attrs.machine ?? 'host').toLowerCase()
    let file, args, workdir
    try {
      const spec = shellSpawnSpec(attrs, cwd)
      file = spec.file
      args = spec.args
      workdir = spec.cwd
    } catch (error) {
      live.delete(key)
      onResult?.({ nodeId, attempt, ok: false, output: '', error: errorText(error) })
      return { childId: null }
    }
    let child
    try {
      child = spawn(file, args, {
        ...(typeof workdir === 'string' && workdir.length > 0 ? { cwd: workdir } : {}),
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      live.delete(key)
      onResult?.({ nodeId, attempt, ok: false, output: '', error: errorText(error) })
      return { childId: null }
    }
    const entry = {
      shell: child,
      childId: null,
      runId,
      cancelled: false,
      settled: false,
      activation: {
        dispose: async () => {
          try { child.kill() } catch { /* ignore */ }
        },
      },
    }
    live.set(key, entry)
    let stdout = ''
    let stderr = ''
    const cap = (acc, chunk) => (acc + String(chunk)).slice(-200000)
    child.stdout?.on('data', chunk => { stdout = cap(stdout, chunk) })
    child.stderr?.on('data', chunk => { stderr = cap(stderr, chunk) })
    const settle = (ok, error) => {
      if (entry.settled || entry.cancelled) return
      entry.settled = true
      live.delete(key)
      onResult?.({
        nodeId,
        attempt,
        ok,
        output: stdout.trim(),
        error: ok ? '' : (error || stderr.trim() || 'shell command failed'),
      })
    }
    child.on('error', error => settle(false, errorText(error)))
    child.on('close', (code, signal) => {
      settle(code === 0, code === 0 ? '' : (stderr.trim() || `exit ${code ?? 'signal'}${signal ? ' ' + signal : ''}`))
    })
    log(`[vcflow] node ${nodeId}#${attempt} shell (${machine}): ${command.slice(0, 120)}`)
    if (machine.startsWith('ssh:')) log(`[vcflow] node ${nodeId}#${attempt} runs over ssh: ${machine.slice(4)}`)
    return { childId: null }
  }

  /** Interrupt and dispose an agent activation, tolerating a not-yet-created one. */
  async function stopActivation(key, entry) {
    try {
      const svc = service()
      const owner = entry.owner ?? parent
      if (entry.childId !== undefined && entry.childId !== null && owner !== null && typeof svc.interrupt === 'function') {
        svc.interrupt(entry.childId, { kind: 'ancestor', agent: owner })
      }
    } catch (error) {
      log(`[vcflow] interrupt ${entry.childId} failed: ${errorText(error)}`)
    }
    try {
      if (entry.activation !== null && entry.activation !== undefined && typeof entry.activation.dispose === 'function') {
        await entry.activation.dispose()
      }
    } catch (error) {
      log(`[vcflow] dispose ${entry.childId} failed: ${errorText(error)}`)
    }
  }

  async function cancelEntry(key, entry) {
    if (entry === undefined || entry.cancelled) return false
    entry.cancelled = true
    if (live.get(key) === entry) live.delete(key)
    if (entry.shell !== undefined) {
      try { entry.shell.kill() } catch (error) { log(`[vcflow] kill shell ${key} failed: ${errorText(error)}`) }
      return true
    }
    await stopActivation(key, entry)
    return true
  }

  async function cancelNode(nodeId, attempt, runId) {
    const key = keyOf(runId, nodeId, attempt)
    return cancelEntry(key, live.get(key))
  }

  async function cancelRun(runId) {
    let count = 0
    // cancelEntry may await dispose(), during which another node of the same
    // run could have registered its placeholder; keep draining until none remain.
    for (;;) {
      let pending = false
      for (const [key, entry] of [...live.entries()]) {
        if (entry.runId !== runId || entry.cancelled) continue
        pending = true
        if (await cancelEntry(key, entry)) count += 1
      }
      if (!pending) return count
    }
  }

  async function injectNode(nodeId, attempt, text, runId) {
    const key = keyOf(runId, nodeId, attempt)
    const entry = live.get(key)
    if (entry === undefined || entry.cancelled || entry.childId === undefined || parent === null) return false
    const svc = service()
    if (typeof svc.sendMessage !== 'function') return false
    try {
      await svc.sendMessage(parent, entry.childId, [{ type: 'text', text: String(text ?? '') }], {
        signal: new AbortController().signal,
      })
      return true
    } catch (error) {
      log(`[vcflow] inject ${entry.childId} failed: ${errorText(error)}`)
      return false
    }
  }

  async function dispose() {
    for (const [key, entry] of [...live.entries()]) {
      await cancelEntry(key, entry)
    }
    if (parentDispose !== null) {
      try {
        await parentDispose()
      } catch {
        // ignore
      }
      parentDispose = null
      parent = null
    }
  }

  return {
    startNode,
    cancelNode,
    cancelRun,
    injectNode,
    dispose,
    get parentId() {
      return parent === null ? null : parent.id
    },
    get liveCount() {
      return live.size
    },
  }
}
