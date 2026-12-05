#!/usr/bin/env node
/**
 * vc — command line for a virtual company.
 *
 * The lead (or the user) uses one command to see what is happening and to act:
 *
 *   vc status [--slug s]        progress + budget + live summary
 *   vc live [--slug s] [--watch] live snapshot, optionally refreshed every 2s
 *   vc ops --task T003 --action retry|pause|resume|cancel|prioritize
 *   vc send <role|taskId> [text] message an employee (stdin also works)
 *   vc inbox <role>             read an employee inbox
 *   vc budget [set <cny>]       weekly quota
 *   vc plan [--limit 8]         what to do this week given quota + deadlines
 *   vc due <taskId> <iso-date>  set a deadline
 *   vc autostart on|off|status
 *   vc resume [--slug s]        mark the company for resume after boot
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { listProjects, loadProject, saveProject } from '../lib/project.js'
import { liveSnapshot } from '../lib/live.js'
import {
  budgetView,
  formatPlan,
  inboxFor,
  planWeek,
  recordSpend,
  sendMessage,
  setWeeklyBudget,
  taskOperation,
} from '../lib/ops.js'
import { formatReview, reviewStatus } from '../lib/cadence.js'
import { autostartStatus, disableAutostart, enableAutostart } from '../lib/autostart.js'
import { checkToken, ensureSkills, skillFor, OWNER_TOKEN, WORKER_TOKEN } from '../lib/owner.js'
import { runHeadlessMeeting, renderMeetingDigest } from '../lib/meeting-headless.js'
import { wakeOwner } from '../lib/owner-agent.js'
import { addMemory, listMemory } from '../lib/memory.js'
import { loadTeam, saveTeam, seedResidents } from '../lib/team.js'

const SCRIPT = fileURLToPath(import.meta.url)

function homeDir() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

function parse(argv) {
  const flags = {}
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--watch') flags.watch = true
    else if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next && !next.startsWith('--')) {
        flags[key] = next
        index += 1
      } else flags[key] = true
    } else positional.push(token)
  }
  return { flags, positional }
}

async function pickSlug(flags) {
  if (flags.slug) return flags.slug
  const projects = await listProjects(homeDir())
  if (projects.length === 0) throw new Error('没有虚拟公司，先用 virtualcompany_intake 建一个')
  if (projects.length === 1) return projects[0].slug
  // Several companies: default to the most recently touched one instead of
  // refusing to run, and say which one was picked so --slug can override.
  const ranked = [...projects].sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
  const chosen = ranked[0].slug
  console.error(`vc: 有 ${projects.length} 个公司，默认用最近更新的「${chosen}」；其它可用 --slug 指定（${projects.map((project) => project.slug).join(', ')}）`)
  return chosen
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trim()
}

function bar(spent, total) {
  const width = 20
  const ratio = total > 0 ? Math.min(1, spent / total) : 0
  const filled = Math.round(ratio * width)
  return `[${'#'.repeat(filled)}${'.'.repeat(width - filled)}] ${Math.round(ratio * 100)}%`
}

async function cmdStatus(flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const live = await liveSnapshot(homeDir(), slug, state)
  const budget = budgetView(state)
  console.log(`公司：${state.title ?? slug} (${slug})  阶段：${state.phase ?? '-'}`)
  console.log(
    `任务：${live.summary.total} 个 · 进行中 ${live.summary.running} · 完成 ${live.summary.done} · 阻塞 ${live.summary.blocked} · 待执行 ${live.summary.pending}`,
  )
  console.log(
    `配额：¥${budget.weeklyCny}/周 · 已用 ¥${budget.spentCny} · 剩余 ¥${budget.remainingCny} ${bar(budget.spentCny, budget.weeklyCny)}`,
  )
  for (const item of live.tasks.filter((task) => task.status === 'running').slice(0, 5)) {
    console.log(`  ▸ ${item.id} ${item.title} — ${item.model ?? '-'} · ${item.elapsedMs ? `${Math.round(item.elapsedMs / 1000)}s` : '-'}`)
  }
  if (live.tasks.some((task) => task.status === 'blocked')) {
    console.log('阻塞：')
    for (const item of live.tasks.filter((task) => task.status === 'blocked').slice(0, 5)) {
      console.log(`  ! ${item.id} ${item.title} — ${item.summary ?? item.error ?? ''}`)
    }
  }
  if (state.pendingResume) console.log(`上次退出时有未完成排班（${state.pendingResume.at}），用 /virtualcompany 继续。`)
}

async function cmdLive(flags) {
  const slug = await pickSlug(flags)
  const render = async () => {
    const state = await loadProject(homeDir(), slug)
    const live = await liveSnapshot(homeDir(), slug, state)
    if (flags.watch) process.stdout.write('\u001b[2J\u001b[H')
    const mark = { running: '▶', done: '✓', blocked: '!', pending: '·', failed: 'x', cancelled: '-' }
    console.log(`实时 · ${live.summary.running} 运行 / ${live.summary.done} 完成 / ${live.summary.blocked} 阻塞 · ${new Date().toLocaleTimeString()}`)
    for (const item of live.tasks.slice(0, 20)) {
      const note = item.notes.at(-1)
      console.log(`${mark[item.status] ?? '?'} ${item.id} ${item.title} · ${item.status}${note ? ` · ${String(note.note ?? note.event ?? '').slice(0, 80)}` : ''}`)
    }
  }
  await render()
  if (!flags.watch) return
  const timer = setInterval(render, 2000)
  process.on('SIGINT', () => {
    clearInterval(timer)
    process.exit(0)
  })
}

async function cmdOps(flags) {
  const slug = await pickSlug(flags)
  if (!flags.task || !flags.action) throw new Error('用法：vc ops --task T003 --action retry|pause|resume|cancel|prioritize')
  const task = await taskOperation(homeDir(), slug, { taskId: flags.task, action: flags.action, value: flags.value ?? null })
  console.log(`${task.id} ${task.title} → ${task.status}${task.paused ? ' (paused)' : ''}`)
}

async function cmdSend(positional, flags) {
  const slug = await pickSlug(flags)
  const to = positional[0]
  if (!to) throw new Error('用法：vc send <角色|任务号> "消息"  或  echo "消息" | vc send <角色>')
  const fromArg = positional.slice(1).join(' ').trim()
  const text = fromArg || (await readStdin())
  if (!text) throw new Error('消息为空')
  const entry = await sendMessage(homeDir(), slug, { to, text, taskId: flags.task ?? null })
  console.log(`已发送 → ${entry.to} @ ${entry.at}`)
}

async function cmdInbox(positional, flags) {
  const slug = await pickSlug(flags)
  const to = positional[0]
  if (!to) throw new Error('用法：vc inbox <角色>')
  const rows = await inboxFor(homeDir(), slug, to)
  if (rows.length === 0) console.log('（无未读消息）')
  for (const row of rows) console.log(`${row.at} ${row.from}: ${row.text}`)
}

async function cmdBudget(positional, flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  if (positional[0] === 'set') {
    const amount = Number(positional[1] ?? flags.cny)
    const view = setWeeklyBudget(state, amount)
    await saveProject(homeDir(), state)
    console.log(`本周配额设为 ¥${view.weeklyCny}，已用 ¥${view.spentCny}，剩余 ¥${view.remainingCny}`)
    return
  }
  const view = budgetView(state)
  console.log(`本周配额 ¥${view.weeklyCny} · 已用 ¥${view.spentCny} · 剩余 ¥${view.remainingCny} ${bar(view.spentCny, view.weeklyCny)}`)
  console.log(`周起始 ${view.weekStart} · ${view.entries} 笔记录${view.note ? ` · ${view.note}` : ''}`)
}

async function cmdPlan(flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const plan = planWeek(state, { limit: Number(flags.limit ?? 12) })
  console.log(formatPlan(plan))
}

async function cmdDue(positional, flags) {
  const slug = await pickSlug(flags)
  const [taskId, when] = positional
  if (!taskId || !when) throw new Error('用法：vc due T003 2026-12-10')
  const task = await taskOperation(homeDir(), slug, { taskId, action: 'due', value: when })
  console.log(`${task.id} 截止时间 → ${task.dueAt}`)
}

async function cmdAutostart(positional, flags) {
  const action = positional[0] ?? 'status'
  if (action === 'on') {
    const slug = await pickSlug(flags)
    const result = await enableAutostart({ slug, scriptPath: SCRIPT })
    console.log(`开机自启已开启：${result.path}`)
    return
  }
  if (action === 'off') {
    const result = await disableAutostart()
    console.log(result.removed ? '开机自启已关闭' : '开机自启原本就没开')
    return
  }
  const status = await autostartStatus()
  console.log(status.enabled ? `开机自启：开 (${status.path})` : '开机自启：关')
}

async function cmdResume(flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const open = (state.tasks ?? []).filter((task) => task.status === 'running')
  for (const task of open) {
    task.status = 'pending'
    task.assigned = null
  }
  state.pendingResume = { at: new Date().toISOString(), openTasks: open.map((task) => task.id) }
  await saveProject(homeDir(), state)
  console.log(
    `已标记待继续：${slug}（${open.length} 个中断任务回到待执行）。打开 DSH 后输入 /virtualcompany 让负责人继续排班。`,
  )
}

async function cmdSkill(positional, flags) {
  const role = String(flags.role ?? 'owner')
  const token = flags.token ?? process.env.VC_SKILL_TOKEN ?? ''
  if (!checkToken(role, token)) {
    console.log(`令牌不对。负责人用 ${OWNER_TOKEN}，员工用 ${WORKER_TOKEN}（vc skill --role ${role} --token <token>）。`)
    process.exitCode = 1
    return
  }
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const team = await loadTeam(homeDir())
  const employees = seedResidents(team, slug, state)
  const roster = {
    residents: employees.filter((employee) => employee.kind !== 'temporary'),
    temps: employees.filter((employee) => employee.kind === 'temporary'),
  }
  const paths = await ensureSkills(homeDir(), slug, state, roster, budgetView(state))
  const payload = { state, roster, budget: budgetView(state), skillPath: role === 'owner' ? paths.ownerPath : paths.workerPath }
  console.log(skillFor(role, payload))
}

async function cmdMemory(positional, flags) {
  const slug = await pickSlug(flags)
  const action = positional[0] ?? 'list'
  const scope = String(flags.scope ?? 'owner')
  if (action === 'add') {
    const text = positional.slice(1).join(' ') || flags.text || ''
    const entry = await addMemory(homeDir(), slug, { scope, text, from: flags.from ?? 'owner' })
    console.log(`已记下（${entry.scope}）：${entry.text}`)
    return
  }
  const rows = await listMemory(homeDir(), slug, { scope, limit: Number(flags.limit ?? 20) })
  console.log(`${rows.scope} 记忆 ${rows.count} 条`)
  for (const entry of rows.entries) console.log(`- ${entry.at} ${entry.text}`)
}

async function cmdReview(flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const review = reviewStatus(state)
  console.log(formatReview(review))
  if (review.due) console.log(`建议：尽快开全体会（participants=all），原因：${review.reason === 'output' ? '产出满 10000 行' : '距上次满 4 小时'}。`)
}

async function cmdNodes(flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const blocks = state.schedule?.blocks ?? []
  const tasks = state.schedule?.tasks ?? []
  for (const block of blocks) {
    const mine = tasks.filter((task) => task.block === block.id || task.blockId === block.id)
    const done = mine.filter((task) => task.status === 'done').length
    console.log(`${block.id} ${block.title}（${done}/${mine.length}）`)
    for (const task of mine) console.log(`  - ${task.id} ${task.title} [${task.status}] ${task.role ?? ''}`)
  }
}

async function cmdHire(positional, flags) {
  const slug = await pickSlug(flags)
  const state = await loadProject(homeDir(), slug)
  const team = await loadTeam(homeDir())
  const employees = seedResidents(team, slug, state)
  const role = String(flags.role ?? positional[0] ?? 'backend')
  const name = String(flags.name ?? positional[1] ?? `临时·${role}`)
  employees.push({
    id: `tmp-${Date.now().toString(36)}`,
    name: name.slice(0, 40),
    role,
    section: String(flags.section ?? '临时').slice(0, 20),
    duty: String(flags.duty ?? '按负责人的临时任务执行，干完即走').slice(0, 200),
    kind: 'temporary',
    model: { provider: String(flags.provider ?? 'deepseek'), model: String(flags.model ?? 'deepseek-flash') },
    memory: [],
  })
  await saveTeam(homeDir(), team)
  console.log(`已招募临时工：${name}（role=${role}）`)
}

async function cmdMeeting(flags) {
  const slug = await pickSlug(flags)
  const home = homeDir()
  const state = await loadProject(home, slug)
  const request = {
    topic: String(flags.topic ?? state.meetingRequest?.topic ?? '本周订单推进与卡点'),
    participants: String(flags.participants ?? state.meetingRequest?.participants ?? 'all'),
    rounds: Number(flags.rounds ?? state.meetingRequest?.rounds ?? 1),
  }
  const result = await runHeadlessMeeting({ home, state, request })
  console.log(renderMeetingDigest(result))
  if (!result.ok) process.exitCode = 1
}

async function cmdOwner(flags) {
  const slug = await pickSlug(flags)
  const home = homeDir()
  const interval = Math.max(1, Number(flags.interval ?? 15))
  const loop = flags.loop === true || flags.loop === 'true'
  for (;;) {
    const state = await loadProject(home, slug)
    const result = await wakeOwner({ home, state, reason: loop ? 'scheduled' : 'manual' })
    console.log(result.ok ? result.text : result.text ?? '唤醒失败')
    if (!loop) break
    await new Promise((resolve) => setTimeout(resolve, interval * 60 * 1000))
  }
}

async function main() {
  const [command = 'status', ...rest] = process.argv.slice(2)
  const { flags, positional } = parse(rest)
  const table = {
    status: () => cmdStatus(flags),
    live: () => cmdLive(flags),
    ops: () => cmdOps(flags),
    send: () => cmdSend(positional, flags),
    inbox: () => cmdInbox(positional, flags),
    budget: () => cmdBudget(positional, flags),
    plan: () => cmdPlan(flags),
    due: () => cmdDue(positional, flags),
    autostart: () => cmdAutostart(positional, flags),
    resume: () => cmdResume(flags),
    skill: () => cmdSkill(positional, flags),
    memory: () => cmdMemory(positional, flags),
    nodes: () => cmdNodes(flags),
    review: () => cmdReview(flags),
    owner: () => cmdOwner(flags),
    meeting: () => cmdMeeting(flags),
    hire: () => cmdHire(positional, flags),
  }
  const run = table[command]
  if (!run) {
    console.log(`未知命令：${command}`)
    console.log('可用：status | live | ops | send | inbox | budget | plan | due | autostart | resume | skill | memory | nodes | review | owner | meeting | hire')
    process.exitCode = 1
    return
  }
  await run()
}

main().catch((error) => {
  console.error(`vc: ${error.message}`)
  process.exitCode = 1
})
