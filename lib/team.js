/**
 * 常驻公司：员工花名册。
 *
 * 每个虚拟公司有一份持久花名册（<home>/state/team.json）：
 * - 常驻式智能体（resident）：有自己的板块、固定模型、可持久记忆；
 * - 临时工（temporary）：随任务而建，不保留记忆，任务结束后从花名册视图消失。
 *
 * 记忆以 Markdown 存于项目目录 memory/，可由 dsh-mnemon 的文档记忆后续导入，
 * 本模块不直接调用 mnemon 的内部服务，避免和它的存储策略耦合。
 */
import { exists, readJson, writeJson, nowIso } from './util.js'
import { projectDir, projectLog } from './project.js'

/** 常驻角色模板：按领域给固定板块与默认模型偏好。 */
/** 任务里的通用角色名映射到常驻员工。 */
export const ROLE_ALIASES = {
  analyst: 'researcher',
  engineer: 'backend',
  architect: 'tech-lead',
  designer: 'designer',
  writer: 'docs',
  tester: 'qa',
}

export const RESIDENT_TEMPLATES = [
  { role: "planner", name: "决策·产品负责人", section: "决策", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "理解目标、拆解任务、在 checkpoint 复盘分块进度与余额" },
  { role: "pmo", name: "决策·项目经理", section: "决策", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "排期、依赖与期限管理，盯逾期与阻塞" },
  { role: "finance", name: "决策·成本管理员", section: "决策", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "跟踪每周配额、模型单价与余额，否决超支排班" },
  { role: "researcher", name: "情报·首席分析师", section: "情报", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "市场与竞品事实收集，标注来源与日期" },
  { role: "competitor", name: "情报·竞品分析师", section: "情报", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "逐家竞品功能/定价/渠道事实卡" },
  { role: "user-research", name: "情报·用户研究员", section: "情报", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "用户访谈、场景与痛点证据" },
  { role: "product", name: "产品·需求分析师", section: "产品", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "需求边界、验收标准与优先级" },
  { role: "designer", name: "产品·交互设计师", section: "产品", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "流程图、交互稿与状态设计" },
  { role: "visual", name: "产品·视觉设计师", section: "产品", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "视觉语言、组件与可用性检查" },
  { role: "tech-lead", name: "工程·技术负责人", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "架构取舍、接口契约与技术风险" },
  { role: "backend", name: "工程·后端工程师", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "脚手架、数据管线、本地能力接入与打包" },
  { role: "frontend", name: "工程·前端工程师", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "界面实现、状态管理与跨端适配" },
  { role: "data", name: "工程·数据工程师", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "数据模型、迁移、内置词典与导入导出" },
  { role: "algo", name: "工程·算法工程师", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "间隔重复、推荐与调度算法" },
  { role: "qa", name: "工程·测试工程师", section: "工程", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "用例、回归、边界与性能检查" },
  { role: "reviewer", name: "质量·评审员", section: "质量", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "按验收标准独立复核，给结论与证据" },
  { role: "security", name: "质量·安全审计", section: "质量", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "权限、依赖与数据安全审查" },
  { role: "ops", name: "交付·运营", section: "交付", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "日志、回归、发布清单与用户可见交付物" },
  { role: "docs", name: "交付·文档工程师", section: "交付", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "README、使用手册与变更说明" },
  { role: "release", name: "交付·发布经理", section: "交付", model: { provider: 'deepseek', model: "deepseek-flash" }, duty: "版本号、打包、回滚预案与上线检查" },
]

/** 兼容不同批次的排班结构：任务或 schedule.tasks。 */
export function tasksOf(state) {
  return state?.schedule?.tasks ?? state?.tasks ?? []
}

function teamPath(home) {
  return `${home}/state/team.json`
}

export async function loadTeam(home) {
  const file = teamPath(home)
  if (!(await exists(file))) return { version: 1, companies: {} }
  try {
    const value = await readJson(file)
    if (!value || typeof value !== 'object' || typeof value.companies !== 'object') return { version: 1, companies: {} }
    return value
  } catch {
    return { version: 1, companies: {} }
  }
}

export async function saveTeam(home, team) {
  team.updatedAt = nowIso()
  await writeJson(teamPath(home), team)
}

/** 从排班表推导每个角色的模型：取该角色任务里 chosen 出现最多者。 */
function roleModels(state) {
  const counts = new Map()
  for (const task of tasksOf(state)) {
    const chosen = task?.chosen
    if (!chosen || !task.role) continue
    const key = `${task.role}|${chosen.provider}|${chosen.model}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const best = new Map()
  for (const [key, count] of counts) {
    const [role, provider, model] = key.split('|')
    const current = best.get(role)
    if (!current || count > current.count) best.set(role, { count, provider, model })
  }
  return best
}

/** 旧版 5 人花名册的默认名字，升级时只改这些，不动用户自己起的名字。 */
const LEGACY_NAMES = new Set(['产品负责人', '调研员', '工程师', '评审员', '运营'])

/** 把旧花名册补齐成 20 人：改名、补缺、修掉明显不匹配的 provider/model 组合。 */
function upgradeResidents(existing) {
  const byRole = new Map(existing.map((employee) => [employee.role, employee]))
  const used = new Set(existing.map((employee) => employee.id))
  const fallbackModel = existing.find((employee) => employee.model?.provider === 'deepseek')?.model ?? null
  for (const tpl of RESIDENT_TEMPLATES) {
    const found = byRole.get(tpl.role)
    if (found) {
      if (LEGACY_NAMES.has(found.name)) found.name = tpl.name
      if (!found.section) found.section = tpl.section
      if (!found.duty) found.duty = tpl.duty
      const provider = found.model?.provider
      const model = found.model?.model ?? ''
      // 提供方与模型名明显不搭（例如 bailian 配 deepseek-*）时保留模型名、换回 deepseek。
      if (provider === 'bailian' && model.startsWith('deepseek')) found.model = { provider: 'deepseek', model }
      continue
    }
    let id = `emp-${tpl.role}-${existing.length + 1}`
    while (used.has(id)) id += 'x'
    used.add(id)
    existing.push({
      id,
      name: tpl.name,
      role: tpl.role,
      section: tpl.section,
      duty: tpl.duty,
      kind: 'resident',
      model: fallbackModel ? { ...fallbackModel } : { ...tpl.model },
      memory: [],
      domainVisible: false,
      createdAt: nowIso(),
    })
  }
  return existing
}

/** 为一家公司播种常驻员工；已存在则补齐到最新模板。 */
export function seedResidents(team, slug, state) {
  const models = roleModels(state)
  const company = team.companies[slug]
  const existing = company?.employees
  if (Array.isArray(existing) && existing.length > 0) {
    if (existing.length < RESIDENT_TEMPLATES.length) upgradeResidents(existing)
    return existing
  }
  const employees = RESIDENT_TEMPLATES.map((tpl, index) => {
    const found = models.get(tpl.role)
    return {
      id: `emp-${tpl.role}-${index + 1}`,
      name: tpl.name,
      role: tpl.role,
      section: tpl.section,
      duty: tpl.duty,
      kind: 'resident',
      model: found ? { provider: found.provider, model: found.model } : { ...tpl.model },
      memory: [],
      domainVisible: false,
      createdAt: nowIso(),
    }
  })
  team.companies[slug] = { slug, employees, updatedAt: nowIso() }
  return employees
}

/** 由排班表推导临时工：每个未完成任务一名，无记忆、不落盘。 */
export function temporaryWorkers(state, employees) {
  const residents = (employees ?? []).filter((e) => e.kind === 'resident')
  return tasksOf(state)
    .filter((task) => task.status === 'running' || task.status === 'pending' || task.status === 'blocked' || task.status === 'failed')
    .map((task) => ({
      id: `tmp-${task.id}`,
      taskId: task.id,
      name: `临时工 ${task.id}`,
      role: task.role,
      section: task.blockId ?? '任务',
      kind: 'temporary',
      status: task.status,
      model: task.chosen ? { provider: task.chosen.provider, model: task.chosen.model } : null,
      memory: [],
      duty: task.title,
    }))
    .slice(0, 128 - residents.length)
}

/** 常驻员工的记忆：<project>/memory/<employeeId>.md。 */
export async function appendMemory(projectDir, employeeId, note, meta = {}) {
  const file = `${projectDir}/memory/${employeeId}.md`
  const line = `\n## ${nowIso()} · ${meta.taskId ?? '对话'}\n\n${String(note).trim()}\n`
  const { appendFile, mkdir } = await import('node:fs/promises')
  await mkdir(`${projectDir}/memory`, { recursive: true })
  await appendFile(file, line, 'utf8')
  return file
}

/** 让某位常驻员工“记得”这次交流：写入记忆文件并记事件。 */
export async function rememberFor(home, slug, projectDir, employeeId, note) {
  const file = await appendMemory(projectDir, employeeId, note)
  await projectLog(home, slug, 'team.remember', { employeeId, file })
  return file
}

/** 最近一条任务日志，用于“同领域可见”面板展示其他临时工在干什么。 */
export async function recentCommands(home, slug, limit = 20) {
  const { readFile } = await import('node:fs/promises')
  const { taskLog } = await import('./project.js')
  const items = []
  // 事件流里没有任务清单，用 taskLog 读取最近若干任务文件。
  const dir = `${projectDir(home, slug)}/logs/tasks`
  let names = []
  try {
    const { readdir } = await import('node:fs/promises')
    names = (await readdir(dir)).filter((name) => name.endsWith('.jsonl')).slice(-limit)
  } catch {
    return items
  }
  for (const name of names) {
    try {
      const text = await readFile(`${dir}/${name}`, 'utf8')
      const lines = text.trim().split('\n').slice(-3)
      for (const line of lines) {
        try {
          const entry = JSON.parse(line)
          const taskId = name.replace(/\.jsonl$/, '')
          items.push({ task: taskId, taskId, ...entry })
        } catch {
          // 单行损坏时跳过
        }
      }
    } catch {
      // 文件在读取时被清理
    }
  }
  return items.slice(-limit)
}
