import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { countArtifactLines, formatReview, markMeetingHeld, MEETING_LINE_BUDGET, noteOutput, reviewStatus } from '../lib/cadence.js'

test('例会节奏：累计 10000 行输出后到期', () => {
  const state = {}
  assert.equal(reviewStatus(state).due, false)
  noteOutput(state, MEETING_LINE_BUDGET - 1)
  assert.equal(reviewStatus(state).due, false)
  const review = noteOutput(state, 1)
  assert.equal(review.due, true)
  assert.equal(review.reason, 'output')
  assert.equal(review.linesSinceMeeting, MEETING_LINE_BUDGET)
})

test('例会节奏：距上次满 4 小时后到期，开会后清零', () => {
  const state = {}
  const held = markMeetingHeld(state, { topic: '第一次全体会', kind: 'all-hands' })
  assert.equal(held.due, false)
  noteOutput(state, 500)
  const fourHoursLater = Date.parse(held.lastMeetingAt) + 4 * 60 * 60 * 1000 + 1000
  const due = reviewStatus(state, fourHoursLater)
  assert.equal(due.due, true)
  assert.equal(due.reason, 'time')
  const after = markMeetingHeld(state, { topic: '第二次全体会', kind: 'all-hands', at: new Date(fourHoursLater).toISOString() })
  assert.equal(after.due, false)
  assert.equal(after.linesSinceMeeting, 0)
  assert.equal(after.linesTotal, 500)
  assert.match(formatReview(after), /未到期/)
})

test('例会节奏：产出统计只算真实文件且忽略空行', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'vc-cadence-'))
  await mkdir(dir, { recursive: true })
  await writeFile(nodePath.join(dir, 'a.md'), 'one\n\ntwo\n', 'utf8')
  await writeFile(nodePath.join(dir, 'b.md'), 'three\nfour\nfive\n', 'utf8')
  assert.equal(countArtifactLines(dir, ['a.md', 'b.md', 'missing.md']), 5)
  assert.equal(countArtifactLines(dir, []), 0)
})

test('例会节奏：小会也记入同一条时间线', () => {
  const state = {}
  markMeetingHeld(state, { topic: '小会', kind: 'small', at: '2026-12-05T10:00:00Z' })
  const review = reviewStatus(state, Date.parse('2026-12-05T11:00:00Z'))
  assert.equal(review.hoursSinceMeeting, 1)
  assert.equal(review.lastMeetingKind, 'small')
})
