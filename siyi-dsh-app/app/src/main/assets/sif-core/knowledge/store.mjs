// 知识层存储（Extraction / ChangeSet / Job）
//
// ── 为什么不用数据库 ──────────────────────────────────────────
// 58 篇规模，知识层是派生物，用 JSON 文件足够：
//   - 可读、可 diff、可直接备份
//   - 删了能重建，不承担真源职责
//   - 不需要迁移 SQLite schema
// 数据量涨到几千篇再换索引实现，接口不变。
//
// ── 目录布局 ──────────────────────────────────────────────────
// <dataRoot>/knowledge/
//   extractions/<noteId>/<revision>.json    单篇抽取，按 revision 分版本
//   changesets/<id>.json                    待审核变更集
//   jobs/<id>.json                          批处理作业
//   index.json                              轻量索引（noteId -> 最新 revision）
//
// 为什么抽取按 revision 存：源笔记改了以后旧结论仍然可查，
// 但会被标 stale，不会冒充最新知识。

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  normalizeExtraction, normalizeChangeSet, normalizeJob,
  EXTRACTION_STATUS, KnowledgeError,
} from './schema.mjs'
import { writeFileAtomic } from '../vault/atomic.mjs'

export function createKnowledgeStore({ root } = {}) {
  if (!root) throw new KnowledgeError('INVALID_ROOT', 'knowledge root 必填')

  const DIRS = {
    extractions: path.join(root, 'extractions'),
    changesets: path.join(root, 'changesets'),
    jobs: path.join(root, 'jobs'),
  }
  const INDEX_FILE = path.join(root, 'index.json')

  function ensureDirs() {
    for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true })
  }
  ensureDirs()

  // ── 索引：noteId -> { latestRevision, extractionIds, updatedAt } ──
  let indexCache = null
  function loadIndex() {
    if (indexCache) return indexCache
    // SIYI-K0-20261119：区分「首次使用(文件不存在)」与「索引损坏」。
    // 文件不存在 → 正常初始化；JSON 损坏 → 显式报错，不静默覆盖唯一副本。
    let raw
    try {
      raw = fs.readFileSync(INDEX_FILE, 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') {
        indexCache = { schema: 'siyi.knowledge-index/v1', notes: {} }
        return indexCache
      }
      throw new KnowledgeError('INDEX_READ_FAILED', '知识层索引读取失败: ' + e.message)
    }
    try {
      indexCache = JSON.parse(raw)
    } catch (e) {
      throw new KnowledgeError('CORRUPT_INDEX', '知识层索引 JSON 损坏，需人工对账: ' + e.message)
    }
    return indexCache
  }
  function saveIndex() {
    writeFileAtomic(INDEX_FILE, JSON.stringify(loadIndex(), null, 2) + '\n')
  }

  function safeNoteDir(noteId) {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(String(noteId))) {
      throw new KnowledgeError('INVALID_NOTE_ID', 'noteId 必须是 26 位 ULID')
    }
    return path.join(DIRS.extractions, noteId)
  }

  // SIYI-K0-20261119：revision 必须是 64 位 sha256，防止路径穿越
  function assertRevision(revision) {
    const r = String(revision || '')
    if (!/^[0-9a-f]{64}$/.test(r)) {
      throw new KnowledgeError('INVALID_REVISION', 'revision 必须是 64 位小写十六进制 sha256')
    }
    return r
  }

  // SIYI-K0-20261119：对象 id 用严格白名单，禁止路径分隔符
  function assertObjectId(id) {
    const v = String(id || '')
    if (!/^(ext|cs|job)_[0-9a-z]{8,24}$/.test(v)) {
      throw new KnowledgeError('INVALID_ID', '对象 id 格式非法: ' + v.slice(0, 40))
    }
    return v
  }

  // SIYI-K0-20261119：确定性抽取 id —— 同 noteId+revision 幂等
  function deterministicExtractionId(noteId, revision) {
    const h = createHash('sha256').update(noteId + '|' + revision).digest('hex').slice(0, 14)
    return 'ext_' + h
  }

  // ── 抽取读写 ────────────────────────────────────────────
  /** 保存一条抽取；同 noteId + revision 覆盖（幂等）。 */
  function saveExtraction(noteId, revision, raw, { body } = {}) {
    const rev = assertRevision(revision)   // SIYI-K0-20261119
    const normalized = normalizeExtraction(raw, { noteId, revision: rev, body })
    // SIYI-K0-20261119：确定性 id，保证同 revision 幂等
    normalized.id = deterministicExtractionId(noteId, rev)
    normalized.sourceNoteId = noteId
    normalized.sourceRevision = rev
    const dir = safeNoteDir(noteId)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, rev + '.json')
    writeFileAtomic(file, JSON.stringify(normalized, null, 2) + '\n')

    const idx = loadIndex()
    const cur = idx.notes[noteId] || { extractionIds: [] }
    if (!cur.extractionIds.includes(normalized.id)) cur.extractionIds.push(normalized.id)
    // SIYI-K0-20261119：只有新 revision 才能更新 latest，旧版本迟到不得回退
    const curLatest = cur.latestRevision || ''
    const latest = (curLatest && curLatest > rev) ? curLatest : rev
    idx.notes[noteId] = {
      latestRevision: latest,
      extractionIds: cur.extractionIds.slice(-20),
      updatedAt: new Date().toISOString(),
    }
    saveIndex()
    return normalized
  }

  function getExtraction(noteId, revision) {
    const dir = safeNoteDir(noteId)
    const file = path.join(dir, assertRevision(revision) + '.json')
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw e
    }
  }

  function getLatestExtraction(noteId) {
    const idx = loadIndex()
    const entry = idx.notes[noteId]
    if (!entry || !entry.latestRevision) return null
    return getExtraction(noteId, entry.latestRevision)
  }

  /** 列出某笔记所有 revision 的抽取文件。 */
  function listExtractionRevisions(noteId) {
    const dir = safeNoteDir(noteId)
    try {
      return fs.readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .map(f => f.slice(0, -5))
    } catch { return [] }
  }

  /**
   * 标记过期：源笔记 revision 与抽取记录不一致时调用。
   * 不删除文件，只改 status，保留可追溯性。
   */
  function markStale(noteId, currentRevision) {
    const idx = loadIndex()
    const entry = idx.notes[noteId]
    if (!entry) return 0
    let n = 0
    for (const rev of listExtractionRevisions(noteId)) {
      if (rev === currentRevision) continue
      const ex = getExtraction(noteId, rev)
      if (!ex || ex.status === EXTRACTION_STATUS.STALE) continue
      ex.status = EXTRACTION_STATUS.STALE
      writeFileAtomic(path.join(safeNoteDir(noteId), rev + '.json'), JSON.stringify(ex, null, 2) + '\n')
      n++
    }
    return n
  }

  /** 判断某笔记在当前 revision 下是否已有抽取（避免重复花额度）。 */
  function hasFreshExtraction(noteId, currentRevision) {
    const ex = getExtraction(noteId, currentRevision)
    return !!ex && ex.status !== EXTRACTION_STATUS.STALE
  }

  // ── ChangeSet ───────────────────────────────────────────
  function saveChangeSet(raw) {
    const cs = normalizeChangeSet(raw)
    cs.id = assertObjectId(cs.id)   // SIYI-K0-20261119
    const file = path.join(DIRS.changesets, cs.id + '.json')
    writeFileAtomic(file, JSON.stringify(cs, null, 2) + '\n')
    return cs
  }

  function getChangeSet(id) {
    const file = path.join(DIRS.changesets, assertObjectId(id) + '.json')
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return null; throw e }
  }

  function listChangeSets({ limit = 50 } = {}) {
    try {
      return fs.readdirSync(DIRS.changesets)
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const p = path.join(DIRS.changesets, f)
          return { id: f.slice(0, -5), mtime: fs.statSync(p).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)
        .map(x => getChangeSet(x.id))
        .filter(Boolean)
    } catch { return [] }
  }

  /** 更新 ChangeSet 中某几项的状态（审核结果）。 */
  function updateChangeSetItems(id, decisions) {
    const cs = getChangeSet(id)
    if (!cs) throw new KnowledgeError('NOT_FOUND', 'ChangeSet 不存在: ' + id)
    for (const d of (Array.isArray(decisions) ? decisions : [])) {
      const item = cs.items[d.index]
      if (!item) continue
      if (d.status === 'accepted' || d.status === 'rejected') item.status = d.status
    }
    cs.stats.pending = cs.items.filter(i => i.status === 'pending').length
    cs.stats.accepted = cs.items.filter(i => i.status === 'accepted').length
    cs.stats.rejected = cs.items.filter(i => i.status === 'rejected').length
    writeFileAtomic(path.join(DIRS.changesets, cs.id + '.json'), JSON.stringify(cs, null, 2) + '\n')
    return cs
  }

  // ── Job ─────────────────────────────────────────────────
  function saveJob(raw) {
    const job = normalizeJob(raw)
    job.id = assertObjectId(job.id)   // SIYI-K0-20261119
    job.updatedAt = new Date().toISOString()
    const file = path.join(DIRS.jobs, job.id + '.json')
    writeFileAtomic(file, JSON.stringify(job, null, 2) + '\n')
    return job
  }

  function getJob(id) {
    const file = path.join(DIRS.jobs, assertObjectId(id) + '.json')
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return null; throw e }
  }

  function listJobs({ limit = 20 } = {}) {
    try {
      return fs.readdirSync(DIRS.jobs)
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const p = path.join(DIRS.jobs, f)
          return { id: f.slice(0, -5), mtime: fs.statSync(p).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)
        .map(x => getJob(x.id))
        .filter(Boolean)
    } catch { return [] }
  }

  /** 统计知识层健康度。 */
  function stats() {
    const idx = loadIndex()
    const noteIds = Object.keys(idx.notes)
    let total = 0, stale = 0, candidate = 0, accepted = 0
    for (const noteId of noteIds) {
      for (const rev of listExtractionRevisions(noteId)) {
        const ex = getExtraction(noteId, rev)
        if (!ex) continue
        total++
        if (ex.status === EXTRACTION_STATUS.STALE) stale++
        else if (ex.status === EXTRACTION_STATUS.CANDIDATE) candidate++
        else if (ex.status === EXTRACTION_STATUS.ACCEPTED) accepted++
      }
    }
    return {
      notesWithExtraction: noteIds.length,
      extractionFiles: total,
      stale,
      candidate,
      accepted,
      changeSets: listChangeSets({ limit: 1000 }).length,
      jobs: listJobs({ limit: 1000 }).length,
      root,
    }
  }

  return {
    root,
    saveExtraction, getExtraction, getLatestExtraction,
    listExtractionRevisions, markStale, hasFreshExtraction,
    saveChangeSet, getChangeSet, listChangeSets, updateChangeSetItems,
    saveJob, getJob, listJobs,
    stats,
  }
}

/** 计算笔记正文 hash，作为 revision 的辅助（与 vault 的保持一致）。 */
export function bodyHash(text) {
  return createHash('sha256').update(Buffer.from(String(text || ''), 'utf8')).digest('hex')
}
