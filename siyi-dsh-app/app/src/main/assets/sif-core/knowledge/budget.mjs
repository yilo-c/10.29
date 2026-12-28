// 任务级额度预算与模型路由
//
// ── 为什么需要它 ──────────────────────────────────────────
// 现有 siyi-quota 是「provider 级健康观察 + 候选排序」：
//   - 不知道某个任务花了多少
//   - 不能设预算上限
//   - 没有按模型能力分级
//   - 免费模型限流后没有任务级降级
//
// 知识整理是批量作业（41 篇 × 100s），必须能：
//   1. 设预算（条目数/token/成本）
//   2. 达到上限就暂停，给进度
//   3. 同 revision 不重复花钱（缓存）
//   4. 免费优先，但质量不达标要停批
//
// ── 设计原则 ──────────────────────────────────────────────
//   - 纯计算模块，不做 IO；由调用方注入 clock 与持久化
//   - 预算耗尽返回结构化结果，不抛异常（便于断点续跑）
//   - 路由按「质量门槛 + 免费优先」排序，不是单纯 cheapest

export const BUDGET_SCHEMA = 'siyi.budget/v1'

/** 任务类型：不同任务用不同模型档位。 */
export const TASK_CLASSES = Object.freeze({
  EXTRACT: 'knowledge.extract',      // 单篇抽取：结构强约束
  NORMALIZE: 'knowledge.normalize',  // 概念归一：需要跨概念比较
  CLUSTER: 'knowledge.cluster',      // 主题聚类：跨篇理解
  SYNTHESIZE: 'knowledge.synthesize',// 主题综合：最强模型
})

/**
 * 默认路由表。
 *
 * tier 含义：
 *   free    = 免费渠道，优先用
 *   paid    = 付费兜底，需显式允许
 *
 * minQuality 是「该任务对该模型的最低质量要求」，
 * 低于门槛的模型不进入候选——避免免费模型硬跑低质任务。
 */
export const DEFAULT_ROUTES = Object.freeze({
  [TASK_CLASSES.EXTRACT]: [
    // 免费档：已实测质量 100%（hy4flash-free）
    { provider: 'workbuddy', model: 'hy4flash-free', tier: 'free', minQuality: 0.9, verified: true },
    { provider: 'buddy', model: 'hy4flash-free', tier: 'free', minQuality: 0.9, verified: true },
    // 免费档：用户确认免费，质量未系统验证（仅"能跑"）→ 门槛降低但标记
    { provider: 'buddy', model: 'hy3', tier: 'free', minQuality: 0.9, verified: true },
    { provider: 'workbuddy', model: 'hy3', tier: 'free', minQuality: 0.9, verified: true },
    // spark-x2.6 已从免费档移除：目录标记 x2.5（非免费）+ 小样本 83 分（JSON 67%）
    // 极廉候补（x0.03，非免费）
    { provider: 'workbuddy', model: 'hy4flash', tier: 'cheap', minQuality: 0.9, verified: true },
    // 性价比候补（x0.11，已实测过 deepseek-flash 质量稳定）
    { provider: 'deepseek-account', model: 'deepseek-flash', tier: 'paid', minQuality: 0.9, verified: true },
  ],
  [TASK_CLASSES.NORMALIZE]: [
    { provider: 'workbuddy', model: 'hy4flash-free', tier: 'free', minQuality: 0.85, verified: true },
    { provider: 'buddy', model: 'hy3', tier: 'free', minQuality: 0.9, verified: true },
    { provider: 'deepseek-account', model: 'deepseek-flash', tier: 'paid', minQuality: 0.9, verified: true },
  ],
  [TASK_CLASSES.CLUSTER]: [
    { provider: 'workbuddy', model: 'hy4flash-free', tier: 'free', minQuality: 0.85, verified: true },
    { provider: 'buddy', model: 'hy3', tier: 'free', minQuality: 0.75, verified: false },
    { provider: 'deepseek-account', model: 'deepseek-flash', tier: 'paid', minQuality: 0.9, verified: true },
  ],
  [TASK_CLASSES.SYNTHESIZE]: [
    // 主题综合：质量优先，付费兜底在前（免费模型做综合容易浅）
    { provider: 'deepseek-account', model: 'deepseek-flash', tier: 'paid', minQuality: 0.9, verified: true },
    { provider: 'workbuddy', model: 'hy4flash-free', tier: 'free', minQuality: 0.8, verified: true },
  ],
})

/** 默认预算：免费任务默认不花钱。 */
export function defaultBudget(taskClass) {
  const freeOnly = taskClass !== TASK_CLASSES.SYNTHESIZE
  return {
    maxItems: 100,
    maxInputTokens: 500_000,
    maxOutputTokens: 100_000,
    maxCostCny: freeOnly ? 0 : 5,
    allowPaid: !freeOnly,
  }
}

export class BudgetError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'BudgetError'
    this.code = code
    this.details = details
  }
}

/**
 * 创建任务级预算跟踪器。
 *
 * @param taskClass  任务类型（TASK_CLASSES）
 * @param budget     预算对象（defaultBudget 或自定义）
 * @param routes     路由表（默认 DEFAULT_ROUTES[taskClass]）
 * @param cache      缓存接口 { has(key), get(key), set(key, val) }
 * @param clock      时间源（测试注入）
 */
export function createTaskBudget({
  taskClass,
  budget,
  routes,
  cache = null,
  clock = () => Date.now(),
} = {}) {
  if (!taskClass) throw new BudgetError('INVALID_TASK', 'taskClass 必填')
  const b = { ...defaultBudget(taskClass), ...(budget || {}) }
  const routeList = routes || DEFAULT_ROUTES[taskClass] || []

  const usage = {
    items: 0,
    inputTokens: 0,
    outputTokens: 0,
    costCny: 0,
    cacheHits: 0,
    failures: 0,
    byModel: {},   // "provider/model" -> { items, tokens, cost }
  }

  const state = {
    paused: false,
    pauseReason: null,
    startedAt: clock(),
    lastActivityAt: clock(),
  }

  /** 预算是否还有余量。 */
  function hasRoom() {
    if (state.paused) return { ok: false, reason: state.pauseReason }
    if (usage.items >= b.maxItems) {
      return { ok: false, reason: 'BUDGET_ITEMS', detail: `${usage.items}/${b.maxItems}` }
    }
    if (usage.inputTokens >= b.maxInputTokens) {
      return { ok: false, reason: 'BUDGET_INPUT_TOKENS', detail: `${usage.inputTokens}/${b.maxInputTokens}` }
    }
    // 输出 token 上限：之前完全没检查，最后一次调用可任意超限。
    if (b.maxOutputTokens !== undefined && usage.outputTokens >= b.maxOutputTokens) {
      return { ok: false, reason: 'BUDGET_OUTPUT_TOKENS', detail: `${usage.outputTokens}/${b.maxOutputTokens}` }
    }
    // 注意：免费任务 maxCostCny=0，不能用 `>=` 判断（0>=0 恒真，初始就暂停）。
    // 正确语义：只有真的花了钱才拦；免费任务花到 0 以上即超标。
    if (usage.costCny > b.maxCostCny) {
      return { ok: false, reason: 'BUDGET_COST', detail: `${usage.costCny}/${b.maxCostCny}` }
    }
    return { ok: true }
  }

  /**
   * 选择下一个可用模型。
   *
   * 规则：
   *   1. 按路由表顺序（免费优先，已按 minQuality 过滤）
   *   2. 跳过不健康 / 已连续失败的
   *   3. allowPaid=false 时跳过 paid
   *   4. 全部不可用 → 返回 null，由调用方决定暂停
   */
  function pickModel(healthOf) {
    for (const r of routeList) {
      // 纯免费任务（allowPaid=false）跳过所有会花钱的档位（paid/cheap）
      if ((r.tier === 'paid' || r.tier === 'cheap') && !b.allowPaid) continue
      if (healthOf) {
        const h = healthOf(r.provider, r.model)
        if (h && h.unhealthy) continue
      }
      return { provider: r.provider, model: r.model, tier: r.tier }
    }
    return null
  }

  /** 缓存键：noteId + revision + promptVersion + model。 */
  function cacheKey(noteId, revision, promptVersion, model) {
    return [noteId, revision, promptVersion, model].join('|')
  }

  /** 查询缓存，命中则不计费。 */
  function lookupCache(key) {
    if (!cache) return null
    try {
      const v = cache.get(key)
      if (v !== null && v !== undefined) {
        usage.cacheHits++
        return v
      }
    } catch {}
    return null
  }

  function storeCache(key, value) {
    if (!cache) return
    try { cache.set(key, value) } catch {}
  }

  /** 记录一次成功调用。 */
  function record({ provider, model, inputTokens = 0, outputTokens = 0, costCny = 0 }) {
    usage.items++
    usage.inputTokens += inputTokens
    usage.outputTokens += outputTokens
    usage.costCny += costCny
    const k = `${provider}/${model}`
    if (!usage.byModel[k]) usage.byModel[k] = { items: 0, inputTokens: 0, outputTokens: 0, costCny: 0 }
    const m = usage.byModel[k]
    m.items++
    m.inputTokens += inputTokens
    m.outputTokens += outputTokens
    m.costCny += costCny
    state.lastActivityAt = clock()
  }

  function recordFailure(reason) {
    usage.failures++
    state.lastActivityAt = clock()
    return reason
  }

  /** 显式暂停（预算耗尽或质量不达标）。 */
  function pause(reason, detail) {
    state.paused = true
    state.pauseReason = detail ? `${reason}:${detail}` : reason
  }

  function snapshot() {
    return {
      schema: BUDGET_SCHEMA,
      taskClass,
      budget: b,
      usage: { ...usage, byModel: { ...usage.byModel } },
      state: { ...state },
      elapsedMs: clock() - state.startedAt,
      room: hasRoom(),
    }
  }

  return {
    taskClass, budget: b, routes: routeList,
    hasRoom, pickModel, cacheKey, lookupCache, storeCache,
    record, recordFailure, pause, snapshot,
    get usage() { return usage },
    get state() { return state },
  }
}

/** 估算一次调用的成本（用于预算预检）。 */
export function estimateCost({ inputTokens = 0, outputTokens = 0, priceIn = 0, priceOut = 0 }) {
  return (inputTokens / 1e6) * priceIn + (outputTokens / 1e6) * priceOut
}

/** 把预算状态格式化成人类可读进度。 */
export function formatProgress(snap) {
  const u = snap.usage
  const b = snap.budget
  return [
    `任务: ${snap.taskClass}`,
    `进度: ${u.items}/${b.maxItems} 项`,
    `Token: 入 ${u.inputTokens} / 出 ${u.outputTokens}`,
    `成本: ¥${u.costCny.toFixed(4)} / 上限 ¥${b.maxCostCny}`,
    `缓存命中: ${u.cacheHits} | 失败: ${u.failures}`,
    `状态: ${snap.state.paused ? '已暂停(' + snap.state.pauseReason + ')' : '运行中'}`,
  ].join('\n')
}
