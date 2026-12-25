/**
 * Clarification rounds: the owner (or any agent calling the tool) posts a
 * question with concrete options; the user answers in the panel. Everything is
 * persisted so a page refresh or DSH restart keeps the open questions.
 *
 * Stored at <home>/virtualcompany-v2/clarify.json:
 *   { rounds: [{ id, title, context, createdAt, status, questions, answers,
 *                explanations, answeredAt }] }
 */
import nodeCrypto from 'node:crypto'
import nodeFs from 'node:fs'
import nodeFsPromises from 'node:fs/promises'
import nodePath from 'node:path'

const MAX_ROUNDS = 40

export function clarifyFile(home) {
  return nodePath.join(home, 'virtualcompany-v2', 'clarify.json')
}

function normalizeQuestions(questions) {
  const list = Array.isArray(questions) ? questions : []
  const out = []
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i] ?? {}
    const options = []
    const rawOptions = Array.isArray(raw.options) ? raw.options : []
    for (let j = 0; j < rawOptions.length; j += 1) {
      const o = rawOptions[j] ?? {}
      if (typeof o === 'string') {
        options.push({ id: `o${j + 1}`, label: o, detail: '', recommended: j === 0 })
      } else {
        options.push({
          id: typeof o.id === 'string' && o.id.length > 0 ? o.id : `o${j + 1}`,
          label: String(o.label ?? o.text ?? `选项 ${j + 1}`),
          detail: String(o.detail ?? ''),
          recommended: o.recommended === true,
        })
      }
    }
    if (options.length === 0) {
      options.push({ id: 'o1', label: '按你的判断决定', detail: '', recommended: true })
    }
    out.push({
      id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `q${i + 1}`,
      text: String(raw.text ?? raw.question ?? `问题 ${i + 1}`),
      hint: String(raw.hint ?? ''),
      options,
    })
  }
  return out
}

function ownerSummary(round) {
  const lines = [`【澄清结果】${round.title}`]
  for (const q of round.questions) {
    const a = round.answers[q.id]
    if (!a) continue
    const picked = q.options.find((o) => o.id === a.optionId)
    const answer = a.custom && a.custom.length > 0 ? a.custom : picked ? picked.label : a.optionId ?? ''
    lines.push(`- ${q.text} → ${answer}`)
  }
  return lines.join('\n')
}

export function createClarifyStore({ home, owner = null, log = () => {} }) {
  let rounds = []
  let loaded = false
  let writeChain = Promise.resolve()

  async function ensureLoaded() {
    if (loaded) return
    loaded = true
    try {
      const text = await nodeFsPromises.readFile(clarifyFile(home), 'utf8')
      const parsed = JSON.parse(text)
      if (parsed && Array.isArray(parsed.rounds)) rounds = parsed.rounds
    } catch {
      rounds = []
    }
  }

  function persist() {
    writeChain = writeChain.then(async () => {
      try {
        const file = clarifyFile(home)
        await nodeFsPromises.mkdir(nodePath.dirname(file), { recursive: true })
        await nodeFsPromises.writeFile(file, JSON.stringify({ rounds }, null, 2), 'utf8')
      } catch (error) {
        log('clarify persist failed', error instanceof Error ? error.message : String(error))
      }
    }).catch(() => {})
    return writeChain
  }

  async function notifyOwner(round) {
    if (!owner || typeof owner.send !== 'function') return
    try {
      const status = await owner.status().catch(() => null)
      if (!status || status.configured !== true) return
      await owner.send(ownerSummary(round))
    } catch (error) {
      log('clarify notify owner failed', error instanceof Error ? error.message : String(error))
    }
  }

  function findRound(roundId) {
    return rounds.find((r) => r.id === roundId) ?? null
  }

  async function ask({ title, context, questions }) {
    await ensureLoaded()
    const round = {
      id: `clarify-${Date.now().toString(36)}-${nodeCrypto.randomBytes(3).toString('hex')}`,
      title: String(title ?? '需要你拍板的事').slice(0, 200),
      context: String(context ?? ''),
      createdAt: Date.now(),
      status: 'open',
      questions: normalizeQuestions(questions),
      answers: {},
      explanations: {},
      answeredAt: null,
    }
    if (round.questions.length === 0) throw new Error('questions 不能为空')
    rounds.unshift(round)
    if (rounds.length > MAX_ROUNDS) rounds = rounds.slice(0, MAX_ROUNDS)
    await persist()
    return round
  }

  async function answer({ roundId, qid, optionId, custom }) {
    await ensureLoaded()
    const round = findRound(roundId)
    if (round === null) return { ok: false, error: '找不到这轮澄清（可能已被清理）' }
    if (round.status !== 'open') return { ok: false, error: '这轮澄清已经处理过了' }
    const q = round.questions.find((item) => item.id === qid)
    if (!q) return { ok: false, error: `找不到问题 ${qid}` }
    const text = typeof custom === 'string' ? custom.trim() : ''
    const validOption = q.options.some((o) => o.id === optionId)
    if (!validOption && text.length === 0) return { ok: false, error: '没有选择任何选项' }
    round.answers[qid] = { optionId: validOption ? optionId : null, custom: text, at: Date.now() }
    if (Object.keys(round.answers).length >= round.questions.length) {
      round.status = 'answered'
      round.answeredAt = Date.now()
    }
    await persist()
    if (round.status === 'answered') await notifyOwner(round)
    return { ok: true, round }
  }

  async function approveAll({ roundId }) {
    await ensureLoaded()
    const round = findRound(roundId)
    if (round === null) return { ok: false, error: '找不到这轮澄清' }
    if (round.status !== 'open') return { ok: false, error: '这轮澄清已经处理过了' }
    for (const q of round.questions) {
      if (round.answers[q.id]) continue
      const pick = q.options.find((o) => o.recommended === true) ?? q.options[0]
      round.answers[q.id] = { optionId: pick.id, custom: '', at: Date.now() }
    }
    round.status = 'answered'
    round.answeredAt = Date.now()
    await persist()
    await notifyOwner(round)
    return { ok: true, round }
  }

  async function explain({ roundId, qid, optionId }) {
    await ensureLoaded()
    const round = findRound(roundId)
    if (round === null) return { ok: false, error: '找不到这轮澄清' }
    const q = round.questions.find((item) => item.id === qid)
    if (!q) return { ok: false, error: `找不到问题 ${qid}` }
    const option = q.options.find((o) => o.id === optionId)
    if (!option) return { ok: false, error: `找不到选项 ${optionId}` }
    const key = `${qid}:${optionId}`
    const cached = round.explanations[key]
    if (cached && cached.text) return { ok: true, text: cached.text, cached: true }
    let text = ''
    if (owner && typeof owner.send === 'function') {
      try {
        const status = await owner.status().catch(() => null)
        if (status && status.configured === true) {
          const prompt = `用户对《${round.title}》里的问题「${q.text}」的选项「${option.label}」请求解释。请用 2-3 句人话说明这个选项的含义与取舍，直接说重点，不要客套。`
          const sent = await owner.send(prompt)
          const waited = await owner.waitFor({ afterSeq: sent.beforeSeq, timeoutMs: 45000, maxMessages: 4 })
          const reply = (waited.messages ?? []).filter((m) => m.role === 'assistant' && String(m.text).trim().length > 0).pop()
          if (reply) text = String(reply.text).trim()
        }
      } catch (error) {
        log('clarify explain failed', error instanceof Error ? error.message : String(error))
      }
    }
    if (text.length === 0) text = option.detail.length > 0 ? option.detail : '暂时没有额外说明。'
    round.explanations[key] = { text, at: Date.now() }
    await persist()
    return { ok: true, text }
  }

  async function close({ roundId }) {
    await ensureLoaded()
    const round = findRound(roundId)
    if (round === null) return { ok: false, error: '找不到这轮澄清' }
    round.status = 'closed'
    await persist()
    return { ok: true, round }
  }

  async function list() {
    await ensureLoaded()
    const open = rounds.filter((r) => r.status === 'open')
    return { rounds, open: open.length, pending: open.length }
  }

  async function readRound(roundId) {
    await ensureLoaded()
    return findRound(roundId)
  }

  return { ask, answer, approveAll, explain, close, list, readRound, file: clarifyFile(home) }
}
