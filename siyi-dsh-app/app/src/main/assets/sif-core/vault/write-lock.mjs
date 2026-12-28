// NoteWriteCoordinator —— 按 noteId 串行化的写入锁
//
// ── 要解决的问题 ──────────────────────────────────────────────
// VaultService.update 的流程是：
//   读文件 → 算 hash → 比对 expectedRevision → 原子写
// 这三步之间没有互斥。两个请求带相同 expectedRevision 时：
//   A 读 → A 校验通过 → B 读 → B 校验通过 → A 写 → B 写（覆盖 A）
// 这就是 TOCTOU（time-of-check to time-of-use）。原子 rename 只保证
// 单次写入不产生半文件，不能防止逻辑上的并发覆盖。
//
// ── 设计 ──────────────────────────────────────────────────────
// 1. 按 key（noteId 或 '__create__'）串行：同 key 排队，不同 key 并行
// 2. 锁内必须「重新读取 → 校验 → 写」，不能依赖锁外的读结果
// 3. 提供超时，避免死锁卡住整个插件
// 4. 可观测：记录等待时长与排队深度，便于诊断

export class LockTimeoutError extends Error {
  constructor(key, waitedMs) {
    super(`等待写入锁超时（${key}，已等 ${waitedMs}ms）`)
    this.name = 'LockTimeoutError'
    this.code = 'LOCK_TIMEOUT'
    this.key = key
    this.waitedMs = waitedMs
  }
}

export function createWriteCoordinator({ timeoutMs = 10_000, now = () => Date.now() } = {}) {
  /** key -> Promise（该 key 当前队尾） */
  const tails = new Map()
  /** key -> 当前排队数（仅统计） */
  const depths = new Map()
  const metrics = { acquired: 0, timeouts: 0, maxDepth: 0, maxWaitMs: 0 }

  /**
   * 在指定 key 的独占锁内执行 fn。
   *
   * 关键：fn 内部必须自己重新读取文件并校验 revision。
   * 不要用调用前的快照，那正是 TOCTOU 的来源。
   */
  async function withLock(key, fn) {
    const k = String(key)
    const startedAt = now()

    // 排队深度统计
    const depth = (depths.get(k) || 0) + 1
    depths.set(k, depth)
    if (depth > metrics.maxDepth) metrics.maxDepth = depth

    const prev = tails.get(k) || Promise.resolve()

    let release
    const gate = new Promise((resolve) => { release = resolve })

    // 把新队尾挂到链条末端
    const mine = prev.then(() => gate)
    tails.set(k, mine)

    // 等前一个释放（带超时）
    const waitMs = timeoutMs
    const timeout = new Promise((resolve) => setTimeout(resolve, waitMs, '__TIMEOUT__'))

    try {
      const raced = await Promise.race([prev, timeout])
      if (raced === '__TIMEOUT__') {
        metrics.timeouts++
        throw new LockTimeoutError(k, now() - startedAt)
      }

      const waited = now() - startedAt
      if (waited > metrics.maxWaitMs) metrics.maxWaitMs = waited
      metrics.acquired++

      return await fn()
    } finally {
      release()
      const d = (depths.get(k) || 1) - 1
      if (d <= 0) depths.delete(k)
      else depths.set(k, d)
      // 清理已完成的链条，避免 Map 无限增长
      if (tails.get(k) === mine) tails.delete(k)
    }
  }

  function stats() {
    return {
      ...metrics,
      activeKeys: tails.size,
      pendingKeys: depths.size,
    }
  }

  return { withLock, stats }
}
