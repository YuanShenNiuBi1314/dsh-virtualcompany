/**
 * Opt-in activation.
 *
 * The plugin is installed and mounted by default, but its tools stay inert
 * until the user's latest message in this session starts with
 * `/virtualcompany` (or the shorter `/vc`). That keeps ten model-facing tools
 * out of unrelated conversations while still letting one message carry the
 * whole workflow: ``/virtualcompany 用这份文档立项``.
 *
 * The check reads the live session derivation because a tool call has to know
 * which turn it belongs to; there is no per-turn activation store in the Host.
 */

export const ACTIVATION_PREFIX = '/virtualcompany'
export const SHORT_PREFIX = '/vc'

/** The text of the latest user message in an agent's session, or null when unknowable. */
export function lastUserText(agent) {
  const session = agent?.session
  if (session === undefined || session === null || typeof session.deriveMessages !== 'function') return null
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return null
  }
  if (!Array.isArray(messages)) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map(block => block?.type === 'text' ? block.text : '').join('')
  }
  return null
}

/** True when the latest user message opted this session into the plugin. */
export function isActivated(agent) {
  const text = lastUserText(agent)
  if (text === null) return false
  const trimmed = text.replace(/^\uFEFF/u, '').trimStart().toLowerCase()
  return trimmed.startsWith(ACTIVATION_PREFIX) || trimmed.startsWith(`${SHORT_PREFIX} `)
}

/** Guard denial shown when a model calls a tool outside an activated turn. */
export function activationDenial() {
  return {
    reason: `virtualcompany 工具本轮未启用。请让用户在输入框开头输入 ${ACTIVATION_PREFIX} 再发送消息（例如「${ACTIVATION_PREFIX} 用这份文档立项」或「${ACTIVATION_PREFIX} 继续推进项目」），本轮才会启用这套工具。`,
    info: { name: 'VirtualCompanyInactive', code: 'VIRTUALCOMPANY_NOT_ACTIVATED' },
  }
}
