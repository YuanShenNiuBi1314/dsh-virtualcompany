/**
 * Agent-facing company view gated by role tokens.
 *
 * Owner (负责人) holds the `NBmanager` token and may read quota + events;
 * resident / temporary staff hold the `worker` token and only see run node
 * states, pending clarifications and unread user messages.
 */

export const DEFAULT_TOKENS = { owner: 'NBmanager', worker: 'worker' }

/** Map a presented token to 'owner' | 'worker' | null. Constant-time-ish equality is overkill for loopback. */
export function resolveRole(token, tokens = DEFAULT_TOKENS) {
  if (typeof token !== 'string' || token.length === 0) return null
  if (token === tokens.owner) return 'owner'
  if (token === tokens.worker) return 'worker'
  return null
}

function summarizeOutput(text, max = 100) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, max)
}

/**
 * Render the plain-text company view for a role.
 * @param {{ role: string, snapshot?: object|null, quota?: object|null, clarify?: { open?: number }|null, messages?: Array<object>|null }} input
 */
export function renderAgentView({ role, snapshot = null, quota = null, clarify = null, messages = null } = {}) {
  const lines = []
  const roleLabel = role === 'owner' ? 'owner（负责人）' : role === 'worker' ? 'worker（常驻/临时员工）' : String(role ?? 'unknown')
  lines.push(`角色：${roleLabel}`)
  if (role === 'owner') {
    lines.push('令牌：NBmanager（可看配额、事件与消息；可执行负责人操作）')
  } else {
    lines.push('令牌：worker（只看节点状态、待决澄清与未读消息）')
  }

  if (snapshot === null || typeof snapshot !== 'object' || snapshot.runId === null || snapshot.runId === undefined) {
    lines.push('流程：当前没有运行过的流程。')
  } else {
    const state = snapshot.state ?? null
    const nodes = Array.isArray(state?.nodes) ? state.nodes : []
    lines.push(`流程：${snapshot.name ?? snapshot.file ?? '未命名'} · run ${snapshot.runId} · ${snapshot.running === true ? '运行中' : '已结束'}`)
    lines.push(`节点（${nodes.length}）：`)
    for (const node of nodes) {
      const extra = node.error ? ` · 错误：${summarizeOutput(node.error)}` : node.output ? ` · ${summarizeOutput(node.output)}` : ''
      lines.push(`- ${node.id} [${String(node.status ?? 'unknown')}]${extra}`)
    }
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const limit = role === 'owner' ? 20 : 8
    if (events.length > 0) {
      lines.push('最近事件：')
      for (const ev of events.slice(-limit)) {
        const at = typeof ev.at === 'number' ? new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false }) : ''
        lines.push(`- ${at} ${String(ev.type ?? 'event')}${ev.nodeId ? ` ${ev.nodeId}` : ''}`)
      }
    }
  }

  const pendingClarify = clarify !== null && clarify !== undefined && typeof clarify.open === 'number' ? clarify.open : 0
  lines.push(`待决澄清：${pendingClarify} 轮`)
  const msgList = Array.isArray(messages) ? messages : []
  const unread = msgList.filter(m => m && m.read !== true && m.to === 'user').length
  lines.push(`未读给用户的消息：${unread}（共 ${msgList.length} 条记录）`)

  if (role === 'owner') {
    if (quota !== null && quota !== undefined && typeof quota === 'object') {
      const budget = Number(quota.weeklyBudgetCny ?? 0)
      const spent = Number(quota.spentCny ?? 0)
      const remaining = quota.remainingCny === null || quota.remainingCny === undefined ? '不限' : `¥${quota.remainingCny}`
      lines.push(`本周配额（${String(quota.weekKey ?? '-')}）：预算 ${budget > 0 ? `¥${budget}` : '不限'} · 已用 ¥${spent} · 剩余 ${remaining}`)
    } else {
      lines.push('本周配额：读取失败')
    }
  }
  return lines.join('\n')
}

/**
 * Handle a scripted "send message" call authenticated by a role token.
 * Workers can only message the user; the owner may also message running nodes.
 * Returns { status, ok, ... } for the HTTP route.
 */
export async function handleAgentSend({ role, body, messages, manager }) {
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (text.length === 0) return { status: 400, ok: false, error: 'text is required' }
  const to = typeof body?.to === 'string' && body.to.trim().length > 0 ? body.to.trim() : 'user'
  const runId = typeof body?.runId === 'string' ? body.runId : undefined
  if (to === 'user') {
    if (!messages) return { status: 500, ok: false, error: 'message store missing' }
    const message = messages.add({ from: role, to: 'user', text, runId })
    return { status: 200, ok: true, message }
  }
  if (role !== 'owner') return { status: 403, ok: false, error: 'only the owner token may message workflow nodes' }
  if (!manager) return { status: 500, ok: false, error: 'run manager missing' }
  const result = await manager.sendToNode(to, text, runId)
  if (result?.ok && messages) messages.add({ from: role, to, text, runId })
  return { status: 200, ...result }
}
