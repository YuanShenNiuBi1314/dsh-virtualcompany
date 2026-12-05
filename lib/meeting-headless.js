import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildCatalog } from './catalog.js'
import { Gateway, makeKeyResolver } from './gateway.js'
import { markMeetingHeld } from './cadence.js'
import { loadTeam, saveTeam, seedResidents } from './team.js'
import { projectDir, projectLog, saveProject } from './project.js'
import { nowIso, shortId } from './util.js'

const MAX_OPINION_CHARS = 600

/**
 * One model call with its own system prompt. This is what makes a headless
 * meeting a real roundtable: every speaker gets a fresh context with only the
 * topic, their duty and (from round 2) the previous opinions.
 */
async function askModel({ gateway, candidates, system, user, log }) {
  let lastError = null
  for (const candidate of candidates) {
    try {
      const result = await gateway.chat({
        providerId: candidate.provider,
        model: candidate.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        maxTokens: 500,
        temperature: 0.6,
      })
      if (result?.ok === false) {
        lastError = new Error(result.error?.message ?? 'chat failed')
        continue
      }
      return String(result.text ?? '').trim()
    } catch (error) {
      lastError = error
      log(`[meeting] ${candidate.provider}/${candidate.model}: ${error.message}`)
    }
  }
  throw lastError ?? new Error('没有可用模型')
}

function personaSystem(employee, topic) {
  return [
    `你是「${employee.name}」，部门「${employee.section}」，职责：${employee.duty || '按岗位判断'}。`,
    `现在开全体会，议题：${topic}。`,
    '只说结论和依据，中文，最多三句；不要客套、不要复述议题、没数据就说没数据，不要编数字。',
  ].join('\n')
}

function pickParticipants(state, employees, requested) {
  const raw = String(requested ?? 'all').trim()
  if (raw === '' || raw === 'all' || raw === '全员') return employees
  const wanted = raw.split(/[,，\s]+/).filter(Boolean)
  const chosen = []
  for (const token of wanted) {
    const hit = employees.find(
      (employee) => employee.role === token || employee.name === token || employee.name.endsWith(token),
    )
    if (hit && !chosen.includes(hit)) chosen.push(hit)
  }
  return chosen
}

async function writeMinutes(home, slug, { topic, rounds, opinions, at }) {
  const dir = join(projectDir(home, slug), 'meetings')
  await mkdir(dir, { recursive: true })
  const stamp = nowIso().replace(/[:.]/g, '-')
  const safeTopic = topic.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40)
  const file = join(dir, `${stamp}-${safeTopic || 'meeting'}.md`)
  const lines = [
    `# ${topic}`,
    '',
    `- 时间：${at}`,
    `- 轮次：${rounds}`,
    `- 参会：${opinions.length} 条发言`,
    '',
  ]
  for (let index = 0; index < rounds; index += 1) {
    lines.push(`## 第 ${index + 1} 轮`, '')
    for (const opinion of opinions.filter((entry) => entry.round === index + 1)) {
      lines.push(`### ${opinion.name}（${opinion.section}）`, '', opinion.text, '')
    }
  }
  await writeFile(file, lines.join('\n'), 'utf8')
  return file
}

/**
 * Convene a meeting without the host: parallel persona calls, transcript on
 * disk, review window reset, meetingRequest cleared.
 */
export async function runHeadlessMeeting({ home, state, config = {}, log = () => {}, request = null }) {
  const team = await loadTeam(home)
  const employees = seedResidents(team, state.slug, state).filter((employee) => employee.kind !== 'temporary')
  await saveTeam(home, team)

  const topic = request?.topic ?? '本周订单推进与卡点'
  const rounds = Math.max(1, Math.min(2, Number(request?.rounds ?? 1) || 1))
  const participants = pickParticipants(state, employees, request?.participants)
  if (participants.length === 0) return { ok: false, error: 'no participants' }

  const built = buildCatalog(config)
  const catalog = {
    ...built,
    providers: Object.values(built.providers).filter((provider) => provider.enabled !== false),
    models: built.models,
  }
  const resolver = await makeKeyResolver({ home })
  const candidates = []
  for (const provider of catalog.providers) {
    if (!(await resolver(provider))) continue
    const models = catalog.models.filter((model) => model.provider === provider.id)
    if (models.length > 0) candidates.push({ provider: provider.id, model: models[0].id })
  }
  if (candidates.length === 0) return { ok: false, offline: true, error: 'no key' }

  const gateway = new Gateway({ catalog, home, keyResolver: resolver, log })
  const opinions = []
  let previous = []

  for (let round = 1; round <= rounds; round += 1) {
    const context = previous.length === 0
      ? ''
      : `\n\n上一轮其他人的观点（只能引用，不要照抄）：\n${previous
        .slice(0, 12)
        .map((entry) => `- ${entry.name}：${entry.text.slice(0, 200)}`)
        .join('\n')}`
    const queue = [...participants]
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length > 0) {
        const employee = queue.shift()
        try {
          const text = await askModel({
            gateway,
            candidates,
            system: personaSystem(employee, topic),
            user: `第 ${round} 轮：给出你的判断。${context}`,
            log,
          })
          opinions.push({
            round,
            role: employee.role,
            name: employee.name,
            section: employee.section,
            text: text.slice(0, MAX_OPINION_CHARS),
          })
        } catch (error) {
          opinions.push({
            round,
            role: employee.role,
            name: employee.name,
            section: employee.section,
            text: `（发言失败：${error.message}）`,
          })
        }
      }
    })
    await Promise.all(workers)
    previous = opinions.filter((entry) => entry.round === round)
  }

  const at = nowIso()
  const file = await writeMinutes(home, state.slug, { topic, rounds, opinions, at })
  markMeetingHeld(state, {
    topic,
    kind: participants.length >= 10 ? 'all-hands' : 'small',
    at: Date.now(),
  })
  if (state.meetingRequest) delete state.meetingRequest
  await saveProject(home, state)
  await projectLog(home, state.slug, {
    event: 'meeting.headless',
    topic,
    participants: participants.length,
    rounds,
    file,
  })
  return { ok: true, topic, file, opinions, rounds, participants: participants.length, at }
}

/** Short digest for the owner or the panel. */
export function renderMeetingDigest(result) {
  if (!result?.ok) return `会议没开成：${result?.error ?? '未知原因'}`
  const lines = [`会议：${result.topic}（${result.participants} 人，${result.rounds} 轮）`]
  for (const opinion of result.opinions.filter((entry) => entry.round === 1).slice(0, 8)) {
    lines.push(`- ${opinion.name}：${opinion.text.replace(/\s+/g, ' ').slice(0, 120)}`)
  }
  lines.push(`纪要：${result.file}`)
  return lines.join('\n')
}

export { shortId }
