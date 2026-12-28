// 运行账本：按 scheduleId + occurrenceAt 去重，记录执行生命周期
// 纯函数 + 内存状态，无 I/O。持久化由适配层负责。
// 设计依据：inventory-20261218.md V2-C / V3-02

export const OCCURRENCE_SCHEMA = 'siyi.automation-occurrence/v1'

/**
 * 生成去重键。
 */
export function occurrenceKey(scheduleId, occurrenceAt) {
  return scheduleId + '@' + occurrenceAt
}

/**
 * 创建运行账本管理器。
 */
export function createOccurrenceLedger() {
  // key → record
  const records = new Map()

  /**
   * 记录投递（schedule 触发时调用）。
   * 幂等：同 key 重复投递不覆盖已有记录。
   */
  function onDelivered({ scheduleId, occurrenceAt, title, messageId }) {
    const key = occurrenceKey(scheduleId, occurrenceAt)
    if (records.has(key)) {
      return { key, reused: true }
    }
    records.set(key, {
      key,
      scheduleId,
      occurrenceAt,
      title: title || null,
      messageId: messageId || null,
      status: 'delivered',
      attempts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    return { key, reused: false }
  }

  /**
   * 记录开始执行。
   */
  function onStart(key, { provider, model, attempt }) {
    const rec = records.get(key)
    if (!rec) return { ok: false, error: 'UNKNOWN_OCCURRENCE' }
    if (rec.status === 'completed' || rec.status === 'blocked') {
      return { ok: false, error: 'ALREADY_TERMINAL: ' + rec.status }
    }
    rec.status = 'running'
    rec.attempts.push({
      attempt: attempt || rec.attempts.length + 1,
      provider,
      model,
      startedAt: Date.now(),
      result: null,
    })
    rec.updatedAt = Date.now()
    return { ok: true }
  }

  /**
   * 记录完成。
   */
  function onComplete(key, { result, costEvidence }) {
    const rec = records.get(key)
    if (!rec) return { ok: false, error: 'UNKNOWN_OCCURRENCE' }
    rec.status = 'completed'
    const last = rec.attempts[rec.attempts.length - 1]
    if (last) {
      last.result = 'success'
      last.finishedAt = Date.now()
    }
    rec.costEvidence = costEvidence || null
    rec.updatedAt = Date.now()
    return { ok: true }
  }

  /**
   * 记录失败。
   */
  function onFail(key, { code, message, retryable }) {
    const rec = records.get(key)
    if (!rec) return { ok: false, error: 'UNKNOWN_OCCURRENCE' }
    const last = rec.attempts[rec.attempts.length - 1]
    if (last) {
      last.result = 'failed'
      last.code = code || null
      last.message = message || null
      last.finishedAt = Date.now()
    }
    rec.status = retryable ? 'retrying' : 'failed'
    rec.updatedAt = Date.now()
    return { ok: true }
  }

  /**
   * 记录阻塞（无合格模型）。
   */
  function onBlocked(key, reason) {
    const rec = records.get(key)
    if (!rec) return { ok: false, error: 'UNKNOWN_OCCURRENCE' }
    rec.status = 'blocked'
    rec.blockReason = reason
    rec.updatedAt = Date.now()
    return { ok: true }
  }

  /**
   * 查询记录。
   */
  function get(key) {
    return records.get(key) || null
  }

  /**
   * 列出所有记录（调试/导出用）。
   */
  function list() {
    return [...records.values()]
  }

  /**
   * 检查是否已存在（去重用）。
   */
  function has(scheduleId, occurrenceAt) {
    return records.has(occurrenceKey(scheduleId, occurrenceAt))
  }

  function reset() {
    records.clear()
  }

  return { onDelivered, onStart, onComplete, onFail, onBlocked, get, list, has, reset }
}
