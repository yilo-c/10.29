// 模型注册表：将实时目录 + 计费证据 + 健康统计归一化为统一路由记录
// 纯函数，无 I/O。供 policy.mjs / choose.mjs 消费。
// 设计依据：inventory-20261218.md V2-B / V3-01

export const REGISTRY_SCHEMA = 'siyi.model-registry/v1'

/**
 * 从模型目录 name 中解析价格倍率。
 * 返回 { multiplier: number|null, hasFreeMark: boolean }
 */
export function parsePriceFromName(name) {
  if (!name) return { multiplier: null, hasFreeMark: false }
  const s = String(name)
  const hasFreeMark = /FREE|免费/i.test(s)
  // 匹配 x0.00、x0.03、x0.11 等
  const matches = [...s.matchAll(/x([0-9]+(?:\.[0-9]+)?)/gi)]
  if (matches.length) {
    const last = parseFloat(matches[matches.length - 1][1])
    return { multiplier: Number.isFinite(last) ? last : null, hasFreeMark }
  }
  return { multiplier: null, hasFreeMark }
}

/**
 * 判定 costClass。
 * 优先级：显式证据 > 目录 FREE 标记 > id :free 后缀 > unknown
 * 冲突时降级为 unknown。
 */
export function resolveCostClass({ name, modelId, evidence }) {
  // 显式证据（来自 quota-policy tierList / 手工确认 / 渠道 API）
  if (evidence && evidence.costClass) {
    // 检查是否与目录标记冲突
    const parsed = parsePriceFromName(name)
    if (parsed.multiplier !== null && parsed.multiplier > 0 && evidence.costClass === 'zero') {
      return { costClass: 'unknown', reason: 'CONFLICT: evidence=zero but name multiplier=' + parsed.multiplier }
    }
    if (parsed.hasFreeMark && evidence.costClass === 'paid') {
      return { costClass: 'unknown', reason: 'CONFLICT: evidence=paid but name has FREE mark' }
    }
    return { costClass: evidence.costClass, reason: 'explicit-evidence' }
  }
  const parsed = parsePriceFromName(name)
  if (parsed.hasFreeMark && (parsed.multiplier === null || parsed.multiplier === 0)) {
    return { costClass: 'zero', reason: 'catalog-FREE-mark' }
  }
  if (parsed.multiplier === 0) {
    return { costClass: 'zero', reason: 'catalog-x0.00' }
  }
  if (parsed.multiplier !== null && parsed.multiplier > 0) {
    // x0.03 等低价不等于零扣费
    return { costClass: 'unknown', reason: 'multiplier=' + parsed.multiplier + ' (not verified zero)' }
  }
  // id 含 :free 但无价格标记 → 待核验线索，不直接放行
  if (/:free$/i.test(modelId || '')) {
    return { costClass: 'unknown', reason: 'id-suffix-free-unverified' }
  }
  return { costClass: 'unknown', reason: 'no-price-info' }
}

/**
 * 归一化单个路由记录。
 * @param {object} entry - { provider, modelId, name, capabilities?, budgetId?, accountRef? }
 * @param {object|null} evidence - 计费证据 { costClass, source, verifiedAt, expiresAt? }
 * @param {object|null} health - 健康统计 { samples, successRate, consecutiveFailures, cooldownUntil? }
 * @param {number} now - 当前时间戳 ms
 * @returns {object} 归一化路由
 */
export function normalizeRoute(entry, evidence, health, now) {
  const { costClass, reason } = resolveCostClass({ name: entry.name, modelId: entry.modelId, evidence })

  // 证据过期检查
  let evidenceExpired = false
  if (evidence && evidence.expiresAt && evidence.expiresAt < now) {
    evidenceExpired = true
  }

  // 冷却检查
  let inCooldown = false
  if (health && health.cooldownUntil && health.cooldownUntil > now) {
    inCooldown = true
  }

  return {
    provider: entry.provider,
    modelId: entry.modelId,
    key: entry.provider + '/' + entry.modelId,
    name: entry.name || entry.modelId,
    costClass: evidenceExpired ? 'unknown' : costClass,
    costReason: evidenceExpired ? 'EVIDENCE_EXPIRED' : reason,
    evidenceSource: evidence?.source || null,
    evidenceVerifiedAt: evidence?.verifiedAt || null,
    budgetId: entry.budgetId || null,
    accountRef: entry.accountRef || null,
    capabilities: entry.capabilities || {},
    enabled: entry.enabled !== false,
    regionBlocked: entry.regionBlocked === true,
    dataDestination: entry.dataDestination || 'external',
    health: {
      samples: health?.samples ?? 0,
      successRate: health?.successRate ?? null,
      consecutiveFailures: health?.consecutiveFailures ?? 0,
      inCooldown,
    },
  }
}

/**
 * 批量归一化目录。
 * @param {Array} groups - [{ id, models: [{ id, name }] }]
 * @param {Map|object} evidenceMap - key → evidence
 * @param {Map|object} healthMap - key → health
 * @param {number} now
 * @returns {Array} 归一化路由列表
 */
export function normalizeCatalog(groups, evidenceMap = {}, healthMap = {}, now = Date.now()) {
  const routes = []
  const getEvidence = (key) => (evidenceMap instanceof Map ? evidenceMap.get(key) : evidenceMap[key]) || null
  const getHealth = (key) => (healthMap instanceof Map ? healthMap.get(key) : healthMap[key]) || null

  for (const g of groups) {
    for (const m of g.models || []) {
      const key = g.id + '/' + m.id
      routes.push(normalizeRoute(
        { provider: g.id, modelId: m.id, name: m.name, capabilities: m.capabilities, budgetId: m.budgetId, accountRef: m.accountRef, enabled: m.enabled, regionBlocked: m.regionBlocked, dataDestination: m.dataDestination },
        getEvidence(key),
        getHealth(key),
        now
      ))
    }
  }
  return routes
}
