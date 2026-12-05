/**
 * Project store: one directory per engagement, everything on disk, no database.
 *
 * <home>/projects/<slug>/
 *   project.json          durable state
 *   intake/source.md      normalized input document
 *   intake/brief.md       extracted brief
 *   clarify/questions.md  the one-shot question set + answers
 *   experiments/plan.md   experiment cards with expected outcomes
 *   schedule/schedule.md  human-readable schedule
 *   schedule/schedule.json machine schedule (tasks, recommendations, scores)
 *   scaffold/             generated engineering scaffold (own git repo)
 *   logs/events.jsonl     project-level append-only log
 *   logs/tasks/<id>.jsonl per-task log
 *   logs/runs/<id>.jsonl  per-dispatch-run log
 *   worktrees/<task>      per-task git worktrees
 *   balance-shots/        screenshots for OCR balance reads
 */

import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import nodePath from 'node:path'
import {
  appendJsonl, ensureDir, headings, leadParagraphs, nowIso, readJson, sha1, slugify, table, writeJson, writeFileSafe,
} from './util.js'
import { shortId } from './util.js'

export const PROJECT_FILE = 'project.json'

export function projectDir(home, slug) {
  return nodePath.join(home, 'projects', slug)
}

export async function listProjects(home) {
  const root = nodePath.join(home, 'projects')
  if (!existsSync(root)) return []
  const { readdir } = await import('node:fs/promises')
  const dirs = await readdir(root, { withFileTypes: true })
  const out = []
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const state = await readJson(nodePath.join(root, dir.name, PROJECT_FILE), null)
    if (state !== null) out.push({ slug: dir.name, title: state.title, status: state.status, updatedAt: state.updatedAt })
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

/** Load a project state; throws a model-readable error when it is missing. */
export async function loadProject(home, slug) {
  const state = await readJson(nodePath.join(projectDir(home, slug), PROJECT_FILE), null)
  if (state === null) throw new Error(`project "${slug}" not found under ${nodePath.join(home, 'projects')}`)
  return state
}

export async function saveProject(home, state) {
  state.updatedAt = nowIso()
  await writeJson(nodePath.join(projectDir(home, state.slug), PROJECT_FILE), state)
  return state
}

export function eventLog(home, slug) {
  return nodePath.join(projectDir(home, slug), 'logs', 'events.jsonl')
}

export function taskLog(home, slug, taskId) {
  return nodePath.join(projectDir(home, slug), 'logs', 'tasks', `${taskId}.jsonl`)
}

export function runLog(home, slug, runId) {
  return nodePath.join(projectDir(home, slug), 'logs', 'runs', `${runId}.jsonl`)
}

export function projectLog(home, slug, event, data = {}) {
  appendJsonl(eventLog(home, slug), { event, ...data })
}

/* --------------------------------------------------------------- text input */

const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.text', '.rst', '.json', '.yaml', '.yml', '.csv', '.tsv', '.html', '.htm'])

export async function readSource({ documentPath, text, cwd }) {
  if (typeof text === 'string' && text.trim() !== '') {
    return { text: text.trim(), kind: 'inline', path: null, sha1: sha1(text), chars: text.length }
  }
  if (typeof documentPath !== 'string' || documentPath === '') {
    throw new Error('virtualcompany_intake needs a documentPath or inline text')
  }
  const absolute = nodePath.isAbsolute(documentPath) ? documentPath : nodePath.resolve(cwd, documentPath)
  if (!existsSync(absolute)) throw new Error(`document not found: ${absolute}`)
  const ext = nodePath.extname(absolute).toLowerCase()
  if (!TEXT_EXT.has(ext)) {
    throw new Error(`unsupported document type "${ext}". Convert it to .md/.txt first, or pass its text inline.`)
  }
  const raw = await readFile(absolute, 'utf8')
  return { text: raw.trim(), kind: 'file', path: absolute, sha1: sha1(raw), chars: raw.length }
}

/** Deterministic brief extraction: title, headings, lead, keywords. */
export function buildBrief(text, { title } = {}) {
  const heads = headings(text)
  const resolvedTitle = title ?? heads.find(head => head.level === 1)?.title ?? heads[0]?.title ?? '未命名项目'
  const paragraphs = leadParagraphs(text, 8)
  const summary = paragraphs.slice(0, 4).join(' ')
  const latin = (text.match(/\b[A-Za-z][A-Za-z0-9_.-]{3,}\b/g) ?? [])
    .map(word => word.toLowerCase())
    .filter(word => !STOPWORDS.has(word))
  const cjk = text.match(/[\u4e00-\u9fa5]{2,6}/g) ?? []
  const counts = new Map()
  for (const word of [...latin, ...cjk]) counts.set(word, (counts.get(word) ?? 0) + 1)
  const keywords = [...counts.entries()]
    .filter(([word]) => !STOPWORDS.has(word))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 24)
    .map(([word]) => word)
  return {
    title: resolvedTitle,
    summary,
    headings: heads,
    keywords,
    chars: text.length,
    lines: text.split(/\r?\n/).length,
    hasCompetitorSection: /竞品|competitor|对标|benchmark/i.test(text),
    hasPricingSection: /定价|pricing|价格|付费|收费/i.test(text),
    hasPersonaSection: /用户|user|画像|persona|客户/i.test(text),
    hasTechSection: /技术|架构|tech|stack|实现/i.test(text),
    hasGoalSection: /目标|goal|愿景|vision|需求/i.test(text),
    // Capability-level flags: the text may name no "技术选型" heading yet still
    // demand OCR/TTS/packaging work that must be validated by an experiment.
    hasLocalTech: /本地|离线|OCR|语音|合成|识别|TTS|ASR|听写|拍照|打包|安装包|客户端|桌面/i.test(text),
    hasCorpus: /词库|词表|语料|数据集|题库|许可|版权|授权|来源/i.test(text),
    // 交付物是「能跑的东西」还是「一份文档」：决定排班要不要包含工程实现分块。
    wantsSoftware: /源码|代码仓库|原型|安装包|桌面端|桌面应用|客户端|Electron|Tauri|全本地|离线运行|单机可运行/i.test(text),
  }
}

const STOPWORDS = new Set([
  'this', 'that', 'with', 'from', 'have', 'will', 'your', 'their', 'they', 'them', 'than', 'then',
  'when', 'what', 'which', 'while', 'into', 'over', 'under', 'about', 'also', 'such', 'more', 'most',
  'some', 'only', 'other', 'these', 'those', 'there', 'where', 'been', 'were', 'should', 'could',
  'would', 'must', 'need', 'needs', 'like', 'make', 'made', 'used', 'user', 'users', 'the', 'and',
  'for', 'are', 'but', 'not', 'you', 'all', 'can', 'has', 'was', 'one', 'our', 'out', 'who', 'how',
  '为什么', '什么', '我们', '这个', '那个', '可以', '需要', '一个', '以及', '或者', '因为', '所以',
  '如果', '但是', '然后', '现在', '已经', '进行', '通过', '对于', '没有', '就是', '还是', '这种',
])

/* ------------------------------------------------------------------- create */

export async function createProject({ home, cwd, title, text, documentPath, source }) {
  const brief = buildBrief(text, { title })
  const base = slugify(brief.title, 'project')
  let slug = base
  let counter = 2
  while (existsSync(projectDir(home, slug))) {
    slug = `${base}-${counter}`
    counter += 1
  }
  const dir = await ensureDir(projectDir(home, slug))
  const sourceText = source?.text ?? text
  await ensureDir(nodePath.join(dir, 'intake'))
  await writeFileSafe(nodePath.join(dir, 'intake', 'source.md'), `${sourceText}\n`)
  await writeFileSafe(nodePath.join(dir, 'intake', 'brief.md'), [
    `# ${brief.title}`, '', '## 摘要', '', brief.summary === '' ? '（原文无摘要段落）' : brief.summary, '',
    '## 文档结构', '', ...(brief.headings.length === 0 ? ['（无标题结构）'] : brief.headings.map(head => `${'  '.repeat(Math.max(0, head.level - 1))}- ${head.title}`)),
    '', '## 关键词', '', brief.keywords.join(' · '), '',
    '## 输入', '', `- 来源：${source?.path ?? 'inline text'}`, `- 字符数：${source?.chars ?? text.length}`, `- sha1：${source?.sha1 ?? sha1(text)}`,
  ].join('\n'))

  const state = {
    version: 1,
    slug,
    id: shortId('proj'),
    title: brief.title,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    status: 'intake',
    source: {
      kind: source?.kind ?? 'inline',
      path: source?.path ?? null,
      sha1: source?.sha1 ?? sha1(text),
      chars: source?.chars ?? text.length,
    },
    brief,
    clarifications: { questions: [], answers: {}, completedAt: null, skipped: false },
    experiments: [],
    schedule: null,
    scaffold: null,
    runs: [],
    checkpoint: null,
  }
  await saveProject(home, state)
  projectLog(home, slug, 'project.created', { title: state.title, chars: state.brief.chars })
  return { state, dir }
}

export function projectSummary(state) {
  const schedule = state.schedule
  const done = schedule === null ? 0 : schedule.tasks.filter(task => task.status === 'done').length
  const total = schedule === null ? 0 : schedule.tasks.length
  return table(['field', 'value'], [
    ['project', `${state.title} (${state.slug})`],
    ['status', state.status],
    ['source', `${state.source.kind} · ${state.brief.chars} chars · ${state.brief.keywords.length} keywords`],
    ['clarifications', state.clarifications.completedAt === null ? 'open' : `${Object.keys(state.clarifications.answers).length} answered`],
    ['experiments', String(state.experiments.length)],
    ['tasks', schedule === null ? 'not scheduled' : `${done}/${total} done`],
    ['scaffold', state.scaffold?.readyAt ?? 'not generated'],
  ])
}

/** Ensure the project directory skeleton exists (idempotent). */
export async function ensureProjectDirs(home, slug) {
  const dir = projectDir(home, slug)
  for (const child of ['intake', 'clarify', 'experiments', 'schedule', 'logs/tasks', 'logs/runs', 'worktrees', 'balance-shots']) {
    await ensureDir(nodePath.join(dir, child))
  }
  return dir
}

/** Copy a user-provided screenshot into the project's OCR inbox. */
export async function checkInScreenshot(home, slug, provider, filePath) {
  const dir = nodePath.join(projectDir(home, slug), 'balance-shots')
  await ensureDir(dir)
  const ext = nodePath.extname(filePath).toLowerCase() || '.png'
  const target = nodePath.join(dir, `${provider}${ext}`)
  await copyFile(filePath, target)
  return target
}
