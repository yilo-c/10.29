// 统一选模：先过滤再排序，返回 selected/blocked/passthrough
// 纯函数，无 I/O、无计时器、不修改入参。
// 设计依据：inventory-20261218.md V2-B / V3-01

import { resolvePolicy } from './policy.mjs'

export const CHOOSE_SCHEMA = 'siyi.model-choose/v1'

/**
 * 对单条路由做硬过滤，返回排除原因列表（空 = 通过）。
 */
function filterRoute(route, policy, task, attempted, now) {
  const reasons = []

  // 1. 成本过滤
  if (policy.allowedCostClasses && !policy.allowedCostClasses.includes(route.costClass)) {
    reasons.push('COST_CLASS_NOT_ALLOWED: ' + route.costClass + ' (' + route.costReason + ')')
  }

  // SIYI-GIFT-20261221：付费上限（cappedPaid）—— 估算成本超过上限 → 排除
  if (policy.maxCostCny !== undefined && policy.maxCostCny !== null && typeof task.estimatedCostCny === 'number' && task.estimatedCostCny > policy.maxCostCny) {
    reasons.push('COST_CAP_EXCEEDED: estimated=' + task.estimatedCostCny + ' cap=' + policy.maxCostCny)
  }

  // 2. 启用状态
  if (!route.enabled) reasons.push('DISABLED')

  // 3. 区域限制
  if (route.regionBlocked) reasons.push('REGION_BLOCKED')

  // 4. 冷却
  if (route.health.inCooldown) reasons.push('IN_COOLDOWN')

  // 5. 已尝试排除
  if (attempted && attempted.has(route.key)) reasons.push('ALREADY_ATTEMPTED')

  // 6. 数据去向（私密任务不出端）
  if (task.private && route.dataDestination === 'external') {
    reasons.push('PRIVATE_TASK_EXTERNAL_DESTINATION')
  }

  // 7. 能力匹配
  const caps = route.capabilities || {}
  if (task.needsTools && !caps.tools) reasons.push('CAPABILITY_TOOLS_MISSING')
  if (task.needsJson && !caps.json) reasons.push('CAPABILITY_JSON_MISSING')
  if (task.needsVision && !caps.vision) reasons.push('CAPABILITY_VISION_MISSING')
  if (task.contextTokens && caps.contextWindow && task.contextTokens > caps.contextWindow) {
    reasons.push('CONTEXT_WINDOW_INSUFFICIENT: need=' + task.contextTokens + ' have=' + caps.contextWindow)
  }

  return reasons
}

/**
 * 排序分数：质量证据 > 健康度 > 延迟 > 稳定键
 * 无样本不当满分；同分按 key 字典序保证稳定。
 */
function scoreRoute(route) {
  const h = route.health
  // 有样本时按成功率；无样本给中间值 0.5（不是 1.0）
  const reliability = h.samples > 0 ? (h.successRate ?? 0.5) : 0.5
  // 连续失败惩罚
  const failPenalty = Math.min(h.consecutiveFailures * 0.1, 0.5)
  return reliability - failPenalty
}

/**
 * 统一选模入口。
 * @param {object} params
 * @param {Array} params.routes - normalizeCatalog 输出
 * @param {object} params.policyInput - resolvePolicy 输入
 * @param {object} params.task - { private?, needsTools?, needsJson?, needsVision?, contextTokens? }
 * @param {Set|string[]} params.attempted - 已尝试的 key 集合
 * @param {number} params.now - 时间戳
 * @returns {{ status: string, selected?: object, eligible: Array, excluded: Array, policyVersion: number }}
 */
export function choose({ routes = [], policyInput = {}, task = {}, attempted = [], now = Date.now() }) {
  const resolved = resolvePolicy(policyInput)
  if (!resolved.ok) {
    return { status: 'blocked', selected: null, eligible: [], excluded: [], policyVersion: 0, error: resolved.error }
  }
  const policy = resolved.policy

  // passthrough：不过滤，直接返回第一条（保持用户手选语义）
  if (policy.mode === 'passthrough') {
    return {
      status: 'passthrough',
      selected: routes[0] || null,
      eligible: routes,
      excluded: [],
      policyVersion: policy.version,
    }
  }

  const attemptedSet = attempted instanceof Set ? attempted : new Set(attempted)
  const eligible = []
  const excluded = []

  for (const route of routes) {
    const reasons = filterRoute(route, policy, task, attemptedSet, now)
    if (reasons.length === 0) {
      eligible.push(route)
    } else {
      excluded.push({ provider: route.provider, modelId: route.modelId, key: route.key, reasons })
    }
  }

  // 排序
  eligible.sort((a, b) => {
    const sa = scoreRoute(a)
    const sb = scoreRoute(b)
    if (sb !== sa) return sb - sa
    return a.key.localeCompare(b.key)
  })

  if (eligible.length === 0) {
    return { status: 'blocked', selected: null, eligible: [], excluded, policyVersion: policy.version }
  }

  return { status: 'selected', selected: eligible[0], eligible, excluded, policyVersion: policy.version }
}
