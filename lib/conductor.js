/**
 * Conductor: runs the schedule with up to 128 subagents at a time.
 *
 * Safety model
 *  - a task only starts when every dependency is `done`;
 *  - every task runs in its own workspace (git worktree when git exists, a
 *    scaffold copy otherwise) so parallel workers never write the same file;
 *  - results are merged one task at a time by the conductor, never by workers;
 *  - after every block completes the run pauses at a checkpoint and reports
 *    progress + balances, which is when the project lead reviews the project.
 *
 * The subagent runtime is injected as an adapter, so the class is testable with
 * a fake adapter and does not import any harness service.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import nodePath from 'node:path'
import { appendJsonl, ensureDir, nowIso, table } from './util.js'
import { ensureScaffold } from './scaffold.js'
import { projectDir, runLog, taskLog, projectLog, saveProject } from './project.js'
import { countArtifactLines, noteOutput } from './cadence.js'
import { recordSpend } from './ops.js'
import { drainBus, renderBus } from './bus.js'

const exec = promisify(execFile)

export function taskPrompt(task, { projectTitle, brief, depSummaries = [], scaffoldDir }) {
  const deps = depSummaries.length === 0 ? '（无前置任务）' : depSummaries.map(item => `- ${item.id} ${item.title}: ${item.summary}`).join('\n')
  return [
    `你是 Virtual Company 的子智能体，负责任务 ${task.id}。`,
    '',
    `项目：${projectTitle}`,
    `分块：${task.block} · 任务：${task.title}`,
    `角色：${task.role}`,
    `工作目录：${scaffoldDir}（只允许修改你自己的 docs/tasks/${task.id}.md 与本任务相关文件）`,
    '',
    '## 交付要求',
    `- 产出：${task.output}`,
    `- 验收：${task.acceptance}`,
    '',
    '## 前置结果',
    deps,
    '',
    '## 文档背景',
    brief.summary === '' ? '（无摘要）' : brief.summary.slice(0, 1200),
    '',
    '## 规则',
    '1. 先读 AGENTS.md 与 docs/tasks/.gitkeep 同级目录约定。',
    `2. 把结论写进 docs/tasks/${task.id}.md：结论 → 证据（链接/文件）→ 置信度 → 未解决问题。`,
    `3. 每完成一步执行 node scripts/task.mjs --task ${task.id} --event progress --note "..." 。`,
    '4. 不要修改 schedule/、logs/events.jsonl、其他任务文件。',
    '5. 遇到 429 或余额不足：记录事件后停止，不要无限重试。',
    '',
    '## 结尾格式（必须精确，最后一段）',
    'RESULT_JSON {"verdict":"done|blocked","summary":"不超过 300 字","artifacts":["路径"],"confidence":"high|medium|low","open":["..."]}',
  ].join('\n')
}

/** Extract the trailing RESULT_JSON block from subagent output. */
export function parseResult(text) {
  if (typeof text !== 'string') return null
  const index = text.lastIndexOf('RESULT_JSON')
  if (index === -1) return null
  const rest = text.slice(index + 'RESULT_JSON'.length).trim()
  const start = rest.indexOf('{')
  if (start === -1) return null
  let depth = 0
  let end = -1
  let inString = false
  let escaped = false
  for (let i = start; i < rest.length; i += 1) {
    const char = rest[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) { end = i + 1; break }
    }
  }
  if (end === -1) return null
  try {
    const value = JSON.parse(rest.slice(start, end))
    if (typeof value !== 'object' || value === null) return null
    const verdict = value.verdict === 'blocked' ? 'blocked' : 'done'
    return {
      verdict,
      summary: typeof value.summary === 'string' ? value.summary : '',
      artifacts: Array.isArray(value.artifacts) ? value.artifacts.filter(item => typeof item === 'string') : [],
      confidence: ['high', 'medium', 'low'].includes(value.confidence) ? value.confidence : 'low',
      open: Array.isArray(value.open) ? value.open.filter(item => typeof item === 'string') : [],
    }
  } catch {
    return null
  }
}

export class Conductor {
  constructor({ home, state, adapter, log = () => {}, concurrency = 6, maxAgents = 128, workspaceRoot = null }) {
    this.home = home
    this.state = state
    this.slug = state.slug
    this.adapter = adapter
    this.log = log
    this.concurrency = Math.max(1, Math.min(maxAgents, Number(concurrency) || 6))
    this.maxAgents = maxAgents
    this.dir = projectDir(home, state.slug)
    this.scaffoldDir = nodePath.join(this.dir, 'scaffold')
    this.workspaceRoot = workspaceRoot ?? nodePath.join(this.dir, 'worktrees')
    this.running = new Map()
    this.stopped = false
    this.loopPromise = null
    this.lastCheckpoint = null
    this.gitAvailable = null
    this.worktreeMode = 'unknown'
  }

  /* ---------------------------------------------------------- workspaces */

  async prepareScaffold() {
    if (this.state.scaffold !== null && existsSync(this.scaffoldDir)) return this.state.scaffold
    const result = await ensureScaffold(this.scaffoldDir)
    this.state.scaffold = { dir: this.scaffoldDir, hash: result.hash, readyAt: nowIso(), files: result.files.length, created: result.created }
    await this.ensureGitRepo()
    await saveProject(this.home, this.state)
    projectLog(this.home, this.slug, 'scaffold.ready', { hash: result.hash, files: result.files.length, created: result.created })
    return this.state.scaffold
  }

  async hasGit() {
    if (this.gitAvailable !== null) return this.gitAvailable
    try {
      await exec('git', ['--version'])
      this.gitAvailable = true
    } catch {
      this.gitAvailable = false
    }
    return this.gitAvailable
  }

  async git(args) {
    return exec('git', ['-c', 'user.name=virtualcompany', '-c', 'user.email=vc@local', ...args], {
      cwd: this.scaffoldDir, maxBuffer: 8 * 1024 * 1024,
    })
  }

  async ensureGitRepo() {
    if (!(await this.hasGit())) return false
    if (existsSync(nodePath.join(this.scaffoldDir, '.git'))) return true
    try {
      await this.git(['init', '-b', 'main'])
      await this.git(['add', '-A'])
      await this.git(['commit', '-m', 'scaffold: initial'])
      return true
    } catch (error) {
      this.log(`[conductor] git init failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async prepareWorkspace(task) {
    await this.prepareScaffold()
    const target = nodePath.join(this.workspaceRoot, task.id)
    if (existsSync(target)) return { dir: target, mode: 'existing' }
    await ensureDir(this.workspaceRoot)
    if (await this.ensureGitRepo()) {
      try {
        await this.git(['worktree', 'add', '-b', `task/${task.id}`, target, 'main'])
        this.worktreeMode = 'git'
        return { dir: target, mode: 'git' }
      } catch (error) {
        this.log(`[conductor] worktree failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await cp(this.scaffoldDir, target, { recursive: true, filter: source => !source.includes(`${nodePath.sep}.git`) })
    this.worktreeMode = 'copy'
    return { dir: target, mode: 'copy' }
  }

  /** Merge one finished task's output into the shared scaffold. */
  async integrate(task) {
    const source = nodePath.join(this.workspaceRoot, task.id, 'docs', 'tasks', `${task.id}.md`)
    const target = nodePath.join(this.scaffoldDir, 'docs', 'tasks', `${task.id}.md`)
    if (existsSync(source)) {
      await ensureDir(nodePath.dirname(target))
      await cp(source, target)
      return { merged: true, target }
    }
    return { merged: false }
  }

  /* ------------------------------------------------------------- dispatch */

  readyTasks() {
    const schedule = this.state.schedule
    if (schedule === null) return []
    const done = new Set(schedule.tasks.filter(task => task.status === 'done').map(task => task.id))
    const failed = new Set(schedule.tasks.filter(task => task.status === 'failed' || task.status === 'blocked').map(task => task.id))
    return schedule.tasks.filter(task =>
      task.status === 'pending' && task.deps.every(dep => done.has(dep)) && !task.deps.some(dep => failed.has(dep)))
  }

  depSummaries(task) {
    const byId = new Map(this.state.schedule.tasks.map(item => [item.id, item]))
    return task.deps.map(id => byId.get(id)).filter(Boolean).map(item => ({
      id: item.id, title: item.title, summary: item.result?.summary ?? '（未记录摘要）',
    }))
  }

  taskStatus(id) {
    const task = this.state.schedule?.tasks.find(item => item.id === id)
    if (task === undefined) throw new Error(`unknown task ${id}`)
    return task
  }

  async startTask(task) {
    const scaffold = await this.prepareScaffold()
    const workspace = await this.prepareWorkspace(task)
    const chosen = task.chosen
    if (chosen === null || chosen === undefined) throw new Error(`task ${task.id} has no chosen model — regenerate the schedule`)
    task.status = 'running'
    task.assigned = { provider: chosen.provider, model: chosen.model, startedAt: nowIso(), workspace: workspace.dir }
    this.state.runs.push({ id: `run-${task.id}-${Date.now()}`, taskId: task.id, provider: chosen.provider, model: chosen.model, startedAt: nowIso(), status: 'running' })
    await saveProject(this.home, this.state)
    projectLog(this.home, this.slug, 'task.started', { taskId: task.id, provider: chosen.provider, model: chosen.model, workspace: workspace.mode })
    // 他人对话不落盘：直接从项目状态里的消息队列取出，作为 messages 字段附加给下一步的 AI。
    let mailbox = []
    try {
      mailbox = drainBus(this.state, task.role)
      task.messages = mailbox
      if (mailbox.length > 0) await saveProject(this.home, this.state)
    } catch (error) {
      projectLog(this.home, this.slug, 'task.inbox_failed', { taskId: task.id, error: error instanceof Error ? error.message : String(error) })
    }
    const basePrompt = taskPrompt(task, {
      projectTitle: this.state.title,
      brief: this.state.brief,
      depSummaries: this.depSummaries(task),
      scaffoldDir: workspace.dir,
    })
    const prompt = mailbox.length === 0
      ? basePrompt
      : [basePrompt, '', ...renderBus(mailbox)].join('\n')
    const runId = `run-${task.id}-${Date.now()}`
    const logFile = runLog(this.home, this.slug, runId)
    const started = Date.now()
    let activation
    try {
      activation = await this.adapter.start({ label: `vc:${task.id}`, cwd: workspace.dir, prompt, task, runId })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The Host's subagent pool is a hard process-wide limit. Do not burn every
      // remaining task on it: put this task back to pending and surface the limit.
      if (/ACTIVATION_LIMIT_REACHED|subagent limit reached/i.test(message)) {
        task.status = 'pending'
        delete task.result
        projectLog(this.home, this.slug, 'run.capacity', { taskId: task.id, error: message })
        throw new Error(`宿主子智能体池已满（${message}）。当前并发 ${this.concurrency} 超过可用上限，请调低 concurrency 后重试 virtualcompany_run。`)
      }
      task.status = 'failed'
      task.result = { verdict: 'blocked', summary: `启动失败：${message}`, artifacts: [], confidence: 'low', open: [] }
      await saveProject(this.home, this.state)
      projectLog(this.home, this.slug, 'task.start_failed', { taskId: task.id, error: task.result.summary })
      return { task, error: task.result.summary }
    }
    if (activation !== null && activation !== undefined) {
      task.assigned.name = activation.name ?? null
      task.assigned.childId = activation.childId ?? null
      await saveProject(this.home, this.state)
    }
    this.running.set(task.id, { activation, started, workspace })
    appendJsonl(logFile, { at: nowIso(), event: 'started', taskId: task.id, provider: chosen.provider, model: chosen.model, name: activation?.name ?? null, childId: activation?.childId ?? null })
    appendJsonl(taskLog(this.home, this.slug, task.id), { at: nowIso(), event: 'started', runId, provider: chosen.provider, model: chosen.model, name: activation?.name ?? null, childId: activation?.childId ?? null, workspace: workspace.mode, cwd: workspace.dir })
    this.log(`[conductor] ${task.id} started (${chosen.provider}/${chosen.model}) in ${workspace.mode} workspace`)
    return { task, activation, workspace, runId, logFile, started }
  }

  async finishTask(task, activation, context) {
    const settled = await activation.result.catch(error => ({ output: [{ type: 'text', text: `子智能体失败：${error instanceof Error ? error.message : String(error)}` }] }))
    const text = (settled?.output ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
    const parsed = parseResult(text) ?? {
      verdict: 'blocked',
      summary: text.slice(-500) || '子智能体没有返回 RESULT_JSON',
      artifacts: [], confidence: 'low', open: ['未按契约返回结果'],
    }
    const latencyMs = Date.now() - context.started
    task.status = parsed.verdict === 'done' ? 'done' : 'blocked'
    task.result = { ...parsed, latencyMs, finishedAt: nowIso(), runId: context.runId }
    try {
      const usage = settled?.usage ?? settled?.cost ?? null
      const totalTokens = Number(usage?.totalTokens ?? usage?.tokens ?? 0)
      const cost = Number(usage?.costCny ?? settled?.costCny ?? 0)
      recordSpend(this.state, {
        taskId: task.id,
        model: task.assigned?.model ?? null,
        cny: Number.isFinite(cost) ? cost : 0,
        tokens: Number.isFinite(totalTokens) ? totalTokens : 0,
      })
    } catch (error) {
      projectLog(this.home, this.slug, 'task.spend_failed', { taskId: task.id, error: error instanceof Error ? error.message : String(error) })
    }
    try {
      const workspace = task.assigned?.workspace ?? this.state.workspace
      const produced = countArtifactLines(workspace, parsed.artifacts)
      const review = noteOutput(this.state, produced)
      projectLog(this.home, this.slug, 'review.output', { taskId: task.id, lines: produced, due: review.due, reason: review.reason ?? null })
      if (review.due) {
        projectLog(this.home, this.slug, 'review.meeting_due', { reason: review.reason, lines: review.linesSinceMeeting })
      }
    } catch (error) {
      projectLog(this.home, this.slug, 'review.output_failed', { taskId: task.id, error: error instanceof Error ? error.message : String(error) })
    }
    const integration = await this.integrate(task)
    const run = this.state.runs.find(item => item.id === context.runId)
    if (run !== undefined) {
      run.status = 'finished'
      run.finishedAt = nowIso()
      run.verdict = parsed.verdict
      run.merged = integration.merged
      run.latencyMs = latencyMs
    }
    await saveProject(this.home, this.state)
    appendJsonl(context.logFile, { at: nowIso(), event: 'finished', taskId: task.id, verdict: parsed.verdict, summary: parsed.summary, latencyMs })
    appendJsonl(taskLog(this.home, this.slug, task.id), { at: nowIso(), event: 'finished', runId: context.runId, verdict: parsed.verdict, summary: parsed.summary, artifacts: parsed.artifacts, confidence: parsed.confidence, latencyMs, merged: integration.merged })
    projectLog(this.home, this.slug, 'task.finished', { taskId: task.id, verdict: parsed.verdict, merged: integration.merged, latencyMs })
    this.log(`[conductor] ${task.id} ${parsed.verdict} in ${Math.round(latencyMs / 1000)}s — ${parsed.summary.slice(0, 120)}`)
    return task
  }

  blockComplete(blockId) {
    const tasks = this.state.schedule.tasks.filter(task => task.block === blockId)
    return tasks.length > 0 && tasks.every(task => task.status === 'done' || task.status === 'failed' || task.status === 'blocked')
  }

  /**
   * A previous host session can die mid-flight, leaving tasks marked "running"
   * forever. Reconcile them back to "pending" so a restarted project lead can
   * pick the work up again instead of stalling.
   */
  reconcile() {
    const reset = reconcileInterrupted(this.state, this.log)
    if (reset > 0) this.log({ event: 'reconcile', reset })
    return reset
  }

  async runBatch() {
    if (this.state.schedule === null) throw new Error('project has no schedule yet — run virtualcompany_schedule first')
    this.reconcile()
    const ready = this.readyTasks()
    if (ready.length === 0) return { started: 0, done: 0 }
    const slots = Math.max(0, this.concurrency - this.running.size)
    const batch = ready.slice(0, Math.min(slots === 0 ? 0 : slots, 128))
    const started = []
    for (const task of batch) {
      started.push(await this.startTask(task))
    }
    await Promise.all(started.map(async item => {
      if (item.activation === undefined) return
      await this.finishTask(item.task, item.activation, { started: item.started, runId: item.runId, logFile: item.logFile })
      this.running.delete(item.task.id)
    }))
    return { started: batch.length, done: batch.length }
  }

  async runUntilPause() {
    this.stopped = false
    let rounds = 0
    while (!this.stopped && rounds < 200) {
      rounds += 1
      const beforeStatus = this.state.schedule.tasks.map(task => `${task.id}:${task.status}`).join('|')
      const { started } = await this.runBatch()
      if (started === 0) break
      const blockCompleted = this.state.schedule.blocks.filter(block => this.blockComplete(block.id))
      const newlyDone = blockCompleted.filter(block => !(this.state.checkpoint?.doneBlocks ?? []).includes(block.id))
      if (newlyDone.length > 0) {
        this.state.checkpoint = {
          at: nowIso(),
          doneBlocks: blockCompleted.map(block => block.id),
          summary: this.checkpointSummary(newlyDone.map(block => block.id)),
        }
        await saveProject(this.home, this.state)
        projectLog(this.home, this.slug, 'checkpoint', { blocks: newlyDone.map(block => block.id), summary: this.state.checkpoint.summary })
        break
      }
      const afterStatus = this.state.schedule.tasks.map(task => `${task.id}:${task.status}`).join('|')
      if (beforeStatus === afterStatus) break
    }
    return { stopped: this.stopped, snapshot: this.snapshot() }
  }

  checkpointSummary(blockIds) {
    const lines = [`大节点复盘：完成分块 ${blockIds.join(', ')}`]
    for (const blockId of blockIds) {
      const tasks = this.state.schedule.tasks.filter(task => task.block === blockId)
      lines.push(`- ${blockId}: ${tasks.filter(task => task.status === 'done').length}/${tasks.length} 完成`)
    }
    return lines.join('\n')
  }

  async stop() {
    this.stopped = true
    for (const [taskId, entry] of this.running.entries()) {
      try { await this.adapter.interrupt(entry.activation) } catch { /* already gone */ }
      this.log(`[conductor] interrupted ${taskId}`)
    }
    this.running.clear()
  }

  snapshot() {
    const schedule = this.state.schedule
    const tasks = schedule?.tasks ?? []
    const byStatus = status => tasks.filter(task => task.status === status).length
    return {
      project: this.state.slug,
      status: this.state.status,
      concurrency: this.concurrency,
      worktreeMode: this.worktreeMode,
      running: [...this.running.keys()],
      counts: { pending: byStatus('pending'), running: byStatus('running'), done: byStatus('done'), failed: byStatus('failed'), blocked: byStatus('blocked'), total: tasks.length },
      checkpoint: this.state.checkpoint,
      lastRuns: this.state.runs.slice(-8).map(run => ({
        ...run,
        // The run record freezes status at start time; the task's current state
        // is the truth, otherwise finished work keeps showing up as "running".
        status: tasks.find(task => task.id === run.taskId)?.status ?? run.status,
      })),
    }
  }

  formatSnapshot() {
    const snap = this.snapshot()
    const lines = [
      `Virtual Company · ${snap.project} · ${snap.status}`,
      `并发 ${snap.concurrency} · 工作区模式 ${snap.worktreeMode}`,
      `任务：done ${snap.counts.done} / running ${snap.counts.running} / pending ${snap.counts.pending} / failed ${snap.counts.failed} / blocked ${snap.counts.blocked} / total ${snap.counts.total}`,
    ]
    if (snap.running.length > 0) lines.push(`进行中：${snap.running.join(' ')}`)
    if (snap.checkpoint !== null && snap.checkpoint !== undefined) lines.push(`待复盘大节点：${snap.checkpoint.doneBlocks.join(', ')}（${snap.checkpoint.at}）`)
    if (snap.lastRuns.length > 0) {
      lines.push('', '最近运行：')
      lines.push(table(['task', 'model', 'status', 'verdict', 'latency'], snap.lastRuns.map(run => [
        run.taskId, `${run.provider}/${run.model}`, run.status, run.verdict ?? '—',
        run.latencyMs === undefined ? '—' : `${Math.round(run.latencyMs / 1000)}s`,
      ])))
    }
    return lines.join('\n')
  }
}

/** Reset tasks left "running" by a dead host session back to "pending". */
export function reconcileInterrupted(state, log = () => {}) {
  const tasks = state.schedule?.tasks ?? state.tasks ?? []
  const stale = tasks.filter(task => task.status === 'running')
  for (const task of stale) {
    task.status = 'pending'
    task.interrupted = true
    log({ event: 'task.interrupted', task: task.id })
  }
  return stale.length
}
