import { existsSync, readFileSync } from 'node:fs'
import nodePath from 'node:path'

/**
 * Review cadence: an all-hands meeting is mandatory every 4 hours or after the
 * company has produced 10,000 lines of output, whichever comes first. The owner
 * may additionally call small meetings whenever it wants.
 */

export const MEETING_INTERVAL_MS = 4 * 60 * 60 * 1000
export const MEETING_LINE_BUDGET = 10_000

function ensureReview(state) {
  if (state.review === undefined || state.review === null || typeof state.review !== 'object') {
    state.review = {
      lastMeetingAt: null,
      lastMeetingKind: null,
      linesSinceMeeting: 0,
      linesTotal: 0,
      due: false,
      dueReason: null,
      dueAt: null,
    }
  }
  const review = state.review
  review.linesSinceMeeting = Number(review.linesSinceMeeting ?? 0)
  review.linesTotal = Number(review.linesTotal ?? 0)
  review.due = review.due === true
  return review
}

/** Count lines written by a task's declared artifacts (relative to its workspace). */
export function countArtifactLines(workspace, artifacts) {
  let lines = 0
  for (const artifact of artifacts ?? []) {
    const candidate = nodePath.isAbsolute(artifact) ? artifact : nodePath.join(workspace ?? '', artifact)
    if (!existsSync(candidate)) continue
    try {
      const text = readFileSync(candidate, 'utf8')
      lines += text.split('\n').filter((line) => line.trim() !== '').length
    } catch {
      // A missing artifact is not a failure worth breaking the run for.
    }
  }
  return lines
}

/** Record produced output; flags the review as due when a threshold is crossed. */
export function noteOutput(state, lines, now = Date.now()) {
  const review = ensureReview(state)
  const produced = Math.max(0, Math.floor(Number(lines) || 0))
  review.linesSinceMeeting += produced
  review.linesTotal += produced
  const byLines = review.linesSinceMeeting >= MEETING_LINE_BUDGET
  const lastAt = review.lastMeetingAt === null ? null : Date.parse(review.lastMeetingAt)
  const byTime = lastAt !== null && Number.isFinite(lastAt) && now - lastAt >= MEETING_INTERVAL_MS
  if (byLines || byTime) {
    review.due = true
    review.dueReason = byLines ? 'output' : 'time'
    review.dueAt = new Date(now).toISOString()
  }
  return reviewStatus(state, now)
}

export function reviewStatus(state, now = Date.now()) {
  const review = ensureReview(state)
  const lastAt = review.lastMeetingAt === null ? null : Date.parse(review.lastMeetingAt)
  const hoursSince = lastAt === null || !Number.isFinite(lastAt) ? null : (now - lastAt) / 3_600_000
  const dueByTime = lastAt !== null && Number.isFinite(lastAt) && now - lastAt >= MEETING_INTERVAL_MS
  const dueByLines = review.linesSinceMeeting >= MEETING_LINE_BUDGET
  return {
    due: review.due || dueByTime || dueByLines,
    reason: dueByLines ? 'output' : dueByTime ? 'time' : review.dueReason,
    hoursSinceMeeting: hoursSince === null ? null : Math.round(hoursSince * 10) / 10,
    linesSinceMeeting: review.linesSinceMeeting,
    linesTotal: review.linesTotal,
    lineBudget: MEETING_LINE_BUDGET,
    intervalHours: MEETING_INTERVAL_MS / 3_600_000,
    lastMeetingAt: review.lastMeetingAt,
    lastMeetingKind: review.lastMeetingKind,
  }
}

/** Called after a meeting finishes; resets both counters. */
export function markMeetingHeld(state, { topic = '', kind = 'small', at = new Date().toISOString() } = {}) {
  const review = ensureReview(state)
  review.lastMeetingAt = at
  review.lastMeetingKind = kind
  review.lastMeetingTopic = topic
  review.linesSinceMeeting = 0
  review.due = false
  review.dueReason = null
  review.dueAt = null
  return reviewStatus(state, Date.parse(at))
}

export function formatReview(review) {
  const since = review.hoursSinceMeeting === null ? '还没开过会' : `${review.hoursSinceMeeting}h 前`
  const state = review.due ? `到期（${review.reason === 'output' ? '产出达 10000 行' : '距上次满 4h'}）` : '未到期'
  return `${state} · 上次 ${since} · 本窗口产出 ${review.linesSinceMeeting}/${review.lineBudget} 行 · 累计 ${review.linesTotal} 行`
}
