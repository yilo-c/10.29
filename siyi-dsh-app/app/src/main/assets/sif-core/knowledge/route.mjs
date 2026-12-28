// 模型路由与降级链
//
// ── 与 siyi-fallback 的区别 ──────────────────────────────
// siyi-fallback 是「agent 级」：主 agent 对话连续失败 3 次就切下一候选。
// 本模块是「任务级」：知识整理批作业里，单个任务因限流/超时失败，
// 立刻在同一任务内换下一个候选模型重试，不污染主 agent 的模型选择。
//
// ── 为什么必须任务级 ──────────────────────────────────────
// 实测数据：
//   hy4flash-free 会 QUOTA_EXCEEDED（账号限流）
//   hy4flash 长期限流
// 批量跑 41 篇时，若没有任务级降级，一次限流就整批卡死。

export const ROUTE_SCHEMA = 'siyi.route/v1'

/** 可降级的错误类型：换模型/换 provider 有可能成功。 */
export const SWITCHABLE = new Set([
  'QUOTA', 'QUOTA_EXCEEDED', 'RATE_LIMIT', 'RATE_LIMITED',
  'TIMEOUT', 'TRANSPORT', 'PROVIDER_UNREACHABLE', 'OVERLOADED',
  'SERVER_ERROR', 'EMPTY_RESPONSE', 'CONTEXT_WINDOW_EXCEEDED',
])

/** 不可降级的错误：换模型也没用，直接失败。 */
export const FATAL = new Set([
  'INVALID_ARGUMENT', 'AUTH', 'UNAUTHORIZED', 'FORBIDDEN',
  'CONTENT_POLICY', 'BAD_REQUEST',
])

/**
 * 判断一个错误是否值得降级重试。
 * 未识别的错误保守视为可重试（多试一次成本低）。
 */
export function isSwitchable(code, message = '') {
  const c = String(code || '').toUpperCase()
  if (FATAL.has(c)) return false
  if (SWITCHABLE.has(c)) return true
  // 从消息里嗅探
  const m = String(message).toLowerCase()
  if (/quota|rate.?limit|too many|timeout|timed out|unreachable|overload|5\d\d/.test(m)) return true
  return true   // 未知错误：允许试下一个
}

/**
 * 创建任务级路由器。
 *
 * @param routes 候选列表 [{ provider, model, tier }]
 * @param healthOf (provider, model) => { unhealthy?: boolean, consecutiveFailures?: number }
 * @param maxAttempts 单任务最多尝试几个候选（默认 3，避免无限重试）
 */
export function createTaskRouter({ routes = [], healthOf = null, maxAttempts = 3 } = {}) {
  if (!routes.length) throw new Error('routes 不能为空')

  const tried = []          // 本任务已尝试的 { provider, model, code }
  const stats = {
    attempts: 0,
    switched: 0,
    exhausted: false,
  }

  /** 返回下一个候选；没有则 null。 */
  function next() {
    for (const r of routes) {
      const key = `${r.provider}/${r.model}`
      if (tried.some(t => t.key === key)) continue
      if (healthOf) {
        const h = healthOf(r.provider, r.model)
        if (h && h.unhealthy) continue
      }
      return { ...r, key }
    }
    return null
  }

  /**
   * 报告一次失败。返回 { retry: bool, next: candidate|null, reason }
   *
   * 语义：
   *   - 可降级且还有候选 → retry=true，给 next
   *   - 不可降级 → retry=false
   *   - 候选耗尽或达到 maxAttempts → retry=false, exhausted=true
   */
  function fail({ provider, model, code, message }) {
    stats.attempts++
    const key = `${provider}/${model}`
    tried.push({ key, provider, model, code })

    if (!isSwitchable(code, message)) {
      return { retry: false, next: null, reason: 'FATAL:' + code, exhausted: false }
    }
    if (stats.attempts >= maxAttempts) {
      stats.exhausted = true
      return { retry: false, next: null, reason: 'MAX_ATTEMPTS', exhausted: true }
    }
    const n = next()
    if (!n) {
      stats.exhausted = true
      return { retry: false, next: null, reason: 'NO_CANDIDATE', exhausted: true }
    }
    stats.switched++
    return { retry: true, next: n, reason: 'SWITCHED' }
  }

  function reset() {
    tried.length = 0
    stats.attempts = 0
    stats.switched = 0
    stats.exhausted = false
  }

  return { next, fail, reset, stats, tried }
}

/**
 * 带降级的执行包装。
 *
 * @param router  createTaskRouter 结果
 * @param runOne  async (candidate) => { ok, value?, code?, message? }
 * @param onSwitch 切换时的回调（可选，用于日志/计量）
 */
export async function runWithFallback(router, runOne, onSwitch) {
  let candidate = router.next()
  if (!candidate) return { ok: false, reason: 'NO_CANDIDATE', attempts: [] }

  const attempts = []
  while (candidate) {
    const r = await runOne(candidate)
    attempts.push({ candidate: candidate.key, ok: !!r.ok, code: r.code || null })

    if (r.ok) return { ok: true, value: r.value, candidate, attempts }

    const f = router.fail({
      provider: candidate.provider, model: candidate.model,
      code: r.code, message: r.message,
    })
    if (!f.retry) {
      return { ok: false, reason: f.reason, exhausted: f.exhausted, candidate, attempts }
    }
    if (onSwitch) {
      try { onSwitch({ from: candidate, to: f.next, code: r.code }) } catch {}
    }
    candidate = f.next
  }
  return { ok: false, reason: 'EXHAUSTED', attempts }
}
