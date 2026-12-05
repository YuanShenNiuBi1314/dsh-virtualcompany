/**
 * Deterministic model selection.
 *
 * The user's rule: three recommendations per task, coefficients 0.8 / 0.6 /
 * 0.4; balance high/medium/low is 0.8 / 0.6 / 0.4; cost cheap/medium/expensive
 * is 0.8 / 0.6 / 0.4 (cost assumes 80% cache hit); highest weighted total wins.
 * No model call is made to choose a model — this is local arithmetic.
 */

import { estimateTaskCost } from './catalog.js'
import { rankScore, round, tercileScores } from './util.js'

export const DEFAULT_WEIGHTS = { rank: 0.4, balance: 0.3, cost: 0.3 }

/**
 * Pick the recommended models for a task.
 * @param {object} input
 * @param {object} input.task - {role, requiredCaps, usage}
 * @param {object[]} input.models - effective catalog models
 * @param {Record<string, object>} input.providers - effective providers
 * @param {Record<string, {amountCny?: number, known?: boolean}>} [input.balances]
 * @param {object} [input.weights]
 * @param {object} [input.fx]
 */
export function recommendModels(input) {
  const { task, models, providers } = input
  const weights = { ...DEFAULT_WEIGHTS, ...(input.weights ?? {}) }
  const fx = input.fx ?? {}
  const balances = input.balances ?? {}
  const required = task.requiredCaps ?? ['text']

  const candidates = models.filter(model => {
    const provider = providers[model.provider]
    if (provider === undefined || provider.enabled === false) return false
    return required.every(cap => model.caps.includes(cap))
  })

  // 同一模型可能同时挂在 PAYG 与 Token Plan 两个提供方下（价格/额度相同），
  // 展示三个候选时不能出现两个同名模型：保留有 key 的那一个，否则保留先出现的。
  const byModel = new Map()
  for (const model of candidates) {
    const previous = byModel.get(model.id)
    if (previous === undefined) {
      byModel.set(model.id, model)
      continue
    }
    const previousKeyed = providers[previous.provider]?.hasKey === true
    const currentKeyed = providers[model.provider]?.hasKey === true
    if (currentKeyed && !previousKeyed) byModel.set(model.id, model)
  }
  const eligible = [...byModel.values()]

  if (eligible.length === 0) {
    return {
      recommendations: [],
      chosen: null,
      weights,
      note: `No enabled model satisfies [${required.join(', ')}]. Enable a capable provider or relax requiredCaps.`,
    }
  }

  const roleStrength = model => (model.strengths?.[task.role] ?? 0.5)
  const costCache = new Map()
  function costOf(model) {
    if (!costCache.has(model)) costCache.set(model, estimateTaskCost(model, task.usage ?? {}, fx))
    return costCache.get(model)
  }
  const ranked = [...eligible].sort((a, b) =>
    roleStrength(b) - roleStrength(a)
    || costOf(a) - costOf(b)
    || `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`))

  const shortlist = ranked.slice(0, 3)

  const providerBalance = new Map()
  for (const model of shortlist) {
    const info = balances[model.provider]
    const known = info?.known === true && Number.isFinite(info?.value)
    providerBalance.set(model.provider, known ? info.value : null)
  }
  const knownEntries = shortlist.filter(model => providerBalance.get(model.provider) !== null)
  const balanceScores = tercileScores(knownEntries, model => providerBalance.get(model.provider) ?? 0)

  const costScores = tercileScores(shortlist, model => -costOf(model))

  const recommendations = shortlist.map((model, index) => {
    const rank = rankScore(index)
    const balance = balanceScores.get(model) ?? 0.4
    const cost = costScores.get(model) ?? 0.4
    const total = weights.rank * rank + weights.balance * balance + weights.cost * cost
    return {
      rank: index + 1,
      provider: model.provider,
      model: model.id,
      label: model.label,
      strength: round(roleStrength(model), 3),
      costCny: round(costOf(model), 6),
      score: round(total, 4),
      breakdown: { rank: round(rank, 2), balance: round(balance, 2), cost: round(cost, 2) },
      balanceKnown: providerBalance.get(model.provider) !== null,
      balanceValue: providerBalance.get(model.provider),
    }
  })

  const chosen = [...recommendations].sort((a, b) =>
    b.score - a.score
    || b.breakdown.rank - a.breakdown.rank
    || a.costCny - b.costCny
    || `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`))[0]

  return {
    recommendations,
    chosen: { provider: chosen.provider, model: chosen.model, score: chosen.score },
    weights,
    note: shortlist.length < 3 ? `Only ${shortlist.length} eligible model(s); fewer than the requested three recommendations.` : '',
  }
}

/** Explain one choice in a single line, for schedule markdown. */
export function explainChoice(recommendation) {
  if (recommendation === null || recommendation === undefined) return '—'
  const b = recommendation.breakdown
  return `rank ${b.rank} · balance ${b.balance} · cost ${b.cost} → ${recommendation.score}`
}
