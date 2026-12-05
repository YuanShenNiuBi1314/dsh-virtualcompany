/**
 * 负责人会议（多智能体圆桌）。
 *
 * 每个参会者都是**独立上下文**：只听得到议题 + 自己的岗位职责 + （第二轮时）别人上一轮的发言文本，
 * 不会继承负责人的长上下文，也不会把观点塞进别人的会话里——这正是“避免上下文污染”的做法。
 *
 * 会议产出落盘到 <project>/meetings/<时间戳>-<主题>.md，项目状态里只记摘要索引。
 */

import nodePath from 'node:path'
import { writeFile } from 'node:fs/promises'

import { ensureDir, nowIso } from './util.js'
import { projectDir, projectLog, saveProject } from './project.js'
import { markMeetingHeld } from './cadence.js'

const MAX_OPINION_CHARS = 1200

function slugifyTopic(topic) {
  const base = String(topic ?? 'meeting').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40)
  return base === '' ? 'meeting' : base
}

function opinionPrompt({ topic, participant, others, round }) {
  const lines = [
    `你是「${participant.name}」，岗位：${participant.section ?? ''} / ${participant.role}。`,
    `职责：${participant.duty ?? '为本部门给出专业判断'}`,
    '',
    `## 会议议题`,
    topic,
  ]
  if (round > 1 && others.length > 0) {
    lines.push('', '## 上一轮其他人的观点（只能引用，不要照抄）')
    for (const entry of others) {
      lines.push(`### ${entry.name}（${entry.role}）`, entry.text)
    }
    lines.push(
      '',
      '## 本轮要求',
      '指出你同意与不同意的点，给出你方最终的立场与依据；如果结论被别人的证据改变，明说怎么变的。',
    )
  } else {
    lines.push(
      '',
      '## 要求',
      '用 200–400 字给出：你的判断、最强的一条依据、你看到的（或担心）的风险、一条可执行建议。',
      '不要复述议题，不要写客套话；看不到证据就写“没有证据”，不要编数字。',
    )
  }
  lines.push('', '直接输出发言正文，不要 JSON，不要标题层级超过 ###。')
  return lines.join('\n')
}

function trim(text) {
  const value = String(text ?? '').trim()
  if (value.length <= MAX_OPINION_CHARS) return value
  return `${value.slice(0, MAX_OPINION_CHARS)}\n…（已截断）`
}

/**
 * @param {object} options
 * @param {string} options.home
 * @param {object} options.state 项目状态（会被修改并保存）
 * @param {object} options.adapter createSubagentAdapter 的返回值
 * @param {string} options.topic
 * @param {Array<{name,role,section?,duty?,provider?,model?}>} options.participants
 * @param {number} [options.rounds]
 * @param {number} [options.concurrency]
 * @param {(line: string) => void} [options.log]
 */
export async function runMeeting({ home, state, adapter, topic, participants, rounds = 1, concurrency = 6, log = () => {} }) {
  if (typeof topic !== 'string' || topic.trim() === '') throw new Error('会议需要一个议题 topic')
  if (!Array.isArray(participants) || participants.length === 0) throw new Error('会议至少需要一位参会者')
  const totalRounds = Math.max(1, Math.min(3, Math.round(rounds)))
  const slug = state.slug
  const dir = nodePath.join(projectDir(home, slug), 'meetings')
  await ensureDir(dir)
  const stamp = nowIso().replace(/[:.]/g, '-').replace('T', ' ').slice(0, 19)
  const id = `${stamp}-${slugifyTopic(topic)}`
  const transcript = []

  let previous = []
  for (let round = 1; round <= totalRounds; round += 1) {
    const wave = []
    let cursor = 0
    const worker = async () => {
      while (cursor < participants.length) {
        const participant = participants[cursor]
        cursor += 1
        const others = previous.filter(entry => entry.role !== participant.role)
        const prompt = opinionPrompt({ topic, participant, others, round })
        const activation = await adapter.start({
          label: `vc:meeting:${participant.role}:r${round}`,
          cwd: dir,
          prompt,
          task: {
            id: `meeting-${participant.role}-r${round}-${Math.random().toString(36).slice(2, 6)}`,
            chosen: participant.provider === undefined || participant.model === undefined
              ? null
              : { provider: participant.provider, model: participant.model },
          },
        })
        const settled = await activation.result.catch(error => ({
          output: [{ type: 'text', text: `发言失败：${error instanceof Error ? error.message : String(error)}` }],
        }))
        const text = trim((settled?.output ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n'))
        wave.push({ round, name: participant.name, role: participant.role, section: participant.section ?? '', text })
        log(`[meeting] round ${round}: ${participant.name} spoke (${text.length} chars)`)
      }
    }
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, participants.length)) }, () => worker())
    await Promise.all(workers)
    // 保持发言顺序 = 参会名单顺序，读起来更稳定
    wave.sort((a, b) => participants.findIndex(p => p.role === a.role) - participants.findIndex(p => p.role === b.role))
    transcript.push(...wave)
    previous = wave
  }

  const path = nodePath.join(dir, `${id}.md`)
  const body = [
    `# 会议：${topic}`,
    '',
    `- 时间：${nowIso()}`,
    `- 参会：${participants.map(p => `${p.name}（${p.role}）`).join('、')}`,
    `- 轮次：${totalRounds}`,
    '',
  ]
  for (let round = 1; round <= totalRounds; round += 1) {
    body.push(`## 第 ${round} 轮`)
    for (const entry of transcript.filter(item => item.round === round)) {
      body.push(`### ${entry.name}（${entry.role}）`, '', entry.text, '')
    }
  }
  await writeFile(path, body.join('\n'), 'utf8')

  const record = { id, topic, at: nowIso(), rounds: totalRounds, participants: participants.map(p => p.role), path, opinions: transcript.length }
  markMeetingHeld(state, {
    topic,
    kind: participants.length >= 10 ? 'all-hands' : 'small',
    at: new Date().toISOString(),
  })
  state.meetings = Array.isArray(state.meetings) ? state.meetings : []
  state.meetings.push(record)
  if (state.meetings.length > 100) state.meetings = state.meetings.slice(-100)
  await saveProject(home, state)
  projectLog(home, slug, 'meeting.held', { id, topic, rounds: totalRounds, participants: record.participants, path })

  return { id, path, topic, rounds: totalRounds, transcript }
}

/** 会议记录渲染成给负责人看的文本。 */
export function renderMeeting(meeting) {
  const lines = [
    `# 会议：${meeting.topic}`,
    `记录：${meeting.path}`,
    `轮次：${meeting.rounds}`,
    '',
  ]
  for (let round = 1; round <= meeting.rounds; round += 1) {
    lines.push(`## 第 ${round} 轮`)
    for (const entry of meeting.transcript.filter(item => item.round === round)) {
      lines.push(`### ${entry.name}（${entry.role}）`, entry.text, '')
    }
  }
  return lines.join('\n')
}
