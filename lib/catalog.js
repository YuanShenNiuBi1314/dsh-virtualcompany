/**
 * Provider + model catalog.
 *
 * This file is the single source of truth for: which providers Virtual Company
 * knows, how to read their balance, what models they route, what each model can
 * do (capabilities), how strong it is per role, and what it costs.
 *
 * Prices are list prices per 1M tokens, in the provider's billing currency,
 * captured on PRICING_AS_OF. They are intentionally approximate: the cost axis
 * of the scheduler only compares candidates for the same task, and every value
 * can be overridden in the plugin config (`providers`, `models`). Validate
 * before you trust a cost ordering across a price change.
 */

export const PRICING_AS_OF = '2026-11-01'

export const FX_TO_CNY = { CNY: 1, USD: 7.1 }

export const DEFAULT_PROVIDERS = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek 开放平台',
    baseUrl: 'https://api.deepseek.com',
    region: 'cn',
    currency: 'CNY',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    apiKeyConfig: 'providers.deepseek.apiKey',
    capabilities: ['text', 'tool_call', 'reasoning', 'json', 'code', 'long_context'],
    balance: {
      kind: 'api',
      // GET /user/balance → { is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }
      request: { method: 'GET', url: 'https://api.deepseek.com/user/balance' },
      unit: 'currency',
    },
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱 BigModel（GLM）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    region: 'cn',
    currency: 'CNY',
    apiKeyEnv: 'ZHIPU_API_KEY',
    apiKeyConfig: 'providers.zhipu.apiKey',
    capabilities: ['text', 'tool_call', 'reasoning', 'json', 'code', 'vision', 'long_context'],
    balance: {
      kind: 'ocr',
      // GLM 的余额只能从控制台看：资源包 / coding plan 的额度接口本期不做兼容，
      // 统一用浏览器截图 + 本地 OCR（qwen3-vl）读数。
      ocrUrl: 'https://bigmodel.cn/usercenter/finance/overview',
      ocrUrlAlternatives: [
        'https://bigmodel.cn/usercenter/proj-mgmt/usage',
        'https://open.bigmodel.cn/usercenter/finance/overview',
      ],
      unit: 'currency',
    },
    models: ['glm-4.6', 'glm-4.5', 'glm-4.5-air', 'glm-4.5v'],
  },
  bailian: {
    id: 'bailian',
    label: '阿里云百炼（DashScope）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    region: 'cn',
    currency: 'CNY',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    apiKeyConfig: 'providers.bailian.apiKey',
    capabilities: ['text', 'tool_call', 'reasoning', 'json', 'code', 'vision', 'long_context'],
    balance: {
      kind: 'ocr',
      // DashScope exposes no balance API. The Alibaba Cloud BSS API can read the
      // account balance but needs an AccessKey pair, not the DashScope key, so
      // the default route is the console screenshot + local OCR model.
      ocrUrl: 'https://bailian.console.aliyun.com/?tab=model#/efm/overview',
      ocrUrlAlternatives: [
        'https://usercenter2.aliyun.com/finance/expense/overview',
        'https://bailian.console.aliyun.com/?tab=model#/efm/overview',
      ],
      unit: 'currency',
    },
    models: ['qwen3-max', 'qwen3-coder-plus', 'qwen-plus', 'qwen-vl-max'],
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax 开放平台（按量）',
    baseUrl: 'https://api.minimaxi.com',
    region: 'cn',
    currency: 'CNY',
    apiKeyEnv: 'MINIMAX_API_KEY',
    apiKeyConfig: 'providers.minimax.apiKey',
    capabilities: ['text', 'tool_call', 'reasoning', 'json', 'code', 'vision', 'long_context'],
    balance: {
      kind: 'api',
      // Ordinary PAYG key: account wallet. `sk-api-` keys read this;
      // subscription keys read token_plan/remains instead.
      request: { method: 'GET', url: 'https://api.minimaxi.com/account/query_balance' },
      urlAlternatives: [
        'https://api.minimaxi.com/v1/account/query_balance',
        'https://api.minimax.chat/account/query_balance',
      ],
      unit: 'currency',
    },
    models: ['MiniMax-M2', 'MiniMax-Text-01', 'MiniMax-VL-01'],
  },
  'minimax-plan': {
    id: 'minimax-plan',
    label: 'MiniMax Code / Token Plan（订阅额度）',
    baseUrl: 'https://api.minimaxi.com',
    region: 'cn',
    currency: 'CNY',
    apiKeyEnv: 'MINIMAX_PLAN_API_KEY',
    apiKeyConfig: 'providers.minimaxPlan.apiKey',
    capabilities: ['text', 'tool_call', 'reasoning', 'json', 'code', 'vision', 'long_context'],
    quotaWindows: { short: 5 * 60 * 60 * 1000, long: 7 * 24 * 60 * 60 * 1000 },
    balance: {
      kind: 'api',
      request: { method: 'GET', url: 'https://api.minimaxi.com/v1/token_plan/remains' },
      urlAlternatives: [
        'https://api.minimaxi.com/v1/coding_plan/remains',
        'https://www.minimax.io/v1/token_plan/remains',
      ],
      // The response carries per-model buckets, each with an interval (5h)
      // window and a weekly window. Parsing is tolerant: any numeric
      // remaining/total pair is folded into the quota view.
      unit: 'quota',
    },
    models: ['MiniMax-M2', 'MiniMax-Text-01', 'MiniMax-VL-01'],
  },
}

/** Capability vocabulary. A task states the capabilities it cannot do without. */
export const CAPABILITIES = [
  'text', 'tool_call', 'reasoning', 'json', 'code',
  'vision', 'audio', 'long_context', 'web',
]

/**
 * Role vocabulary. `strengths` is 0..1; the scheduler ranks models per role and
 * keeps the top three as the task's recommendations.
 */
export const ROLES = {
  planner: '规划与拆解',
  researcher: '调研与取证',
  analyst: '分析与建模',
  writer: '写作与文档',
  designer: '产品/视觉设计',
  frontend: '前端实现',
  backend: '后端实现',
  data: '数据工程',
  reviewer: '评审与质检',
  ops: '部署与运维',
}

/** @type {Array<object>} */
export const DEFAULT_MODELS = [
  {
    id: 'deepseek-chat',
    provider: 'deepseek',
    label: 'DeepSeek Chat（V3.x）',
    currency: 'USD',
    price: { in: 0.28, out: 0.42, cacheIn: 0.028 },
    caps: ['text', 'tool_call', 'json', 'code', 'long_context'],
    context: 128000,
    strengths: { planner: 0.82, researcher: 0.86, analyst: 0.86, writer: 0.9, designer: 0.62, frontend: 0.78, backend: 0.86, data: 0.84, reviewer: 0.84, ops: 0.78 },
  },
  {
    id: 'deepseek-reasoner',
    provider: 'deepseek',
    label: 'DeepSeek Reasoner（思考模式）',
    currency: 'USD',
    price: { in: 0.28, out: 0.42, cacheIn: 0.028 },
    caps: ['text', 'reasoning', 'json', 'code', 'long_context'],
    context: 128000,
    strengths: { planner: 0.9, researcher: 0.8, analyst: 0.92, writer: 0.78, designer: 0.55, frontend: 0.7, backend: 0.82, data: 0.86, reviewer: 0.9, ops: 0.7 },
  },
  {
    id: 'glm-4.6',
    provider: 'zhipu',
    label: 'GLM-4.6',
    currency: 'CNY',
    price: { in: 4, out: 16, cacheIn: 1 },
    caps: ['text', 'tool_call', 'reasoning', 'json', 'code', 'long_context'],
    context: 200000,
    strengths: { planner: 0.84, researcher: 0.78, analyst: 0.8, writer: 0.82, designer: 0.7, frontend: 0.86, backend: 0.88, data: 0.8, reviewer: 0.8, ops: 0.78 },
  },
  {
    id: 'glm-4.5',
    provider: 'zhipu',
    label: 'GLM-4.5',
    currency: 'CNY',
    price: { in: 2, out: 8, cacheIn: 0.5 },
    caps: ['text', 'tool_call', 'reasoning', 'json', 'code', 'long_context'],
    context: 128000,
    strengths: { planner: 0.78, researcher: 0.74, analyst: 0.76, writer: 0.78, designer: 0.64, frontend: 0.8, backend: 0.82, data: 0.74, reviewer: 0.74, ops: 0.72 },
  },
  {
    id: 'glm-4.5-air',
    provider: 'zhipu',
    label: 'GLM-4.5-Air',
    currency: 'CNY',
    price: { in: 0.8, out: 2, cacheIn: 0.2 },
    caps: ['text', 'tool_call', 'json', 'code', 'long_context'],
    context: 128000,
    strengths: { planner: 0.6, researcher: 0.66, analyst: 0.62, writer: 0.7, designer: 0.5, frontend: 0.68, backend: 0.68, data: 0.64, reviewer: 0.6, ops: 0.64 },
  },
  {
    id: 'glm-4.5v',
    provider: 'zhipu',
    label: 'GLM-4.5V（视觉）',
    currency: 'CNY',
    price: { in: 4, out: 12, cacheIn: 1 },
    caps: ['text', 'vision', 'tool_call', 'json', 'code'],
    context: 64000,
    strengths: { planner: 0.5, researcher: 0.62, analyst: 0.58, writer: 0.5, designer: 0.86, frontend: 0.76, backend: 0.5, data: 0.5, reviewer: 0.62, ops: 0.4 },
  },
  {
    id: 'qwen3-max',
    provider: 'bailian',
    label: 'Qwen3-Max',
    currency: 'CNY',
    price: { in: 6, out: 24, cacheIn: 1.2 },
    caps: ['text', 'tool_call', 'reasoning', 'json', 'code', 'long_context'],
    context: 256000,
    strengths: { planner: 0.86, researcher: 0.82, analyst: 0.86, writer: 0.86, designer: 0.66, frontend: 0.84, backend: 0.86, data: 0.84, reviewer: 0.84, ops: 0.8 },
  },
  {
    id: 'qwen3-coder-plus',
    provider: 'bailian',
    label: 'Qwen3-Coder-Plus',
    currency: 'CNY',
    price: { in: 4, out: 16, cacheIn: 0.8 },
    caps: ['text', 'tool_call', 'json', 'code', 'long_context', 'reasoning'],
    context: 256000,
    strengths: { planner: 0.7, researcher: 0.6, analyst: 0.7, writer: 0.62, designer: 0.58, frontend: 0.9, backend: 0.9, data: 0.82, reviewer: 0.76, ops: 0.74 },
  },
  {
    id: 'qwen-plus',
    provider: 'bailian',
    label: 'Qwen-Plus',
    currency: 'CNY',
    price: { in: 0.8, out: 2, cacheIn: 0.16 },
    caps: ['text', 'tool_call', 'json', 'code', 'long_context'],
    context: 128000,
    strengths: { planner: 0.62, researcher: 0.68, analyst: 0.66, writer: 0.72, designer: 0.5, frontend: 0.66, backend: 0.68, data: 0.66, reviewer: 0.6, ops: 0.62 },
  },
  {
    id: 'qwen-vl-max',
    provider: 'bailian',
    label: 'Qwen-VL-Max（视觉）',
    currency: 'CNY',
    price: { in: 3, out: 9, cacheIn: 0.6 },
    caps: ['text', 'vision', 'tool_call', 'json'],
    context: 128000,
    strengths: { planner: 0.5, researcher: 0.62, analyst: 0.56, writer: 0.5, designer: 0.9, frontend: 0.72, backend: 0.4, data: 0.48, reviewer: 0.6, ops: 0.4 },
  },
  {
    id: 'MiniMax-M2',
    provider: 'minimax',
    label: 'MiniMax-M2',
    currency: 'CNY',
    price: { in: 2.1, out: 8.4, cacheIn: 0.42 },
    caps: ['text', 'tool_call', 'reasoning', 'json', 'code', 'long_context'],
    context: 204000,
    strengths: { planner: 0.82, researcher: 0.76, analyst: 0.8, writer: 0.78, designer: 0.66, frontend: 0.88, backend: 0.88, data: 0.8, reviewer: 0.78, ops: 0.76 },
  },
  {
    id: 'MiniMax-Text-01',
    provider: 'minimax',
    label: 'MiniMax-Text-01',
    currency: 'CNY',
    price: { in: 1, out: 8, cacheIn: 0.2 },
    caps: ['text', 'tool_call', 'json', 'code', 'long_context'],
    context: 1000000,
    strengths: { planner: 0.7, researcher: 0.78, analyst: 0.7, writer: 0.76, designer: 0.5, frontend: 0.66, backend: 0.7, data: 0.7, reviewer: 0.66, ops: 0.62 },
  },
  {
    id: 'MiniMax-VL-01',
    provider: 'minimax',
    label: 'MiniMax-VL-01（视觉）',
    currency: 'CNY',
    price: { in: 1, out: 8, cacheIn: 0.2 },
    caps: ['text', 'vision', 'tool_call', 'json'],
    context: 256000,
    strengths: { planner: 0.5, researcher: 0.6, analyst: 0.56, writer: 0.5, designer: 0.84, frontend: 0.7, backend: 0.4, data: 0.46, reviewer: 0.58, ops: 0.4 },
  },
]

/**
 * Build the effective catalog: config overrides win, and every subscription
 * provider (minimax-plan) gets a clone of the brand's model entries.
 */
export function buildCatalog(config = {}) {
  const providers = structuredClone(DEFAULT_PROVIDERS)
  for (const [id, patch] of Object.entries(config.providers ?? {})) {
    providers[id] = { ...(providers[id] ?? { id, models: [] }), ...patch }
  }

  const models = []
  for (const base of DEFAULT_MODELS) {
    const override = config.models?.[base.id]
    const merged = override === undefined ? base : { ...base, ...override, price: { ...base.price, ...override.price }, caps: override.caps ?? base.caps, strengths: { ...base.strengths, ...override.strengths } }
    models.push({ ...merged, enabled: override?.enabled !== false })
  }

  // Subscription mirror: same models, separate quota + key.
  const sub = providers['minimax-plan']
  if (sub !== undefined && sub.enabled !== false) {
    for (const model of models.filter(entry => entry.provider === 'minimax')) {
      models.push({ ...model, id: model.id, provider: 'minimax-plan', subscription: true })
    }
  }

  for (const provider of Object.values(providers)) {
    if (provider.enabled === undefined) provider.enabled = true
    provider.models = [...new Set(models.filter(model => model.provider === provider.id && model.enabled).map(model => model.id))]
  }

  return { providers, models: models.filter(model => model.enabled), pricingAsOf: PRICING_AS_OF, fx: { ...FX_TO_CNY, ...(config.fx ?? {}) } }
}

/** Price a task for a model, assuming a share of input tokens hit the cache. */
export function estimateTaskCost(model, usage, fx) {
  const cacheHitRate = Math.min(1, Math.max(0, usage.cacheHitRate ?? 0.8))
  const tokensIn = Math.max(0, usage.in ?? 0)
  const tokensOut = Math.max(0, usage.out ?? 0)
  const rate = fx?.[model.currency] ?? 1
  const perMillion = (tokensIn * (1 - cacheHitRate) * model.price.in
    + tokensIn * cacheHitRate * model.price.cacheIn
    + tokensOut * model.price.out) * rate
  return perMillion / 1_000_000
}
