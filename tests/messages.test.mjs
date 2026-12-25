// Agent → user direct message store.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createMessageStore } from '../lib/messages.js'

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), 'vc2-msg-'))
}

test('add/list round-trip keeps order and metadata', () => {
  const home = tempHome()
  try {
    const store = createMessageStore({ home })
    const a = store.add({ from: 'agent:researcher', to: 'user', text: '竞品 A 价格更新了', runId: 'R1' })
    const b = store.add({ from: 'user', to: 'writer', text: '请补数据' })
    assert.equal(a.to, 'user')
    assert.equal(a.runId, 'R1')
    assert.equal(a.read, false)
    assert.equal(b.from, 'user')
    const list = store.list()
    assert.equal(list.length, 2)
    assert.equal(list[0].text, '竞品 A 价格更新了')
    assert.equal(list[1].id, b.id)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('markRead flips unread messages once and persists', () => {
  const home = tempHome()
  try {
    const store = createMessageStore({ home })
    store.add({ text: 'one' })
    store.add({ text: 'two' })
    assert.equal(store.markRead(), 2)
    assert.equal(store.markRead(), 0)
    const again = createMessageStore({ home })
    assert.ok(again.list().every((m) => m.read === true))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('list(limit) clamps and returns latest tail', () => {
  const home = tempHome()
  try {
    const store = createMessageStore({ home })
    for (let i = 0; i < 5; i += 1) store.add({ text: `m${i}` })
    const tail = store.list(2)
    assert.equal(tail.length, 2)
    assert.equal(tail[0].text, 'm3')
    assert.equal(tail[1].text, 'm4')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
