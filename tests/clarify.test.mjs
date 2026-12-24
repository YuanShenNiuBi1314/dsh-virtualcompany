// Clarification store tests: ask → answer/approve → notify owner, persisted on disk.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createClarifyStore, clarifyFile } from '../lib/clarify.js'

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), 'vc2-clarify-'))
}

function fakeOwner() {
  const sent = []
  return {
    sent,
    status: async () => ({ configured: true }),
    send: async (text) => { sent.push(text); return { beforeSeq: 10 } },
    waitFor: async () => ({ messages: [{ role: 'assistant', text: '这个选项意味着更省钱，但要做更多手工工作。' }] }),
  }
}

test('ask creates an open round persisted to clarify.json', async () => {
  const home = tempHome()
  try {
    const store = createClarifyStore({ home })
    const round = await store.ask({
      title: '出海方式',
      context: '预算有限',
      questions: [{ id: 'q1', text: '首发市场？', options: [{ label: '北美', recommended: true }, { label: '东南亚' }] }],
    })
    assert.equal(round.status, 'open')
    assert.equal(round.questions[0].options.length, 2)
    assert.equal(round.questions[0].options[0].recommended, true)
    const listed = await store.list()
    assert.equal(listed.open, 1)
    const reread = createClarifyStore({ home })
    const again = await reread.readRound(round.id)
    assert.equal(again.title, '出海方式')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('partial answers keep the round open; the last answer closes it and notifies the owner', async () => {
  const home = tempHome()
  try {
    const owner = fakeOwner()
    const store = createClarifyStore({ home, owner })
    const round = await store.ask({
      title: '定价',
      questions: [
        { id: 'q1', text: '价格带？', options: [{ label: '99 美元', recommended: true }, { label: '149 美元' }] },
        { id: 'q2', text: '品牌名？', options: [{ label: 'A' }] },
      ],
    })
    const first = await store.answer({ roundId: round.id, qid: 'q1', optionId: 'o2' })
    assert.equal(first.ok, true)
    assert.equal(first.round.status, 'open')
    assert.equal(owner.sent.length, 0)
    const bad = await store.answer({ roundId: round.id, qid: 'q1', optionId: 'nope' })
    assert.equal(bad.ok, false)
    const second = await store.answer({ roundId: round.id, qid: 'q2', optionId: null, custom: '自己起的名字' })
    assert.equal(second.ok, true)
    assert.equal(second.round.status, 'answered')
    assert.equal(owner.sent.length, 1)
    assert.match(owner.sent[0], /定价/)
    assert.match(owner.sent[0], /自己起的名字/)
    const repeat = await store.answer({ roundId: round.id, qid: 'q2', optionId: 'o1' })
    assert.equal(repeat.ok, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('approveAll picks the recommended option for every question', async () => {
  const home = tempHome()
  try {
    const owner = fakeOwner()
    const store = createClarifyStore({ home, owner })
    const round = await store.ask({
      title: '预算',
      questions: [
        { id: 'q1', text: '周预算？', options: [{ label: '5 元' }, { label: '10 元', recommended: true }] },
        { id: 'q2', text: '透明度？', options: [{ label: '只看汇总' }, { label: '逐条显示', recommended: true }] },
      ],
    })
    const res = await store.approveAll({ roundId: round.id })
    assert.equal(res.ok, true)
    assert.equal(res.round.answers.q1.optionId, 'o2')
    assert.equal(res.round.answers.q2.optionId, 'o2')
    assert.equal(res.round.status, 'answered')
    assert.equal(owner.sent.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('explain asks the owner once, caches the answer, and falls back to option detail', async () => {
  const home = tempHome()
  try {
    const owner = fakeOwner()
    const store = createClarifyStore({ home, owner })
    const round = await store.ask({
      title: '部署',
      questions: [{ id: 'q1', text: '放哪？', options: [{ label: '本地', detail: '只能用本机算力' }] }],
    })
    const first = await store.explain({ roundId: round.id, qid: 'q1', optionId: 'o1' })
    assert.equal(first.ok, true)
    assert.match(first.text, /手工工作/)
    assert.equal(owner.sent.length, 1)
    const second = await store.explain({ roundId: round.id, qid: 'q1', optionId: 'o1' })
    assert.equal(second.cached, true)
    assert.equal(owner.sent.length, 1)

    const offline = createClarifyStore({ home })
    const round2 = await offline.ask({
      title: '离线',
      questions: [{ id: 'q1', text: '？', options: [{ label: '本地', detail: '只能用本机算力' }] }],
    })
    const fallback = await offline.explain({ roundId: round2.id, qid: 'q1', optionId: 'o1' })
    assert.equal(fallback.text, '只能用本机算力')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('close marks a round closed and unknown ids fail cleanly', async () => {
  const home = tempHome()
  try {
    const store = createClarifyStore({ home })
    const round = await store.ask({ title: '关闭测试', questions: [{ text: '?', options: ['是'] }] })
    const closed = await store.close({ roundId: round.id })
    assert.equal(closed.ok, true)
    assert.equal(closed.round.status, 'closed')
    const missing = await store.close({ roundId: 'nope' })
    assert.equal(missing.ok, false)
    assert.equal((await store.list()).open, 0)
    assert.equal(clarifyFile(home), path.join(home, 'virtualcompany-v2', 'clarify.json'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
