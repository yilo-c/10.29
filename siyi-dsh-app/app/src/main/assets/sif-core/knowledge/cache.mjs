// 抽取结果缓存：同 noteId + revision + promptVersion + model 不重复调用
//
// ── 为什么必须按 revision ──────────────────────────────────
// 笔记内容变了（revision 变），旧抽取就失效，必须重跑。
// 笔记没变，就绝不应该再花一次模型额度。
//
// ── 实现选择 ──────────────────────────────────────────────
// 用内存 Map + 可选 JSON 持久化：
//   - 批作业通常一次跑完，内存足够
//   - 跨进程/重启恢复靠 JSON 落盘（knowledge/cache/）
//   - 键包含 model，换模型不会误用旧结果

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../vault/atomic.mjs'

export const CACHE_SCHEMA = 'siyi.extraction-cache/v1'

/**
 * 创建缓存。
 *
 * @param dir 持久化目录（可选；不传则纯内存）
 * @param maxEntries 上限（LRU 淘汰，默认 500）
 */
export function createExtractionCache({ dir = null, maxEntries = 500 } = {}) {
  const mem = new Map()
  const stats = { hits: 0, misses: 0, writes: 0, evictions: 0 }
  let dirty = false
  let filePath = null

  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      filePath = path.join(dir, 'extraction-cache.json')
      if (fs.existsSync(filePath)) {
        const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        if (loaded && loaded.entries) {
          for (const [k, v] of Object.entries(loaded.entries)) mem.set(k, v)
        }
      }
    } catch { filePath = null }
  }

  function get(key) {
    if (mem.has(key)) {
      // LRU：命中移到末尾
      const v = mem.get(key)
      mem.delete(key)
      mem.set(key, v)
      stats.hits++
      return v
    }
    stats.misses++
    return null
  }

  function set(key, value) {
    if (mem.has(key)) mem.delete(key)
    mem.set(key, value)
    stats.writes++
    dirty = true
    // 超限淘汰最旧
    while (mem.size > maxEntries) {
      const oldest = mem.keys().next().value
      mem.delete(oldest)
      stats.evictions++
    }
  }

  function has(key) {
    return mem.has(key)
  }

  function persist() {
    if (!filePath || !dirty) return false
    try {
      const entries = {}
      for (const [k, v] of mem) entries[k] = v
      writeFileAtomic(filePath, JSON.stringify({
        schema: CACHE_SCHEMA,
        savedAt: new Date().toISOString(),
        count: mem.size,
        entries,
      }, null, 2) + '\n')
      dirty = false
      return true
    } catch { return false }
  }

  function clear() {
    mem.clear()
    dirty = true
    stats.hits = 0
    stats.misses = 0
    stats.writes = 0
    stats.evictions = 0
  }

  function snapshot() {
    return {
      schema: CACHE_SCHEMA,
      size: mem.size,
      maxEntries,
      persistent: !!filePath,
      stats: { ...stats },
      hitRate: (stats.hits + stats.misses) > 0
        ? stats.hits / (stats.hits + stats.misses)
        : null,
    }
  }

  return { get, set, has, persist, clear, snapshot, get size() { return mem.size } }
}

/** 构造缓存键（与 budget.mjs 的 cacheKey 一致）。 */
export function extractionKey({ noteId, revision, promptVersion = 'v1', provider, model }) {
  return [noteId, revision, promptVersion, provider, model].join('|')
}
