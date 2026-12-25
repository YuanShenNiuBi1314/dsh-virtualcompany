// Host-side message tool: user DMs plus node targeting through manager.sendToNode.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { registerTools } from '../lib/tools.js'
import { createMessageStore } from '../lib/messages.js'

function registerFakeTools(messages, manager) {
  const tools = new Map()
  const ctx = {
    tools: { register: (def) => { tools.set(def.name, def) } },
  }
  registerTools(ctx, { home: '/nonexistent', manager, owner: null, clarify: null, quota: null, providerIntel: null, messages })
  return tools
}

test('virtualcompany_v2_message: send to user, list, read', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vc2-msg-tool-'))
  try {
    const messages = createMessageStore({ home })
    const tools = registerFakeTools(messages, { sendToNode: async () => ({ ok: false, error: 'no run' }) })
    const tool = tools.get('virtualcompany_v2_message')
    assert.ok(tool)
    const sent = await tool.execute({ action: 'send', to: 'user', from: 'agent:tester', text: 'hello user' })
    assert.match(sent.text, /已发送给用户/)
    assert.equal(messages.list().length, 1)
    assert.equal(messages.list()[0].from, 'agent:tester')

    const listed = await tool.execute({ action: 'list' })
    assert.match(listed.text, /hello user/)

    const read = await tool.execute({ action: 'read' })
    assert.match(read.text, /1 条/)
    assert.equal(messages.list()[0].read, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('virtualcompany_v2_message: send to a node goes through native manager path', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vc2-msg-tool2-'))
  try {
    const messages = createMessageStore({ home })
    const calls = []
    const manager = {
      sendToNode: async (nodeId, text, runId) => {
        calls.push({ nodeId, text, runId })
        if (nodeId === 'missing') return { ok: false, error: '节点 missing 不在运行中（idle）' }
        return { ok: true, node: nodeId, attempt: 2 }
      },
    }
    const tools = registerFakeTools(messages, manager)
    const tool = tools.get('virtualcompany_v2_message')
    const ok = await tool.execute({ action: 'send', to: 'builder', text: 'switch to plan B', from: 'agent:owner' })
    assert.match(ok.text, /已发送给节点 builder/)
    assert.deepEqual(calls, [{ nodeId: 'builder', text: 'switch to plan B', runId: undefined }])
    assert.equal(messages.list()[0].to, 'builder')

    const fail = await tool.execute({ action: 'send', to: 'missing', text: 'x' })
    assert.match(fail.text, /失败/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('virtualcompany_v2_message: empty text rejected', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vc2-msg-tool3-'))
  try {
    const messages = createMessageStore({ home })
    const tools = registerFakeTools(messages, {})
    const tool = tools.get('virtualcompany_v2_message')
    const out = await tool.execute({ action: 'send', to: 'user', text: '   ' })
    assert.match(out.text, /内容为空/)
    assert.equal(messages.list().length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
