/**
 * Owner (项目负责人) management.
 *
 * The owner is a real DSH session created with the `ptc` agent preset (falling back to `standard`),
 * so it can use host tools on its own and keep a long-running conversation.
 * The panel talks to it through `sessionController`; every message is a real
 * session prompt, so it also shows up in the user's normal session list.
 */
import nodeFs from 'node:fs/promises'
import nodePath from 'node:path'
import { randomUUID } from 'node:crypto'

const OWNER_PRESET = 'ptc'
const OWNER_TITLE = '虚拟公司 · 负责人'

const ONBOARDING = `【系统设定 · 虚拟公司负责人】

你是这家虚拟公司的项目负责人，直接对用户负责。这个会话是你的常驻工作会话，用户和面板会在这里给你派活。

你可以调用以下宿主工具：
- virtualcompany_v2_workflow：查看/编写/校验工作流文件（.vcwf，Rust vcflow 语法）。
- virtualcompany_v2_run：启动一个工作流；每个节点由 DSH 子智能体执行。
- virtualcompany_v2_status：查看当前运行状态、节点产出与事件。
- virtualcompany_v2_control：暂停/恢复/跳过/重试/杀死节点，向运行中的节点注入消息，修改节点属性或输入。
- virtualcompany_v2_models：查看可用模型与供应商；注册 Ollama / llama.cpp 等 OpenAI 兼容本地服务；为子智能体开启跨模型调度。

工作方式：
1. 用户把产品特点或任务交给你之后，你自己拆解、排班、派工、验收，直到交付；不要中途回来问用户「下一步做什么」。子智能体报错、卡住、互相冲突，由你自己裁决和重试。
2. 需要干活时，优先写/改一个 vcwf 工作流并用 virtualcompany_v2_run 启动，让子智能体去执行，而不是自己一步步手工做。
3. 汇报简短、直接、像人说话。不要说「作为 AI」「好的，我将」之类的话。
4. 每次被唤醒后先 virtualcompany_v2_status 看看现在在跑什么，再决定下一步。
5. 不要把配额、余额这些内部协调细节转述给子智能体；需要停下某个节点时直接用 virtualcompany_v2_control。

这是你的第一条设定消息，请用一句话确认你已就位。`

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.text === 'string' && block.type === undefined) parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** Map session wire events (records) to simple {role, text, seq, time} items. */
export function extractMessages(records) {
  const out = []
  for (const record of records ?? []) {
    const event = record && record.event ? record.event : record
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    const data = event.data ?? {}
    if (type === 'user/message') {
      const text = messageText(data.content)
      if (text.length > 0) out.push({ role: 'user', text, seq: event.seq, time: event.time })
    } else if (type === 'assistant/message') {
      const msg = data.message ?? {}
      const text = messageText(msg.content)
      if (text.length > 0) out.push({ role: 'assistant', text, seq: event.seq, time: event.time })
    } else if (type === 'session/title') {
      continue
    }
  }
  return out
}

export function createOwnerManager(ctx, { home, defaultCwd, log = () => {} }) {
  const stateFile = nodePath.join(home, 'virtualcompany-v2', 'owner.json')
  let cachedState = undefined

  const service = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    } catch {
      return undefined
    }
  }

  async function loadState() {
    if (cachedState !== undefined) return cachedState
    try {
      cachedState = JSON.parse(await nodeFs.readFile(stateFile, 'utf8'))
    } catch {
      cachedState = null
    }
    return cachedState
  }

  async function saveState(state) {
    cachedState = state
    await nodeFs.mkdir(nodePath.dirname(stateFile), { recursive: true })
    await nodeFs.writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8')
  }

  async function sessionAlive(sc, sessionId) {
    try {
      await sc.state({ sessionId }, new AbortController().signal)
      return true
    } catch {
      return false
    }
  }

  async function sendOnboarding(sc, state) {
    try {
      await sc.prompt({
        requestId: 'vc-owner-init-' + randomUUID(),
        sessionId: state.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: ONBOARDING }],
      }, new AbortController().signal)
      await saveState({ ...state, onboarded: true })
    } catch (error) {
      log('owner onboarding prompt failed', error instanceof Error ? error.message : String(error))
    }
  }

  async function ensure(options = {}) {
    const sc = service()
    if (sc === undefined || sc === null) throw new Error('宿主没有 sessionController 服务')
    const state = await loadState()
    if (state !== null && typeof state.sessionId === 'string' && state.sessionId.length > 0) {
      if (await sessionAlive(sc, state.sessionId)) {
        if (state.onboarded !== true) await sendOnboarding(sc, state)
        return { ...state, created: false }
      }
    }
    const cwd = typeof options.cwd === 'string' && options.cwd.length > 0
      ? options.cwd
      : typeof state?.cwd === 'string' && state.cwd.length > 0
        ? state.cwd
        : defaultCwd
    let created
    try {
      created = await sc.create({ cwd, agentPreset: OWNER_PRESET })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (OWNER_PRESET !== 'standard' && /preset/i.test(message)) {
        created = await sc.create({ cwd, agentPreset: 'standard' })
      } else {
        throw error
      }
    }
    const sessionId = created.sessionId
    try {
      await sc.rename({ sessionId, title: OWNER_TITLE })
    } catch {
      // renaming is cosmetic
    }
    const next = { sessionId, cwd, preset: created.agentPreset ?? OWNER_PRESET, createdAt: Date.now(), onboarded: false }
    await saveState(next)
    log('owner session created', sessionId, 'preset', next.preset)
    await sendOnboarding(sc, next)
    return { ...next, created: true }
  }

  async function send(text) {
    const sc = service()
    if (sc === undefined || sc === null) throw new Error('宿主没有 sessionController 服务')
    const owner = await ensure()
    const before = await sc.state({ sessionId: owner.sessionId }, new AbortController().signal).catch(() => null)
    await sc.prompt({
      requestId: 'vc-owner-' + randomUUID(),
      sessionId: owner.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: String(text ?? '') }],
    }, new AbortController().signal)
    return { sessionId: owner.sessionId, beforeSeq: before && typeof before.cursor === 'number' ? before.cursor : undefined }
  }

  async function readHistory(maxMessages = 60) {
    const sc = service()
    if (sc === undefined || sc === null) throw new Error('宿主没有 sessionController 服务')
    const state = await loadState()
    if (state === null || typeof state.sessionId !== 'string') return { configured: false, messages: [] }
    if (!(await sessionAlive(sc, state.sessionId))) return { configured: false, sessionId: state.sessionId, messages: [] }
    const page = await sc.events({
      address: { kind: 'session', sessionId: state.sessionId },
      maxMessages,
    }, new AbortController().signal)
    return {
      configured: true,
      sessionId: state.sessionId,
      messages: extractMessages(page.records),
      hasMore: Boolean(page.hasMore),
      cursor: page.cursor,
    }
  }

  async function waitFor(options = {}) {
    const sc = service()
    if (sc === undefined || sc === null) throw new Error('宿主没有 sessionController 服务')
    const state = await loadState()
    if (state === null || typeof state.sessionId !== 'string') throw new Error('负责人会话还不存在')
    const result = await sc.wait({
      sessionId: state.sessionId,
      afterSeq: typeof options.afterSeq === 'number' ? options.afterSeq : undefined,
      timeoutMs: typeof options.timeoutMs === 'number' ? options.timeoutMs : 120000,
      maxMessages: typeof options.maxMessages === 'number' ? options.maxMessages : 40,
    }, new AbortController().signal)
    return {
      reason: result.reason,
      running: Boolean(result.state?.running),
      active: Boolean(result.state?.active),
      pendingInput: result.state?.pendingInput ?? [],
      messages: extractMessages(result.output?.records),
      seq: result.state?.cursor,
    }
  }

  async function status() {
    const sc = service()
    const state = await loadState()
    if (state === null || typeof state.sessionId !== 'string') {
      return { configured: false, sessionId: null, running: false, messages: [] }
    }
    if (sc === undefined || sc === null) {
      return { configured: true, sessionId: state.sessionId, running: false, messages: [], error: '宿主没有 sessionController 服务' }
    }
    if (!(await sessionAlive(sc, state.sessionId))) {
      return { configured: false, stale: state.sessionId, sessionId: state.sessionId, running: false, messages: [] }
    }
    let running = false
    let pendingInput = []
    try {
      const live = await sc.state({ sessionId: state.sessionId }, new AbortController().signal)
      running = Boolean(live?.running)
      pendingInput = live?.pendingInput ?? []
    } catch {
      // passive state read can fail while the session is cold
    }
    const history = await readHistory(60)
    return {
      configured: true,
      sessionId: state.sessionId,
      cwd: state.cwd,
      preset: state.preset,
      running,
      pendingInput,
      messages: history.messages,
    }
  }

  async function reset() {
    const sc = service()
    const state = await loadState()
    if (state?.sessionId && sc) {
      try {
        await sc.cancel({ sessionId: state.sessionId })
      } catch {
        // best effort
      }
    }
    cachedState = null
    try {
      await nodeFs.rm(stateFile)
    } catch {
      // nothing to remove
    }
    return { ok: true }
  }

  return { ensure, send, readHistory, waitFor, status, reset, stateFile }
}
