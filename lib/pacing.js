/**
 * Budget-aware concurrency pacing for workflow runs.
 *
 * The weekly quota is a hard cap (quota.check rejects a run once spent >= budget).
 * Pacing adds a soft brake before that: it estimates one node's cost from the
 * recent ledger and caps how many nodes may run concurrently so a nearly empty
 * budget cannot launch a whole fan-out at once.
 */

export const DEFAULT_NODE_COST_CNY = 0.01

/** Average CNY cost per recorded model call (unpriced or zero entries ignored). */
export function averageNodeCost(entries, fallback = DEFAULT_NODE_COST_CNY) {
  if (!Array.isArray(entries)) return fallback
  const costs = entries
    .map(e => (e !== null && typeof e === 'object' ? Number(e.cny) : Number.NaN))
    .filter(n => Number.isFinite(n) && n > 0)
  if (costs.length === 0) return fallback
  return Math.round((costs.reduce((sum, n) => sum + n, 0) / costs.length) * 1e6) / 1e6
}

/**
 * @param {{ quotaStatus?: object|null, nodeCostCny?: number, baseConcurrency?: number }} input
 * @returns {{ ok: boolean, maxConcurrency: number, reason: string, limited: boolean, remainingCny: number|null, perNodeCny: number, message?: string }}
 */
export function computePacing({ quotaStatus = null, nodeCostCny = DEFAULT_NODE_COST_CNY, baseConcurrency = 8 } = {}) {
  const rawBase = Number(baseConcurrency)
  const base = Number.isFinite(rawBase) && rawBase >= 1 ? Math.floor(rawBase) : 8
  const perNode = Number.isFinite(Number(nodeCostCny)) && Number(nodeCostCny) > 0 ? Number(nodeCostCny) : DEFAULT_NODE_COST_CNY

  if (quotaStatus === null || typeof quotaStatus !== 'object') {
    return { ok: true, maxConcurrency: base, reason: 'no-quota', limited: false, remainingCny: null, perNodeCny: perNode }
  }
  const budget = Number(quotaStatus.weeklyBudgetCny ?? 0)
  if (!(budget > 0)) {
    return { ok: true, maxConcurrency: base, reason: 'unlimited', limited: false, remainingCny: null, perNodeCny: perNode }
  }
  const remaining = Number(quotaStatus.remainingCny ?? 0)
  if (!(remaining > 0)) {
    return {
      ok: false,
      maxConcurrency: 0,
      reason: 'exhausted',
      limited: true,
      remainingCny: 0,
      perNodeCny: perNode,
      message: '本周配额已用尽，流程被拒绝启动。请在面板调高预算或等下周重置。',
    }
  }
  const affordable = Math.floor(remaining / perNode)
  const cap = Math.min(base, Math.max(1, affordable))
  return {
    ok: true,
    maxConcurrency: cap,
    reason: cap < base ? 'budget-limited' : 'budget-ok',
    limited: cap < base,
    remainingCny: remaining,
    perNodeCny: perNode,
    ...(cap < base ? { message: `配额配速：剩余 ¥${remaining}，约 ¥${perNode}/节点 → 本次并发上限 ${cap}（原 ${base}）` } : {}),
  }
}
