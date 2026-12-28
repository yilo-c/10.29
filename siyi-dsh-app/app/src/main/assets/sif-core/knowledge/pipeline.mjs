// 知识整理批处理引擎：预算 + 缓存 + 降级链 + 断点续跑
//
// ── 为什么单独成模块 ──────────────────────────────────────
// 之前跑抽取是散装脚本（eval-*.mjs），各有各的重试逻辑，
// 没有统一预算、没有缓存复用、没有质量门槛。
// 这个模块把「跑一个知识整理任务」标准化：
//
//   对每篇笔记：
//     1. 查缓存（同 revision 直接复用，零成本）
//     2. 检查预算（超了就暂停，给进度）
//     3. 选模型（免费优先，按质量门槛过滤）
//     4. 执行，失败则降级重试
//     5. 记计量 + 写缓存
//
// ── 质量门槛 ──────────────────────────────────────────────
// 免费模型不是无条件信任：validate 回调判定输出是否达标，
// 不达标就换下一个模型，全都不达标则暂停（不硬产出低质结果）。

import fs from 'node:fs'
import path from 'node:path'
import { createTaskBudget, TASK_CLASSES, defaultBudget, formatProgress } from './budget.mjs'
import { createTaskRouter, runWithFallback } from './route.mjs'
import { createExtractionCache, extractionKey } from './cache.mjs'

export const PIPELINE_SCHEMA = 'siyi.pipeline/v1'

/**
 * 运行批处理任务。
 *
 * @param taskClass      任务类型
 * @param items          [{ id, revision, payload }]
 * @param execute        async (item, candidate) => { ok, value?, code?, message?, usage? }
 * @param validate       (value, item) => { ok, reason? }  ← 质量门槛
 * @param budget         预算覆盖
 * @param cacheDir       缓存目录（null=纯内存）
 * @param routes         路由覆盖
 * @param healthOf       渠道健康查询
 * @param promptVersion  缓存键的一部分
 * @param onProgress     每项完成回调
 * @param persistJob     断点持久化回调（可选）
 */
export async function runPipeline({
  taskClass,
  items,
  execute,
  validate = () => ({ ok: true }),
  budget = null,
  cacheDir = null,
  cache: externalCache = null,   // SIYI-JOB-20261119：可传入共享缓存实例
  routes = null,
  healthOf = null,
  promptVersion = 'v1',
  onProgress = null,
  persistJob = null,        // SIYI-JOB-20261119：(snapshot) => void，每项后回调
  clock = () => Date.now(),
} = {}) {
  if (!taskClass) throw new Error('taskClass 必填')
  if (typeof execute !== 'function') throw new Error('execute 必填')
  if (!Array.isArray(items)) throw new Error('items 必须是数组')

  const budgetTracker = createTaskBudget({ taskClass, budget, routes, clock })
  const cache = externalCache || createExtractionCache({ dir: cacheDir })
  const results = []
  const startedAt = clock()

  let processed = 0
  let skippedCache = 0
  let paused = false
  let pauseReason = null

  // SIYI-JOB-20261119：构造可持久化的 Job 快照
  function makeSnapshot() {
    return {
      schema: 'siyi.job-snapshot/v1',
      taskClass,
      total: items.length,
      processed,
      succeeded: results.filter(r => r.ok).length,
      failed: results.filter(r => !r.ok).length,
      cacheHits: skippedCache,
      paused,
      pauseReason,
      results: results.map(r => ({ id: r.id, ok: r.ok, cached: !!r.cached, reason: r.reason || null, candidate: r.candidate || null })),
      at: new Date(clock()).toISOString(),
    }
  }
  function checkpoint() {
    if (typeof persistJob === 'function') {
      try { persistJob(makeSnapshot()) } catch (e) {
        try { process.stderr.write('[pipeline] persistJob 失败: ' + (e && e.message) + '\n') } catch {}
      }
    }
  }

  for (const item of items) {
    // 1. 预算检查
    const room = budgetTracker.hasRoom()
    if (!room.ok) {
      paused = true
      pauseReason = room.reason + (room.detail ? ':' + room.detail : '')
      break
    }

    // 2. 成本准入：从路由表里过滤出本次任务允许实际调用的候选。
    //
    // 关键修复（Q0）：不能把全部路由直接交给执行器。
    // pickModel 是唯一实施 allowPaid/成本档过滤的地方，
    // 必须在派发前用它筛出真正可执行的候选。
    const budget = budgetTracker.budget
    const allRoutes = budgetTracker.routes || []
    const candidates = allRoutes.filter(r => {
      // 纯免费任务（allowPaid=false，或 maxCostCny=0）不得派发付费/未知成本档
      if (!budget.allowPaid || budget.maxCostCny === 0) {
        if (r.tier !== 'free') return false
      }
      // minQuality 只有实际获得质量评分才参与；不把目录可见当通过
      return true
    })

    if (candidates.length === 0) {
      paused = true
      pauseReason = 'NO_ALLOWED_ROUTE'
      budgetTracker.pause('NO_ALLOWED_ROUTE')
      break
    }

    // 3. 缓存检查（只查允许的候选，命中任一即复用）
    let cached = null
    for (const r of candidates) {
      const k = extractionKey({
        noteId: item.id, revision: item.revision,
        promptVersion, provider: r.provider, model: r.model,
      })
      const hit = cache.get(k)
      if (hit) { cached = hit; break }
    }
    if (cached) {
      skippedCache++
      processed++
      // 计入预算统计，让进度文本准确反映缓存命中
      budgetTracker.usage.cacheHits++
      results.push({ id: item.id, ok: true, cached: true, value: cached })
      if (onProgress) onProgress({ item, result: results[results.length - 1], index: processed - 1, total: items.length })
      checkpoint()
      continue
    }

    // 3. 选模型 + 降级执行
    const router = createTaskRouter({
      routes: candidates,
      healthOf,
      maxAttempts: 3,
    })

    let execResult
    try {
      execResult = await runWithFallback(
        router,
        async (candidate) => {
          let r
          try {
            r = await execute(item, candidate)
          } catch (e) {
            // execute 抛异常 → 结构化失败，不终止整批
            return { ok: false, code: 'EXECUTION_ERROR', message: String(e && e.message || e) }
          }
          if (!r.ok) return r
          // 质量门槛：validate 抛异常也转成结构化失败
          try {
            const v = validate(r.value, item)
            if (!v.ok) return { ok: false, code: 'QUALITY_REJECTED', message: v.reason }
          } catch (e) {
            return { ok: false, code: 'QUALITY_ERROR', message: String(e && e.message || e) }
          }
          return r
        },
        null,
      )
    } catch (e) {
      execResult = { ok: false, reason: 'PIPELINE_ERROR:' + String(e && e.message || e), attempts: [] }
    }

    if (execResult.ok) {
      const cand = execResult.candidate
      budgetTracker.record({
        provider: cand.provider, model: cand.model,
        inputTokens: execResult.value?.usage?.inputTokens || 0,
        outputTokens: execResult.value?.usage?.outputTokens || 0,
        costCny: execResult.value?.usage?.costCny || 0,
      })
      // 成本结算后立刻复核预算：超支则停止后续派发
      const afterRoom = budgetTracker.hasRoom()
      if (!afterRoom.ok) {
        budgetTracker.pause(afterRoom.reason, afterRoom.detail)
        paused = true
        pauseReason = afterRoom.reason + (afterRoom.detail ? ':' + afterRoom.detail : '')
      }
      // 写缓存
      const k = extractionKey({
        noteId: item.id, revision: item.revision,
        promptVersion, provider: cand.provider, model: cand.model,
      })
      cache.set(k, execResult.value)
      processed++
      results.push({ id: item.id, ok: true, cached: false, candidate: cand.key, value: execResult.value, attempts: execResult.attempts })
    } else {
      budgetTracker.recordFailure(execResult.reason)
      processed++
      results.push({ id: item.id, ok: false, reason: execResult.reason, attempts: execResult.attempts })
      // 全部候选都失败（非致命）→ 暂停，避免硬跑
      if (execResult.exhausted) {
        budgetTracker.pause('EXHAUSTED')
        paused = true
        pauseReason = 'EXHAUSTED'
        break
      }
    }

    if (onProgress) onProgress({ item, result: results[results.length - 1], index: processed - 1, total: items.length })
    checkpoint()
    if (paused) break
  }

  // SIYI-JOB-20261119：缓存持久化失败必须显式报告，不能静默
  const cachePersistOk = cache.persist()
  checkpoint()

  const snap = budgetTracker.snapshot()
  const succeeded = results.filter(r => r.ok).length

  return {
    schema: PIPELINE_SCHEMA,
    taskClass,
    startedAt: new Date(startedAt).toISOString(),
    elapsedMs: clock() - startedAt,
    total: items.length,
    processed,
    succeeded,
    failed: results.filter(r => !r.ok).length,
    cacheHits: skippedCache,
    paused,
    pauseReason,
    budget: snap,
    cache: cache.snapshot(),
    cachePersistOk,
    jobSnapshot: makeSnapshot(),
    results,
    progressText: formatProgress(snap),
  }
}
