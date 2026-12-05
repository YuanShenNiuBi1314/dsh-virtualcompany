/**
 * Deterministic planning: clarification question set, experiment cards, and the
 * schedule (blocks → tasks → model recommendations).
 *
 * Everything here is pure data + local arithmetic. No model is called to decide
 * which model to use — the user's rule is a local weighted score:
 *   recommendation rank 0.4 · balance band 0.3 · cost band 0.3
 */

import { shortId, nowIso, rankScore, table } from './util.js'
import { recommendModels, DEFAULT_WEIGHTS } from './scoring.js'

/* --------------------------------------------------------- clarifications */

/**
 * All implicit questions, asked once, before continuous development is allowed.
 * Conditional questions are included when the brief hints at that area.
 */
export function questionSet(brief) {
  const questions = [
    { id: 'goal', question: '这个项目最终要交付什么？一句话成功标准是什么？', why: '没有验收标准，后面所有任务都无法判定完成。', default: '一份可执行的调研+方案文档，通过团队评审' },
    { id: 'audience', question: '目标用户/客户是谁？他们现在用什么替代方案？', why: '决定调研对象和问题点的取舍。', default: '文档中所描述用户' },
    { id: 'scope', question: '本期明确不做什么？（范围外清单）', why: '防止排班无限膨胀，锁定第一版边界。', default: '不做真实上线，只交付方案与原型' },
    { id: 'competitors', question: '竞品名单：请给 3–7 个必须覆盖的名字，或允许我们自行调研。', why: '竞品调研是核心分块，需要明确的覆盖范围。', default: '允许团队自行确定 5 个直接竞品' },
    { id: 'deliverables', question: '交付物形态与格式？（报告/PRD/原型/代码仓库/演示）', why: '决定最后的集成任务和验收口径。', default: 'Markdown 报告 + 可选原型' },
    { id: 'constraints', question: '技术或合规约束？（必须用的栈、必须避开的依赖、数据合规要求）', why: '工程脚手架和任务分配必须遵守的硬约束。', default: '无特殊约束，优先简单可维护' },
    { id: 'budget', question: '预算与时间上限？（总 token 预算、截止时间、可接受的模型单价区间）', why: '排班与模型选择直接由预算和余额决定。', default: '以现有额度为准，不设硬性截止' },
    { id: 'quality', question: '质量门槛：哪些结论必须交叉验证？哪些可以快速给方向？', why: '决定 reviewer 任务的密度和实验数量。', default: '关键数字与竞品定价必须双来源验证' },
  ]
  if (brief.hasPricingSection || brief.hasCompetitorSection) {
    questions.push({ id: 'pricing', question: '定价对比的口径？（按席位/按量/按调用次数，是否含税）', why: '定价矩阵不统一口径会得出错误结论。', default: '统一折算为每席位每月人民币，含税' })
  }
  if (brief.hasTechSection) {
    questions.push({ id: 'stack', question: '目标技术栈与部署环境？（语言、框架、托管方式）', why: '脚手架任务需要具体栈信息，否则只能给通用骨架。', default: 'TypeScript + Node.js，本地可运行' })
  }
  if (brief.hasPersonaSection) {
    questions.push({ id: 'persona', question: '是否有真实用户访谈材料可以引用？', why: '有材料时画像任务应基于证据而不是猜测。', default: '没有，基于公开评论推断并标注置信度' })
  }
  questions.push({ id: 'risk', question: '最担心的三个风险是什么？', why: '风险会转成实验卡与监控项。', default: '结论不可信、成本超支、交付延期' })
  questions.push({ id: 'continuous', question: '是否授权进入连续开发模式（自动推进 + 大节点汇报）？', why: '未授权时每一步都需要人工确认。', default: '否，先出计划再确认' })
  return questions
}

export function answerTemplate(questions, answers = {}) {
  const merged = {}
  for (const item of questions) merged[item.id] = answers[item.id] ?? item.default
  return merged
}

/* ------------------------------------------------------------- experiments */

const EXPERIMENT_TEMPLATES = [
  {
    id: 'EXP-01',
    when: brief => brief.hasCompetitorSection || brief.hasPricingSection,
    question: '竞品定价与功能差异是否足以支撑一个明确的差异化定位？',
    hypothesis: '至少存在一个「高需求 + 竞品弱覆盖」的细分场景。',
    method: '取 5 个竞品，按功能矩阵与定价矩阵打分，计算覆盖空白。',
    metric: '空白场景数 ≥ 2，且每个空白有 ≥3 条用户抱怨证据。',
    expected: '预期找到 2–3 个空白场景；若为 0 则定位需要改为「更便宜/更快」而非「功能差异」。',
    cost: '2 个 researcher + 1 个 analyst，约 40k tokens',
  },
  {
    id: 'EXP-02',
    when: () => true,
    question: '目标用户最痛的问题是否与文档作者的假设一致？',
    hypothesis: '文档中的核心假设有 ≥60% 能被公开证据支持。',
    method: '抓取公开评论/论坛/评测，按主题聚类，统计与假设相关的提及。',
    metric: '支持率、反对率、证据条数。',
    expected: '预期支持率 50–70%；低于 40% 时先修正问题定义再继续。',
    cost: '1 个 researcher + 1 个 analyst，约 25k tokens',
  },
  {
    id: 'EXP-03',
    when: brief => brief.hasTechSection || brief.hasLocalTech === true,
    question: '推荐技术方案在目标环境下能否跑通最小闭环？',
    hypothesis: '最小闭环可在 1 天内由 1 个子智能体完成。',
    method: '生成脚手架后跑一次 hello-world 集成测试。',
    metric: '构建成功、测试通过、启动时间 < 5s。',
    expected: '预期一次通过；失败则记录缺失依赖并回退到更简单的栈。',
    cost: '1 个 backend，约 15k tokens',
  },
  {
    id: 'EXP-04',
    when: () => true,
    question: '按当前排班与模型单价，预算能否覆盖全部任务？',
    hypothesis: '总成本 ≤ 预算上限的 70%，留 30% 余量。',
    method: '用 schedule 中的成本估算汇总，对比余额快照。',
    metric: '总成本 / 可用余额。',
    expected: '预期占比 40–60%；超过 80% 时降级模型或砍范围。',
    cost: '纯本地计算，0 token',
  },
  {
    id: 'EXP-05',
    when: brief => brief.hasLocalTech === true,
    question: '本地 OCR / 语音合成 / 打包在目标机器上能否达到可用质量？',
    hypothesis: '专用本地模型（如 PP-OCR、SAPI/Piper）在目标机器上满足质量与体积约束。',
    method: '用真实样例（拍照/录音/安装包）各跑 10 次，记录识别率、时长、体积。',
    metric: 'OCR 词级准确率、TTS 清晰度抽检、安装包体积、冷启动时间。',
    expected: '预期印刷体/清晰书写 OCR ≥95%，安装包 <50MB，冷启动 <5s；不达标则降级方案（换模型或缩功能）。',
    cost: '1 个 backend + 1 个 ops，约 20k tokens',
  },
  {
    id: 'EXP-06',
    when: brief => brief.hasCorpus === true,
    question: '词库/语料能否合法且稳定地随产品分发？',
    hypothesis: '至少一个公开词库的许可允许离线分发。',
    method: '核对许可证、记录来源与版本，抽查 50 条内容质量。',
    metric: '许可结论、来源可追溯率、抽样错误率。',
    expected: '预期 GPL/CC 等可分发来源存在；若全部受限则改为用户自备词库。',
    cost: '1 个 researcher，约 8k tokens',
  },
]

export function experimentCards(brief) {
  return EXPERIMENT_TEMPLATES.filter(template => template.when(brief)).map(template => ({
    id: template.id,
    question: template.question,
    hypothesis: template.hypothesis,
    method: template.method,
    metric: template.metric,
    expected: template.expected,
    cost: template.cost,
    status: 'planned',
  }))
}

export function renderExperiments(cards) {
  return cards.map(card => [
    `### ${card.id} ${card.question}`,
    `- 假设：${card.hypothesis}`,
    `- 方法：${card.method}`,
    `- 判定指标：${card.metric}`,
    `- 预期结果：${card.expected}`,
    `- 成本：${card.cost}`,
  ].join('\n')).join('\n\n')
}

/* ---------------------------------------------------------------- schedule */

const ROLE_TOKENS = {
  planner: 4000, researcher: 7000, analyst: 9000, writer: 12000, designer: 6000,
  frontend: 16000, backend: 16000, data: 9000, reviewer: 6000, ops: 5000,
}

function task(block, index, title, role, { deps = [], acceptance, output, weight = 1 } = {}) {
  const tokens = Math.round((ROLE_TOKENS[role] ?? 8000) * weight)
  return {
    id: `T${String(index).padStart(3, '0')}`,
    block,
    title,
    role,
    deps,
    weight,
    estimatedTokens: tokens,
    // Cost model matches the user rule: input is priced at 80% cache hit / 20% miss.
    usage: { in: Math.round(tokens * 0.7), out: Math.round(tokens * 0.3), cacheHitRate: 0.8 },
    acceptance: acceptance ?? '产出通过 reviewer 检查，结论有来源',
    output: output ?? 'Markdown 小节，含结论、证据、置信度',
    status: 'pending',
    recommendations: [],
    chosen: null,
    assigned: null,
    result: null,
  }
}

/**
 * Build blocks and tasks for a project. Deterministic: same brief → same plan.
 */
export function buildTasks(brief, { competitorCount = 5 } = {}) {
  const uniqueDeps = (...ids) => [...new Set(ids.filter(Boolean))]
  const blocks = []
  const tasks = []
  let index = 0
  const add = (blockId, title, role, options) => {
    index += 1
    const item = task(blockId, index, title, role, options)
    tasks.push(item)
    return item.id
  }

  blocks.push({ id: 'B01', title: '立项与基线', goal: '把文档转成可验收的目标、范围与成功标准' })
  const tBrief = add('B01', '目标与成功标准固化', 'planner', { output: '目标声明 + 验收清单', acceptance: '每个目标有可判定指标' })
  const tScope = add('B01', '范围与边界清单', 'planner', { deps: [tBrief], output: '范围内/范围外清单', acceptance: '范围外条目 ≥3' })

  blocks.push({ id: 'B02', title: '竞品调研', goal: '形成竞品功能、定价、用户口碑的事实矩阵' })
  const competitorTasks = []
  for (let i = 1; i <= competitorCount; i += 1) {
    competitorTasks.push(add('B02', `竞品 ${i} 事实卡（功能/定价/渠道/口碑）`, 'researcher', {
      deps: [tScope],
      output: '一页事实卡，每条事实带来源链接',
      acceptance: '功能与定价均有 ≥1 个来源，日期在 12 个月内',
    }))
  }
  const tMatrix = add('B02', '竞品矩阵与差异化空白综合', 'analyst', {
    deps: competitorTasks,
    output: '功能矩阵 + 定价矩阵 + 空白场景 Top3',
    acceptance: '空白场景均有证据支撑且可行动',
    weight: 1.5,
  })

  blocks.push({ id: 'B03', title: '问题点梳理', goal: '把调研转成按优先级排序的问题清单' })
  const tProblems = add('B03', '问题清单聚类与优先级', 'analyst', {
    deps: [tMatrix],
    output: '问题清单（影响×频率×可解决性打分）',
    acceptance: 'Top10 问题每个都有证据与打分依据',
    weight: 1.5,
  })
  const tHypothesis = add('B03', '关键假设树与验证顺序', 'analyst', {
    deps: [tProblems],
    output: '假设树 + 实验映射表',
    acceptance: '每个高风险假设映射到一个实验',
  })

  blocks.push({ id: 'B04', title: '实验设计与验证', goal: '对不确定项设计实验并写清预期' })
  const tExpPlan = add('B04', '实验卡设计与预期结果', 'planner', {
    deps: [tHypothesis],
    output: '实验卡（问题/假设/方法/指标/预期/成本）',
    acceptance: '每个实验都有可判定指标与预期结果',
  })
  const tExpRun = add('B04', '实验执行与结果记录', 'researcher', {
    deps: [tExpPlan],
    output: '实验结果 + 与预期的偏差说明',
    acceptance: '偏差均有解释，无「结论待定」',
    weight: 1.5,
  })

  blocks.push({ id: 'B05', title: '方案与交付物', goal: '产出可评审的方案与原型' })
  const tSolution = add('B05', '定位与方案设计', 'designer', {
    deps: [tExpRun],
    output: '定位声明 + 方案草图',
    acceptance: '方案回应 Top3 问题',
  })
  const tDoc = add('B05', '调研报告/PRD 成稿', 'writer', {
    deps: [tSolution],
    output: '完整交付文档',
    acceptance: '结构完整，结论可追溯到证据',
    weight: 1.5,
  })
  if (brief.hasTechSection) {
    add('B05', '最小原型（脚手架 + 关键路径）', 'frontend', {
      deps: [tSolution],
      output: '可运行原型 + 启动说明',
      acceptance: '一条命令启动，关键路径可点通',
      weight: 1.5,
    })
  }

  // 「交付可运行软件」的项目需要真正的实现分块；只出文档的项目不生成。
  let tShip = tDoc
  if (brief.wantsSoftware) {
    blocks.push({ id: 'B05b', title: '工程实现', goal: '把方案落成可运行的离线应用并通过冒烟验证' })
    const tSkeleton = add('B05b', '应用骨架与数据管线', 'backend', {
      deps: [tSolution],
      output: '可启动的应用骨架 + SQLite 模型 + 内置词库导入脚本',
      acceptance: '冷启动可运行，词库导入后有可查询的词条',
      weight: 1.5,
    })
    const tTts = add('B05b', '本地语音合成接入', 'backend', {
      deps: [tSkeleton],
      output: '离线 TTS 模块 + 发音缓存 + 播放接口',
      acceptance: '断网状态可朗读单词与例句，音素缓存命中',
    })
    const tOcr = add('B05b', '本地 OCR 生词录入', 'backend', {
      deps: [tSkeleton],
      output: '离线 OCR 模块 + 书页截图→词条清洗管线 + 人工确认界面接口',
      acceptance: '真实书页截图抽样识别率达标，误识别可逐条修正',
    })
    const tUi = add('B05b', '背诵界面与间隔重复算法', 'frontend', {
      deps: [tSkeleton],
      output: '新词/复习队列 + 三档反馈 + 每日进度页',
      acceptance: '完成一次完整背诵流程，SRS 间隔按反馈变化',
      weight: 1.5,
    })
    tShip = add('B05b', '打包与端到端冒烟', 'ops', {
      deps: [tTts, tOcr, tUi],
      output: '可安装包 + 断网冒烟脚本与结果记录',
      acceptance: '断网安装启动，完成一次背诵与一次 OCR 录入',
      weight: 1.5,
    })
  }

  blocks.push({ id: 'B06', title: '评审与收口', goal: '交叉验证、成本复盘、进入下一轮决策' })
  const tReview = add('B06', '全量结论交叉评审', 'reviewer', {
    deps: uniqueDeps(tDoc, tShip),
    output: '评审意见 + 修正清单',
    acceptance: '关键数字双来源，冲突已标注',
  })
  const tRetro = add('B06', '成本与进度复盘', 'ops', {
    deps: [tReview],
    output: '成本拆解 + 偏差分析',
    acceptance: '每个分块的成本与预算有对比',
  })

  return { blocks, tasks }
}

/** Topological waves: tasks whose deps are all in earlier waves. */
export function computeWaves(tasks) {
  const byId = new Map(tasks.map(item => [item.id, item]))
  const level = new Map()
  const visiting = new Set()
  const resolve = id => {
    if (level.has(id)) return level.get(id)
    if (visiting.has(id)) throw new Error(`dependency cycle at ${id}`)
    visiting.add(id)
    const item = byId.get(id)
    if (item === undefined) throw new Error(`unknown dependency ${id}`)
    const value = item.deps.length === 0 ? 0 : 1 + Math.max(...item.deps.map(resolve))
    visiting.delete(id)
    level.set(id, value)
    return value
  }
  for (const item of tasks) resolve(item.id)
  const waves = []
  for (const [id, depth] of [...level.entries()].sort((a, b) => a[1] - b[1])) {
    waves[depth] = waves[depth] ?? []
    waves[depth].push(id)
  }
  return waves.filter(Boolean)
}

/**
 * Attach model recommendations to every task using the local scoring rule.
 * @param {{tasks:any[], catalog:any, snapshot:any, weights?:any}} options
 */
export function attachRecommendations({ tasks, catalog, snapshot, weights = DEFAULT_WEIGHTS }) {
  const list = snapshot?.providers ?? []
  const withKey = list.filter(provider => provider.hasKey !== false)
  const chosen = withKey.length > 0 ? withKey : list
  const providers = Object.fromEntries(chosen.map(provider => [provider.id, provider]))
  const balances = snapshot?.balances ?? {}
  for (const item of tasks) {
    const result = recommendModels({ task: item, models: catalog.models, providers, balances, weights, fx: catalog.fx })
    item.recommendations = result.recommendations
    item.chosen = result.chosen
    item.note = result.note
  }
  return tasks
}

export function buildSchedule({ brief, catalog, snapshot, weights = DEFAULT_WEIGHTS, competitorCount = 5 }) {
  const { blocks, tasks } = buildTasks(brief, { competitorCount })
  const waves = computeWaves(tasks)
  attachRecommendations({ tasks, catalog, snapshot, weights })
  const totalTokens = tasks.reduce((sum, item) => sum + item.estimatedTokens, 0)
  const totalCostCny = tasks.reduce((sum, item) => {
    const chosen = item.recommendations.find(rec => rec.model === item.chosen?.model && rec.provider === item.chosen?.provider)
    return sum + (chosen?.costCny ?? 0)
  }, 0)
  return {
    id: shortId('sched'),
    createdAt: nowIso(),
    blocks,
    tasks,
    waves,
    totals: { tasks: tasks.length, tokens: totalTokens, costCny: Math.round(totalCostCny * 100) / 100, maxParallel: Math.max(...waves.map(wave => wave.length)) },
    weights,
  }
}

export function renderSchedule(schedule) {
  const lines = []
  lines.push(`# 排班表 ${schedule.id}`)
  lines.push('')
  lines.push(`任务 ${schedule.totals.tasks} 个 · 估算 ${schedule.totals.tokens.toLocaleString()} tokens · 估算成本 ¥${schedule.totals.costCny} · 最大并行 ${schedule.totals.maxParallel}`)
  lines.push('')
  for (const block of schedule.blocks) {
    lines.push(`## ${block.id} ${block.title}`)
    lines.push(`> ${block.goal}`)
    lines.push('')
    const rows = schedule.tasks.filter(item => item.block === block.id).map(item => [
      item.id,
      item.title,
      item.role,
      item.deps.join(',') || '—',
      item.recommendations.map(rec => `${rec.model}(r${rec.breakdown.rank}/b${rec.breakdown.balance}/c${rec.breakdown.cost}=${rec.score})`).join('<br>'),
      item.chosen === null ? '—' : `${item.chosen.provider}/${item.chosen.model}`,
      String(item.estimatedTokens),
      item.status,
    ])
    lines.push(table(['id', '任务', '角色', '依赖', '候选（推荐/余额/费用=总分）', '选定', 'tokens', '状态'], rows))
    lines.push('')
  }
  lines.push('## 并行波次')
  lines.push('')
  schedule.waves.forEach((wave, depth) => {
    lines.push(`- 第 ${depth + 1} 波（${wave.length} 个）：${wave.join(' ')}`)
  })
  return lines.join('\n')
}
