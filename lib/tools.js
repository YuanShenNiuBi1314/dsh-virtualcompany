/**
 * Model-facing tools.
 *
 * Every tool reads and writes the project store; long-running work stays inside
 * one call so the project state on disk is the single source of truth.
 */

import nodePath from 'node:path'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'

import { BalanceService, resolveKey } from './balance.js'
import { activationDenial, isActivated } from './activation.js'
import { buildCatalog } from './catalog.js'
import { Conductor, reconcileInterrupted } from './conductor.js'
import { storeKey } from './gateway.js'
import { drainBus, postBusMessage, readBus, rolesOf } from './bus.js'
import { addMemory, listMemory, memorySummary } from './memory.js'
import { renderMeeting, runMeeting } from './meeting.js'
import { loadTeam, saveTeam, seedResidents, temporaryWorkers } from './team.js'
import { budgetView, planWeek } from './ops.js'
import { ensureOwnerSkill } from './owner.js'
import { Balancer } from './minimax.js'
import { answerTemplate, buildSchedule, experimentCards, questionSet, renderExperiments, renderSchedule } from './plan.js'
import { buildBrief, checkInScreenshot, createProject, ensureProjectDirs, listProjects, loadProject, projectDir, projectLog, projectSummary, readSource, saveProject } from './project.js'
import { formatReview, reviewStatus } from './cadence.js'
import { ensureScaffold } from './scaffold.js'
import { createSubagentAdapter } from './subagent-adapter.js'
import { ensureDir, formatDuration, nowIso, readJson, table } from './util.js'

const execFileAsync = promisify(execFile)

const OUTPUT = {
  schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

const result = text => ({ text })

/**
 * Turn the authoring shorthand used below (`{ name: { type, description, required, enum } }`)
 * into the raw JSON Schema the model API expects (`{ type: 'object', properties, required }`).
 *
 * `tools.register()` stores `parameters` verbatim, so a shorthand map reaches the provider as
 * "not a schema" and the whole turn dies with INVALID_REQUEST before the model ever runs.
 */
function toParameterSchema(parameters) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters ?? {})) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new TypeError(`parameter "${key}" must be a schema object`)
    }
    const { required: isRequired, ...rest } = spec
    properties[key] = rest
    if (isRequired === true) required.push(key)
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
}

/* ------------------------------------------------------------------ helpers */

function toolCwd(exec) {
  const session = exec?.agent?.session
  const cwd = session?.header?.cwd ?? session?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
}

async function writeFileSafe(file, content) {
  await ensureDir(nodePath.dirname(file))
  await writeFile(file, content, 'utf8')
  return file
}

async function storedKeys(home) {
  const raw = await readJson(nodePath.join(home, 'state', 'keys.json'), {})
  const out = {}
  for (const [id, value] of Object.entries(raw ?? {})) {
    if (typeof value === 'string' && value.trim() !== '') out[id] = value.trim()
  }
  return out
}

function maskKey(key) {
  if (typeof key !== 'string' || key === '') return '—'
  if (key.length <= 10) return `${key.slice(0, 2)}***`
  return `${key.slice(0, 6)}…${key.slice(-4)}`
}

async function makeTeam({ home, config }) {
  const catalog = buildCatalog(config)
  const keys = await storedKeys(home)
  const providerConfig = {}
  for (const [id, provider] of Object.entries(catalog.providers)) {
    const patch = config.providers?.[id] ?? {}
    providerConfig[id] = { ...patch, ...(keys[id] === undefined ? {} : { apiKey: keys[id] }) }
  }
  const balance = new BalanceService({
    home,
    config: {
      providers: providerConfig,
      ocr: config.ocr ?? {},
      ttlMs: config.balanceTtlMs,
      timeoutMs: config.httpTimeoutMs,
      screenshotDir: config.screenshotDir,
    },
    providers: catalog.providers,
    fx: catalog.fx,
  })
  return { catalog, balance, providerConfig, keys }
}

function providerSnapshot(catalog, providerConfig) {
  return Object.values(catalog.providers).map(provider => ({
    id: provider.id,
    label: provider.label,
    enabled: provider.enabled !== false,
    hasKey: resolveKey(provider, providerConfig[provider.id] ?? {}) !== null,
    currency: provider.currency,
    subscription: Boolean(provider.quotaWindows),
  }))
}

function balanceMap(snapshot) {
  const out = {}
  for (const [id, entry] of Object.entries(snapshot)) {
    out[id] = { known: entry.known === true, value: entry.value, headroom: entry.headroom, kind: entry.kind, amountCny: entry.amountCny }
  }
  return out
}

async function initGit(dir) {
  try {
    await execFileAsync('git', ['--version'])
    if (existsSync(nodePath.join(dir, '.git'))) return true
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
    await execFileAsync('git', ['add', '-A'], { cwd: dir })
    await execFileAsync('git', ['-c', 'user.name=virtualcompany', '-c', 'user.email=vc@local', 'commit', '-m', 'scaffold: initial'], { cwd: dir })
    return true
  } catch {
    return false
  }
}

function renderQuestionnaire(questions, template) {
  const lines = ['# 开工前一次性确认的问题', '', '> 直接回答，或接受默认值。回答后 `vc_clarify` 会写入项目并生成实验。', '']
  for (const item of questions) {
    lines.push(`## ${item.id}`, '', item.question, '', `- 为什么必须问：${item.why}`, `- 默认答案：${template[item.id]}`, '')
  }
  return lines.join('\n')
}

function blockSummary(state) {
  const schedule = state.schedule
  if (schedule === null || schedule === undefined) return '（尚未排班）'
  const rows = schedule.blocks.map(block => {
    const tasks = schedule.tasks.filter(task => task.block === block.id)
    const done = tasks.filter(task => task.status === 'done').length
    return [block.id, block.title, `${done}/${tasks.length}`, block.id === state.checkpoint?.doneBlocks?.slice(-1)[0] ? '待复盘' : '']
  })
  return table(['block', 'title', 'done', 'note'], rows)
}

function parseAnswers(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    throw new Error('answers 必须是 JSON 对象，例如 {"goal":"…","budget":"…"}')
  }
}

/* ------------------------------------------------------------------- tools */

export function registerTools(ctx, { home, config, log = () => {} }) {
  // Opt-in guard: the plugin may be mounted, but its tools only answer in a
  // turn whose user message starts with /virtualcompany (see lib/activation.js).
  if (typeof ctx.tools.guard === 'function') {
    const guard = () => ctx.tools.guard(execution => {
      if (typeof execution?.name !== 'string' || !execution.name.startsWith('virtualcompany_')) return undefined
      if (isActivated(execution.agent)) return undefined
      return activationDenial()
    })
    if (typeof ctx.effect === 'function') ctx.effect(guard, 'virtualcompany: activation guard')
    else guard()
  }

  function add(def) {
    const definition = { ...def, parameters: toParameterSchema(def.parameters), output: OUTPUT }
    const register = () => ctx.tools.register(definition)
    if (typeof ctx.effect === 'function') ctx.effect(register)
    else register()
  }

  /* intake ------------------------------------------------------------- */

  add({
    name: 'virtualcompany_intake',
    description: 'Create a Virtual Company project from a document. Extracts a brief and records every implicit question that must be answered once before continuous development. Next: virtualcompany_clarify.',
    parameters: {
      title: { type: 'string', description: 'Optional project title; defaults to the document H1.' },
      path: { type: 'string', description: 'Document path relative to the current working directory (.md/.txt/.rst/.html/.json/.csv).' },
      text: { type: 'string', description: 'Inline document text, used instead of path.' },
    },
    async execute(args, exec) {
      const cwd = toolCwd(exec)
      const source = await readSource({ documentPath: args.path, text: args.text, cwd })
      const { state } = await createProject({ home, cwd, title: args.title, text: source.text, source })
      await ensureProjectDirs(home, state.slug)

      const questions = questionSet(state.brief)
      const template = answerTemplate(questions)
      state.clarifications.questions = questions
      state.status = 'clarifying'
      await saveProject(home, state)
      await writeFileSafe(nodePath.join(projectDir(home, state.slug), 'clarify', 'questions.json'), JSON.stringify({ questions, template }, null, 2))
      await writeFileSafe(nodePath.join(projectDir(home, state.slug), 'clarify', 'questions.md'), `${renderQuestionnaire(questions, template)}\n`)
      projectLog(home, state.slug, 'intake.done', { chars: state.brief.chars, questions: questions.length })

      const lines = [
        `项目已创建：${state.title}（slug: ${state.slug}）`,
        `来源：${source.kind === 'file' ? source.path : '内联文本'} · ${source.chars} 字符 · ${state.brief.keywords.length} 个关键词`,
        '',
        '下一步：回答下面这些问题（也可接受默认值），然后调用 virtualcompany_clarify。',
        '',
        renderQuestionnaire(questions, template),
      ]
      return result(lines.join('\n'))
    },
  })

  /* clarify ------------------------------------------------------------ */

  add({
    name: 'virtualcompany_clarify',
    description: 'Ask once for every implicit project question, then store the answers and generate the experiment cards with explicit expected outcomes. Call with no answers to read the questionnaire; call with answers (or skip) to complete the intake phase.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug from virtualcompany_intake.' },
      answers: { type: 'string', description: 'JSON object of answers keyed by question id.' },
      skip: { type: 'boolean', description: 'Accept every default answer and continue.' },
    },
    async execute(args) {
      const state = await loadProject(home, args.project)
      const questions = state.clarifications.questions.length > 0 ? state.clarifications.questions : questionSet(state.brief)
      const template = answerTemplate(questions)
      const answers = parseAnswers(args.answers)

      if (args.skip !== true && answers === null) {
        return result([
          `项目 ${state.slug} 仍在收口阶段：${questions.length} 个问题待确认。`,
          '可以用 answers 逐条回答，或 skip:true 接受默认值。',
          '',
          renderQuestionnaire(questions, template),
        ].join('\n'))
      }

      const finalAnswers = answerTemplate(questions, answers ?? {})
      state.clarifications.questions = questions
      state.clarifications.answers = finalAnswers
      state.clarifications.completedAt = nowIso()
      state.status = 'experimenting'
      const cards = experimentCards(state.brief)
      state.experiments = cards
      await ensureProjectDirs(home, state.slug)
      const dir = projectDir(home, state.slug)
      await writeFileSafe(nodePath.join(dir, 'clarify', 'answers.json'), JSON.stringify(finalAnswers, null, 2))
      await writeFileSafe(nodePath.join(dir, 'clarify', 'answers.md'), Object.entries(finalAnswers).map(([id, value]) => `- ${id}: ${value}`).join('\n') + '\n')
      for (const card of cards) {
        const body = renderExperiments([card])
        await writeFileSafe(nodePath.join(dir, 'experiments', `${card.id}.md`), `# ${card.id}\n\n${body}\n`)
      }
      await saveProject(home, state)
      projectLog(home, state.slug, 'clarify.done', { questions: questions.length, experiments: cards.length })

      const continuous = String(finalAnswers.continuous ?? '').includes('是') || /^y(es)?$/i.test(String(finalAnswers.continuous ?? '').trim())
      return result([
        `已确认 ${questions.length} 个问题，生成 ${cards.length} 张实验卡。`,
        continuous ? '连续开发模式已获授权。' : '连续开发模式尚未授权（continuous 回答视为否），vc_run 的 continuous 模式会被拒绝。',
        '',
        renderExperiments(cards),
        '',
        '下一步：virtualcompany_schedule 生成排班表与脚手架。',
      ].join('\n'))
    },
  })

  /* experiments -------------------------------------------------------- */

  add({
    name: 'virtualcompany_experiments',
    description: 'Show or regenerate the experiment cards: hypothesis, method, metric and the expected outcome for every remaining uncertainty.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      regenerate: { type: 'boolean', description: 'Rebuild the cards from the current brief.' },
    },
    async execute(args) {
      const state = await loadProject(home, args.project)
      if (args.regenerate === true || state.experiments.length === 0) {
        state.experiments = experimentCards(state.brief)
        await saveProject(home, state)
        for (const card of state.experiments) {
          await writeFileSafe(nodePath.join(projectDir(home, state.slug), 'experiments', `${card.id}.md`), `# ${card.id}\n\n${renderExperiments([card])}\n`)
        }
      }
      return result(renderExperiments(state.experiments))
    },
  })

  /* schedule ----------------------------------------------------------- */

  add({
    name: 'virtualcompany_schedule',
    description: 'Generate the schedule: blocks → tasks → three recommended models each, chosen by local weighted scoring (rank 0.4, balance 0.3, cost 0.3). Also generates the reusable engineering scaffold and its git repo.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      competitorCount: { type: 'number', description: 'How many competitors to plan for (1–10, default 5).' },
      concurrency: { type: 'number', description: 'Concurrent subagents to record in the schedule (1–128, default from config).' },
    },
    async execute(args) {
      const state = await loadProject(home, args.project)
      // 排班以「当前文档」为准：文档改过之后再排一次，不应沿用旧的 brief 判断。
      const sourceFile =
        state.intake?.sourcePath !== undefined && existsSync(state.intake.sourcePath)
          ? state.intake.sourcePath
          : nodePath.join(projectDir(home, state.slug), 'intake', 'source.md')
      if (existsSync(sourceFile)) {
        try {
          const source = await readSource({ documentPath: sourceFile })
          state.brief = buildBrief(source.text, { title: state.title })
          await saveProject(home, state)
        } catch (error) {
          log(`[virtualcompany] brief refresh skipped: ${error.message}`)
        }
      }
      const team = await makeTeam({ home, config })
      team.balance.projectDir = projectDir(home, state.slug)
      await team.balance.refresh({})
      const snapshot = await team.balance.snapshot({})
      const planSnapshot = {
        providers: providerSnapshot(team.catalog, team.providerConfig),
        balances: balanceMap(snapshot),
      }
      const competitorCount = Math.max(1, Math.min(10, Math.round(args.competitorCount ?? 5)))
      const schedule = buildSchedule({
        brief: state.brief,
        catalog: team.catalog,
        snapshot: planSnapshot,
        weights: config.weights,
        competitorCount,
      })
      schedule.createdAt = nowIso()
      schedule.concurrency = Math.max(1, Math.min(128, Math.round(args.concurrency ?? config.concurrency)))

      const dir = projectDir(home, state.slug)
      const scaffoldDir = nodePath.join(dir, 'scaffold')
      const scaffold = await ensureScaffold(scaffoldDir)
      const gitReady = await initGit(scaffoldDir)

      state.schedule = schedule
      state.scaffold = { dir: scaffoldDir, hash: scaffold.hash, readyAt: nowIso(), files: scaffold.files.length, reused: scaffold.reused }
      state.status = 'ready'
      await saveProject(home, state)
      await writeFileSafe(nodePath.join(dir, 'schedule', 'schedule.json'), JSON.stringify(schedule, null, 2))
      await writeFileSafe(nodePath.join(dir, 'schedule', 'SCHEDULE.md'), `${renderSchedule(schedule)}\n`)
      projectLog(home, state.slug, 'schedule.done', { tasks: schedule.tasks.length, costCny: schedule.totals.costCny, scaffold: scaffold.reused ? 'reused' : 'created' })

      const unknown = Object.entries(snapshot).filter(([, entry]) => entry.known !== true).map(([id]) => id)
      const missingKeys = planSnapshot.providers.filter(provider => provider.hasKey !== true && provider.enabled).map(provider => provider.id)
      const notes = []
      if (state.clarifications.completedAt === null) notes.push('⚠️ 还有问题未确认：先 virtualcompany_clarify，否则默认答案会被静默采用。')
      if (missingKeys.length > 0) notes.push(`⚠️ 以下提供方没有 key，不参与选型：${missingKeys.join(', ')}。用 virtualcompany_keys 设置。`)
      if (unknown.length > 0) notes.push(`ℹ️ 以下提供方余额未知，按最低档 0.4 计分：${unknown.join(', ')}。GLM/百炼可用 virtualcompany_ocr_balance 从截图读取。`)
      notes.push(`脚手架：${scaffold.reused ? '复用已有' : '首次生成'} · ${scaffold.files.length} 个文件 · hash ${scaffold.hash.slice(0, 12)}${gitReady ? ' · git 已就绪（每个任务独立 worktree）' : ' · 未检测到 git，任务工作区将退化为目录拷贝'}`)

      return result([...notes, '', renderSchedule(schedule)].join('\n'))
    },
  })

  /* status ------------------------------------------------------------- */

  add({
    name: 'virtualcompany_status',
    description: 'Show project progress: phase, per-block task counts, scaffold, pending checkpoint, and provider balances. Without a project, lists all projects.',
    parameters: {
      project: { type: 'string', description: 'Project slug. Omit to list projects.' },
      refreshBalance: { type: 'boolean', description: 'Refresh balances before showing them.' },
    },
    async execute(args) {
      if (args.project === undefined || args.project === '') {
        const projects = await listProjects(home)
        if (projects.length === 0) return result('还没有项目。先用 virtualcompany_intake 交一份文档。')
        const rows = projects.map(project => [project.slug, project.title, project.status, project.updatedAt])
        return result(`Virtual Company 项目\n\n${table(['slug', 'title', 'status', 'updated'], rows)}\n\n数据目录：${home}`)
      }
      const state = await loadProject(home, args.project)
      const team = await makeTeam({ home, config })
      team.balance.projectDir = projectDir(home, state.slug)
      const balances = await team.balance.format({ refresh: args.refreshBalance === true, ids: Object.keys(team.catalog.providers) })
      const checkpoint = state.checkpoint === null || state.checkpoint === undefined
        ? '无待复盘大节点'
        : `${state.checkpoint.doneBlocks.join(', ')} @ ${state.checkpoint.at}\n${state.checkpoint.summary}`
      const budget = budgetView(state)
      const plan = planWeek(state, { limit: 8 })
      const rosterTeam = await loadTeam(home)
      const roster = { residents: seedResidents(rosterTeam, state.slug, state), temps: temporaryWorkers(state, seedResidents(rosterTeam, state.slug, state)) }
      let skillPath = ''
      try {
        skillPath = await ensureOwnerSkill(home, state.slug, state, roster, budget)
      } catch {
        skillPath = '<project>/docs/owner-skill.md'
      }
      const orderLines = plan.picks.slice(0, 6).map(item => `- ${item.id} [${item.note}] ${item.title}（priority ${item.priority ?? 0}${item.dueAt ? ` · 截止 ${item.dueAt.slice(0, 10)}` : ''}）`)
      return result([
        projectSummary(state),
        '',
        checkpoint,
        '',
        blockSummary(state),
        '',
        `本周配额：¥${budget.weeklyCny} · 已用 ¥${budget.spentCny} · 剩余 ¥${budget.remainingCny}（单任务均价 ¥${plan.unitCny}，逾期 ${plan.overdue.length}）`,
        `例会：${formatReview(reviewStatus(state))}`,
        ...(state.meetingRequest ? [`待开会：${state.meetingRequest.topic}（${state.meetingRequest.participants}）`] : []),
        '',
        '任务执行顺序（订单=项目，任务是订单内的细分；截止 → 优先级 → 权重）：',
        ...(orderLines.length > 0 ? orderLines : ['- 暂无待办']),
        '',
        `负责人技能文件：${skillPath}`,
        '',
        '提供方余额 / 额度：',
        balances,
      ].join('\n'))
    },
  })

  /* run ---------------------------------------------------------------- */

  add({
    name: 'virtualcompany_run',
    description: 'Dispatch scheduled tasks to subagents. mode=step runs one wave and returns; mode=continuous keeps dispatching until a major checkpoint (completed block) so the project lead can review progress and balances. Continuous mode requires an authorized clarification answer.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      mode: { type: 'string', enum: ['step', 'continuous'], description: 'step (default) or continuous.' },
      concurrency: { type: 'number', description: 'Parallel subagents for this run (1–128).' },
      maxAgents: { type: 'number', description: 'Hard cap, never above 128.' },
      allowHostRoute: { type: 'boolean', description: 'Demo only: run on the host session route when no provider key exists. Requires a written reason.' },
      reason: { type: 'string', description: 'Why this run may bypass the key gate. Required with allowHostRoute.' },
      retry: { type: 'boolean', description: 'Reset blocked/failed tasks back to pending and dispatch them again after you have fixed the environment.' },
    },
    async execute(args, exec) {
      const state = await loadProject(home, args.project)
      // project.json 是答案的唯一事实源，clarify/answers.json 只是镜像。
      // 历史版本可能只写了镜像，这里回填一次，避免连续模式被误判为“未授权”。
      if (state.clarifications.answers === null || state.clarifications.answers === undefined) {
        const mirror = await readJson(nodePath.join(projectDir(home, state.slug), 'clarify', 'answers.json'), null)
        if (mirror !== null && typeof mirror === 'object' && Object.keys(mirror).length > 0) {
          state.clarifications.answers = mirror
          state.clarifications.completedAt = state.clarifications.completedAt ?? nowIso()
          await saveProject(home, state)
          projectLog(home, state.slug, 'clarify.hydrated', { from: 'clarify/answers.json', keys: Object.keys(mirror).length })
        }
      }
      if (state.schedule === null || state.schedule === undefined) {
        throw new Error(`项目 ${state.slug} 还没有排班表：先调用 virtualcompany_schedule`)
      }
      const mode = args.mode ?? 'step'
      if (mode === 'continuous') {
        if (state.clarifications.completedAt === null) {
          throw new Error('连续开发模式需要先完成 virtualcompany_clarify（一次性问清所有隐含问题）')
        }
        const authorized = state.clarifications.answers?.continuous
        if (!(String(authorized ?? '').includes('是') || /^y(es)?$/i.test(String(authorized ?? '').trim()))) {
          throw new Error('clarify 的回答里没有授权连续开发模式（continuous 不是「是」）；请先与用户确认后再运行')
        }
      }

      const concurrency = Math.max(1, Math.min(Number(args.maxAgents ?? config.maxAgents ?? 128), Math.round(args.concurrency ?? config.concurrency ?? 6)))

      // A previous host session may have died mid-flight: reset those tasks so
      // this run can pick the work up again.
      const reset = reconcileInterrupted(state, line => log(`[virtualcompany] ${line.event} ${line.task ?? ''}`))
      if (reset > 0) {
        projectLog(home, state.slug, 'run.reconciled', { reset })
        await saveProject(home, state)
      }

      // 阻塞/失败的任务默认不自动重跑——它们通常要先修环境或改方案。
      // retry=true 是显式的「我已经处理过了，再试一次」。
      if (args.retry === true) {
        const tasks = state.schedule.tasks
        let retried = 0
        for (const task of tasks) {
          if (task.status === 'blocked' || task.status === 'failed') {
            task.status = 'pending'
            delete task.result
            delete task.interrupted
            retried += 1
          }
        }
        if (retried > 0) {
          projectLog(home, state.slug, 'run.retried', { retried })
          await saveProject(home, state)
        }
      }

      const catalog = buildCatalog(config)
      const hasStoredKey = Object.keys(await storedKeys(home)).length > 0
      const hasEnvKey = Object.values(catalog.providers).some((provider) => provider.apiKeyEnv !== undefined && (process.env[provider.apiKeyEnv] ?? '') !== '')
      // 用户规则：正常运行至少需要一个 key。演示模式允许显式写明理由后走宿主路由，
      // 这样没有 key 也能看到整条链路；结果里会带一条醒目的提示，不静默放行。
      const hostRouteDemo = args.allowHostRoute === true && typeof args.reason === 'string' && args.reason.trim() !== ''
      if (!hasStoredKey && !hasEnvKey && !hostRouteDemo) {
        throw new Error('至少需要一个 token 提供方的 API key 才能运行：先用 virtualcompany_keys action=set provider=deepseek key=... 保存，或设置对应环境变量（DEEPSEEK_API_KEY / ZHIPU_API_KEY / DASHSCOPE_API_KEY / MINIMAX_API_KEY / MINIMAX_PLAN_API_KEY）')
      }

      const adapter = createSubagentAdapter({ ctx, agent: exec.agent, signal: exec.signal, log })
      if (!adapter.available()) {
        throw new Error('当前环境没有可用的子智能体服务或父智能体，无法派发任务')
      }
      const conductor = new Conductor({
        home,
        state,
        adapter,
        log,
        concurrency,
        maxAgents: Math.min(128, Number(args.maxAgents ?? config.maxAgents ?? 128)),
      })
      const outcome = mode === 'continuous' ? await conductor.runUntilPause() : await conductor.runBatch()
      await saveProject(home, state)
      projectLog(home, state.slug, 'run.finished', { mode, outcome: outcome.started ?? 0, stopped: outcome.stopped === true })

      const team = await makeTeam({ home, config })
      const lines = [conductor.formatSnapshot(), '', 'API 提供方余额（缓存）', await team.balance.formatCached(), '']
      if (hostRouteDemo && !hasStoredKey && !hasEnvKey) {
        projectLog(home, state.slug, 'run.host-route-demo', { reason: args.reason })
        lines.unshift('⚠️ 演示模式：没有提供方 key，本次走宿主会话路由，不产生提供方计费统计。原因：' + args.reason, '')
      }
      if (state.checkpoint !== null && state.checkpoint !== undefined) {
        lines.push('大节点复盘', state.checkpoint.summary, '', '确认无误后用 virtualcompany_run mode=step 继续下一段。')
      } else if ((outcome.started ?? 0) === 0) {
        const blocked = state.schedule.tasks.filter(task => task.status === 'blocked' || task.status === 'failed').length
        lines.push(blocked > 0
          ? `没有可启动的任务：还有 ${blocked} 个任务处于阻塞/失败状态。处理完后用 virtualcompany_run retry=true 重跑。`
          : '没有可启动的任务：依赖未完成或后续任务需要重新排班。')
      }
      return result(lines.join('\n'))
    },
  })

  /* balance ------------------------------------------------------------ */

  add({
    name: 'virtualcompany_balance',
    description: 'Read provider balances and quota headroom. Uses real APIs where they exist; GLM and Bailian need a console screenshot (virtualcompany_ocr_balance).',
    parameters: {
      refresh: { type: 'boolean', description: 'Force a refresh instead of the 10-minute cache.' },
      providers: { type: 'string', description: 'Comma-separated provider ids; omit for all.' },
    },
    async execute(args) {
      const team = await makeTeam({ home, config })
      const ids = typeof args.providers === 'string' && args.providers !== ''
        ? args.providers.split(',').map(id => id.trim()).filter(Boolean)
        : null
      const out = await team.balance.format({ refresh: args.refresh === true, ids })
      return result(out)
    },
  })

  /* minimax ------------------------------------------------------------ */

  add({
    name: 'virtualcompany_minimax',
    description: 'Show the MiniMax Token Plan balancer: quota headroom, tokens per quota percent, average tokens per round, and the computed inter-round interval designed to avoid 429s. Pass observed numbers to update it.',
    parameters: {
      project: { type: 'string', description: 'Project slug, used only for logging.' },
      headroom: { type: 'number', description: 'Latest observed 5-hour headroom as a fraction 0–1 (from a quota read).' },
      tokens: { type: 'number', description: 'Tokens consumed by one recent round.' },
    },
    async execute(args) {
      const balancer = new Balancer({ home, log })
      if (Number.isFinite(args.headroom)) await balancer.observe({ headroom: Math.max(0, Math.min(1, args.headroom)), source: 'manual' })
      if (Number.isFinite(args.tokens)) await balancer.usage(args.tokens)
      if (args.project !== undefined && args.project !== '') {
        const state = await loadProject(home, args.project)
        projectLog(home, state.slug, 'minimax.balancer', { headroom: args.headroom ?? null, tokens: args.tokens ?? null })
      }
      return result(await balancer.format())
    },
  })

  /* OCR ---------------------------------------------------------------- */

  add({
    name: 'virtualcompany_ocr_balance',
    description: 'Read GLM / Alibaba Bailian balance from a console screenshot with the local Ollama vision model. Pass imagePath to check in a new screenshot; omit it to re-use the newest screenshot already in the project inbox.',
    parameters: {
      provider: { type: 'string', required: true, description: 'Provider id, e.g. zhipu or bailian.' },
      imagePath: { type: 'string', description: 'Screenshot path relative to the current directory.' },
      project: { type: 'string', description: 'Project slug; stores the screenshot under the project.' },
    },
    async execute(args, exec) {
      const team = await makeTeam({ home, config })
      if (team.catalog.providers[args.provider] === undefined) {
        throw new Error(`未知提供方 ${args.provider}；可用：${Object.keys(team.catalog.providers).join(', ')}`)
      }
      let state = null
      if (args.project !== undefined && args.project !== '') {
        state = await loadProject(home, args.project)
        team.balance.projectDir = projectDir(home, state.slug)
      }
      let checkedIn = null
      if (typeof args.imagePath === 'string' && args.imagePath !== '') {
        const absolute = nodePath.isAbsolute(args.imagePath) ? args.imagePath : nodePath.resolve(toolCwd(exec), args.imagePath)
        if (!existsSync(absolute)) throw new Error(`截图不存在：${absolute}`)
        checkedIn = state === null ? absolute : await checkInScreenshot(home, state.slug, args.provider, absolute)
      }
      const entry = await team.balance.refreshOne(args.provider, { force: true, allowOcr: true })
      if (entry.known !== true) {
        return result([
          `未能从截图读出 ${args.provider} 的余额。`,
          checkedIn === null ? '没有可用的截图：先用浏览器/系统截图工具截下计费页，再传 imagePath。' : `已登记截图：${checkedIn}`,
          `OCR 诊断：${(entry.attempts ?? []).map(attempt => JSON.stringify(attempt)).join(' ; ') || '无'}`,
          '本地 OCR 模型：ollama qwen3-vl:30b（需先 ollama pull）。',
        ].join('\n'))
      }
      return result([
        `已读取 ${args.provider}：${entry.kind === 'quota' ? `${Math.round((entry.headroom ?? 0) * 100)}% 剩余额度` : `${entry.currency} ${entry.amount}`}（来源 OCR，模型 ${entry.model ?? 'unknown'}）`,
        checkedIn === null ? '' : `截图：${checkedIn}`,
        '',
        await team.balance.format({ ids: [args.provider] }),
      ].filter(Boolean).join('\n'))
    },
  })

  /* keys --------------------------------------------------------------- */

  add({
    name: 'virtualcompany_keys',
    description: 'List or set provider API keys. Keys are stored in <DSH_HOME>/state/keys.json and are only ever shown masked. Environment variables remain the fallback.',
    parameters: {
      action: { type: 'string', enum: ['list', 'set'], description: 'list (default) or set.' },
      provider: { type: 'string', description: 'Provider id for set, e.g. deepseek.' },
      key: { type: 'string', description: 'API key for set.' },
    },
    async execute(args) {
      const team = await makeTeam({ home, config })
      const action = args.action ?? 'list'
      if (action === 'set') {
        if (typeof args.provider !== 'string' || args.provider === '') throw new Error('set 需要 provider')
        if (typeof args.key !== 'string' || args.key.trim() === '') throw new Error('set 需要 key')
        if (team.catalog.providers[args.provider] === undefined) throw new Error(`未知提供方 ${args.provider}`)
        await storeKey(home, args.provider, args.key.trim())
        const file = nodePath.join(home, 'state', 'keys.json')
        return result(`已保存 ${args.provider} 的 key（${maskKey(args.key.trim())}）到 ${file}。`)
      }
      const rows = Object.values(team.catalog.providers).map(provider => {
        const stored = team.keys[provider.id]
        const envValue = provider.apiKeyEnv === undefined ? undefined : process.env[provider.apiKeyEnv]
        const source = stored !== undefined ? 'keys.json' : (envValue !== undefined && envValue !== '' ? provider.apiKeyEnv : '—')
        return [provider.id, provider.label, source, maskKey(stored ?? envValue)]
      })
      return result(table(['provider', 'label', 'source', 'key'], rows) + `\n\n存储文件：${nodePath.join(home, 'state', 'keys.json')}`)
    },
  })

  /* message bus --------------------------------------------------------- */

  add({
    name: 'virtualcompany_message',
    description: 'Peer message bus between employees. action=list shows residents and temporary workers (their roles are the addresses); action=send delivers a text message to one role, one task id, or "all" residents. Messages are NOT written to files: they sit in the project state queue and are attached to the recipient next task payload as a messages JSON field (each entry carries a [BROADCAST_MSG from to] prefix), so agents can compare opinions without polluting the lead context.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      action: { type: 'string', enum: ['list', 'send'], description: 'list (default) or send.' },
      to: { type: 'string', description: 'Recipient: a role such as backend, a task id such as T008, or all.' },
      text: { type: 'string', description: 'Message body. Write it as a short brief, not a transcript.' },
      from: { type: 'string', description: 'Sender label; defaults to 负责人.' },
    },
    async execute(args) {
      const state = await loadProject(home, args.project)
      const team = await loadTeam(home)
      const employees = seedResidents(team, state.slug, state)
      await saveTeam(home, team)
      const action = args.action ?? 'list'
      if (action === 'list') {
        const temps = temporaryWorkers(state, employees)
        const rows = employees.map(employee => [
          employee.name,
          employee.role,
          employee.section ?? '',
          `${employee.model?.provider ?? '—'}/${employee.model?.model ?? '—'}`,
          (employee.memory ?? []).length,
        ])
        const tempRows = temps.map(worker => [worker.name, worker.role, worker.section ?? '', worker.status ?? '', worker.taskId ?? ''])
        const pending = new Map()
        for (const employee of employees) {
          const entries = readBus(state, employee.role)
          if (entries.length > 0) pending.set(employee.role, entries.length)
        }
        return result([
          `公司：${state.title}（${state.slug}）· 常驻 ${employees.length} · 临时 ${temps.length}`,
          '',
          table(['name', 'role', 'section', 'model', 'memory'], rows),
          tempRows.length > 0 ? '' : '（当前没有临时工）',
          tempRows.length > 0 ? table(['name', 'role', 'block', 'status', 'task'], tempRows) : '',
          '',
          pending.size === 0 ? '待读消息：无' : `待读消息：${[...pending].map(([role, n]) => `${role}×${n}`).join('、')}`,
          '',
          '用法：virtualcompany_message action=send to=backend text="接口字段改成 camelCase，别动已有导出。"；to=all 给全体常驻员工。',
        ].filter(Boolean).join('\n'))
      }
      if (typeof args.to !== 'string' || args.to.trim() === '') throw new Error('send 需要 to（role / 任务 id / all）')
      if (typeof args.text !== 'string' || args.text.trim() === '') throw new Error('send 需要 text')
      const delivered = postBusMessage(state, {
        from: typeof args.from === 'string' && args.from.trim() !== '' ? args.from.trim() : '负责人',
        to: args.to.trim(),
        text: args.text,
        roles: employees.map(employee => employee.role),
      })
      await saveProject(home, state)
      projectLog(home, state.slug, 'bus.message', { to: delivered.delivered, from: args.from ?? '负责人', chars: args.text.length })
      return result(`已投递到：${delivered.delivered.join('、')}\n消息已进入 state.messageQueue，接收方下一次开工时会作为 messages 字段（JSON）附加进任务 prompt 与 task.messages，不落盘。`)
    },
  })

  /* meeting ------------------------------------------------------------- */

  add({
    name: 'virtualcompany_meeting',
    description: 'Convene a meeting: each participant is a separate subagent with its own fresh context (topic + duty + last round opinions only), so viewpoints are compared without polluting anyone long context. Rounds=2 adds a rebuttal round. Transcript is written to <project>/meetings/. Every meeting resets the 4-hour / 10,000-line review window; a meeting with 10+ participants counts as an all-hands.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      topic: { type: 'string', required: true, description: 'Meeting topic, phrased as the decision to make.' },
      participants: { type: 'string', description: 'Comma-separated names or roles; default planner,researcher,backend,designer,reviewer,finance. Use all for the whole roster.' },
      rounds: { type: 'number', description: '1 (opinions) or 2 (opinions + rebuttal). Default 1.' },
      concurrency: { type: 'number', description: 'Parallel speakers, default 6.' },
    },
    async execute(args, exec) {
      const state = await loadProject(home, args.project)
      const team = await loadTeam(home)
      const employees = seedResidents(team, state.slug, state)
      await saveTeam(home, team)
      const wanted = typeof args.participants === 'string' && args.participants.trim() !== ''
        ? args.participants.split(',').map(value => value.trim()).filter(Boolean)
        : ['planner', 'researcher', 'backend', 'designer', 'reviewer', 'finance']
      let picked
      if (wanted.length === 1 && wanted[0] === 'all') {
        picked = employees
      } else {
        picked = []
        for (const token of wanted) {
          const found = employees.find(employee => employee.role === token || employee.name.includes(token))
          if (found === undefined) throw new Error(`花名册里没有「${token}」；用 virtualcompany_message action=list 查 role`)
          if (!picked.includes(found)) picked.push(found)
        }
      }
      if (picked.length === 0) throw new Error('会议没有参会者')
      const adapter = createSubagentAdapter({ ctx, agent: exec.agent, signal: exec.signal, log })
      if (!adapter.available()) throw new Error('当前环境没有可用的子智能体服务或父智能体，无法开会')
      const meeting = await runMeeting({
        home,
        state,
        adapter,
        topic: args.topic,
        participants: picked.map(employee => ({
          name: employee.name,
          role: employee.role,
          section: employee.section,
          duty: employee.duty,
          provider: employee.model?.provider,
          model: employee.model?.model,
        })),
        rounds: Number.isFinite(args.rounds) ? args.rounds : 1,
        concurrency: Number.isFinite(args.concurrency) ? args.concurrency : Math.min(6, picked.length),
        log,
      })
      return result([
        renderMeeting(meeting),
        '',
        `参会 ${picked.length} 人 · ${meeting.rounds} 轮 · 记录 ${meeting.path}`,
        '下一步：把上面的分歧收敛成决策，再用 virtualcompany_message 通知相关员工。',
      ].join('\n'))
    },
  })

  add({
    name: 'virtualcompany_memory',
    description: 'Long-term memory for the owner and for employees. action=list reads the owner memory (or --scope <role>), action=add appends one entry. Use it for decisions, user preferences and acceptance rules that must survive a new session; it is not a transcript.',
    parameters: {
      project: { type: 'string', required: true, description: 'Project slug.' },
      action: { type: 'string', enum: ['list', 'add'], description: 'list (default) or add.' },
      scope: { type: 'string', description: 'owner (default) or an employee role such as backend.' },
      text: { type: 'string', description: 'Memory text for add. One sentence, concrete.' },
      limit: { type: 'number', description: 'How many recent entries to show, default 20.' },
    },
    async execute(args) {
      const state = await loadProject(home, args.project)
      const scope = args.scope ?? 'owner'
      if ((args.action ?? 'list') === 'add') {
        if (typeof args.text !== 'string' || args.text.trim() === '') throw new Error('add 需要 text')
        const entry = await addMemory(home, state.slug, { scope, text: args.text, from: '负责人' })
        projectLog(home, state.slug, 'memory.add', { scope: entry.scope, chars: entry.text.length })
        return result(`已记下（${entry.scope}）：${entry.text}`)
      }
      const rows = await listMemory(home, state.slug, { scope, limit: args.limit ?? 20 })
      const lines = [`${rows.scope} 记忆 ${rows.count} 条`]
      for (const entry of rows.entries) lines.push(`- ${entry.at} ${entry.text}`)
      if (rows.count === 0) lines.push('（还是空的：把关键决定写进来，下次开工先读）')
      return result(lines.join('\n'))
    },
  })
}
