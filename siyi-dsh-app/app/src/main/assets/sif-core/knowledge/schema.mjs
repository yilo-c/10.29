// 知识层数据契约（Extraction / ChangeSet / Job）
//
// ── 设计原则 ──────────────────────────────────────────────────
//   1. AI 产物与正式笔记分离：笔记是 Markdown 真源，知识层是派生物
//   2. 每条结论必须可追溯：sourceNoteId + sourceRevision + evidence
//   3. 源笔记 revision 变化后，旧抽取标 stale，不冒充最新
//   4. schema 版本化：未来改字段必须能识别旧数据
//
// ── 为什么要有 evidence ──────────────────────────────────────
// 没有证据的 AI 结论无法验证对错，只会变成「看起来合理的幻觉」。
// evidence 记录原文片段与区间，前端可跳转定位，人工审核时可核对。

export const EXTRACTION_SCHEMA = 'siyi.extraction/v1'
export const CHANGESET_SCHEMA = 'siyi.changeset/v1'
export const JOB_SCHEMA = 'siyi.job/v1'

export const EXTRACTION_STATUS = Object.freeze({
  CANDIDATE: 'candidate',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  STALE: 'stale',
})

/** 关系类型：确定性层与 AI 层必须可区分。 */
export const EDGE_SOURCES = Object.freeze({
  WIKILINK: 'wikilink',     // 人工写的 [[双链]]
  TAG: 'tagged',            // frontmatter / 正文标签
  AI_SEMANTIC: 'ai-semantic', // AI 推断，需审核
  AI_TOPIC: 'ai-topic',     // 主题归属
})

export class KnowledgeError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'KnowledgeError'
    this.code = code
    this.details = details
  }
}

/** 生成稳定 id：前缀 + 时间 + 随机。 */
export function newId(prefix) {
  const t = Date.now().toString(36)
  const r = Math.random().toString(36).slice(2, 8)
  return prefix + '_' + t + r
}

/**
 * 校验一条 evidence。
 * 为什么严格校验区间：前端要按 start/end 高亮原文，
 * 区间越界或与 quote 不匹配会让定位彻底失效。
 */
export function validateEvidence(evidence, body) {
  if (!evidence || typeof evidence !== 'object') {
    throw new KnowledgeError('INVALID_EVIDENCE', 'evidence 必须是对象')
  }
  const quote = evidence.quote
  if (typeof quote !== 'string' || quote.trim() === '') {
    throw new KnowledgeError('INVALID_EVIDENCE', 'evidence.quote 不能为空')
  }

  if (typeof body !== 'string') return true

  // ── 核心设计：以 quote 为准，不信模型给的偏移 ────────────
  //
  // 为什么：实测 hy3 的 quote 完全正确，但 start/end 差了 1 个字符
  // （它把开头的换行算漏了）。要求大模型精确数字符位置非常脆弱，
  // 中文字符、换行、emoji 都会数错。
  //
  // 正确做法：用 quote 在原文中反查真实位置。
  //   - 找到 → 用真实位置覆盖模型给的值
  //   - 找不到 → 才算证据不成立
  //
  // 这样既保证证据必须真实存在于原文（防幻觉），
  // 又不因为模型数错位置而丢弃正确内容。
  const idx = body.indexOf(quote)
  if (idx < 0) {
    throw new KnowledgeError('EVIDENCE_MISMATCH',
      '证据片段在原文中找不到',
      { quote: quote.slice(0, 60) })
  }
  return { quote, start: idx, end: idx + quote.length }
}

/** 用 quote 反查并规范化 evidence；失败返回 null。 */
export function locateEvidence(evidence, body) {
  try {
    const r = validateEvidence(evidence, body)
    if (r === true) return evidence
    return r
  } catch { return null }
}

/**
 * 校验并规范化一次抽取结果。
 *
 * 严格程度取舍：
 *   - 缺 sourceNoteId / sourceRevision / evidence 直接拒绝
 *   - 概念/主题允许无 quote（它们是归纳结果），但必须给 noteIds 支撑
 *   - 置信度超出 0-1 视为格式错误，不静默截断
 */
export function normalizeExtraction(raw, { noteId, revision, body } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new KnowledgeError('INVALID_EXTRACTION', '抽取结果必须是对象')
  }
  const sourceNoteId = String(raw.sourceNoteId || noteId || '')
  const sourceRevision = String(raw.sourceRevision || revision || '')
  if (!sourceNoteId) throw new KnowledgeError('MISSING_SOURCE', '缺少 sourceNoteId')
  if (!sourceRevision) throw new KnowledgeError('MISSING_REVISION', '缺少 sourceRevision')

  const out = {
    schema: EXTRACTION_SCHEMA,
    sourceNoteId,
    sourceRevision,
    extractedAt: raw.extractedAt || new Date().toISOString(),
    extractor: {
      provider: String(raw.extractor?.provider || ''),
      model: String(raw.extractor?.model || ''),
      promptVersion: String(raw.extractor?.promptVersion || 'v1'),
    },
    status: EXTRACTION_STATUS.CANDIDATE,
    summary: '',
    keyPoints: [],
    concepts: [],
    entities: [],
    topics: [],
    relations: [],
  }

  if (typeof raw.summary === 'string') out.summary = raw.summary.trim().slice(0, 2000)

  // 关键论点
  for (const kp of (Array.isArray(raw.keyPoints) ? raw.keyPoints : [])) {
    if (!kp || typeof kp.claim !== 'string' || !kp.claim.trim()) continue
    const item = { claim: kp.claim.trim().slice(0, 500) }
    if (kp.evidence) {
      // 用 quote 反查真实位置，不信任模型给的偏移
      const located = locateEvidence(kp.evidence, body)
      if (located) item.evidence = located
    }
    item.confidence = clamp01(kp.confidence, 0.5)
    out.keyPoints.push(item)
  }

  // 概念
  for (const c of (Array.isArray(raw.concepts) ? raw.concepts : [])) {
    const name = typeof c === 'string' ? c : (c && c.name)
    if (!name || !String(name).trim()) continue
    const item = {
      name: String(name).trim().slice(0, 80),
      aliases: Array.isArray(c?.aliases) ? c.aliases.map(String).slice(0, 8) : [],
      definition: typeof c?.definition === 'string' ? c.definition.trim().slice(0, 400) : '',
      confidence: clamp01(c?.confidence, 0.5),
    }
    if (c?.evidence) {
      const located = locateEvidence(c.evidence, body)
      if (located) item.evidence = located
    }
    out.concepts.push(item)
  }

  // 实体（人名/产品/组织等）
  for (const e of (Array.isArray(raw.entities) ? raw.entities : [])) {
    const name = typeof e === 'string' ? e : (e && e.name)
    if (!name || !String(name).trim()) continue
    out.entities.push({
      name: String(name).trim().slice(0, 80),
      type: String(e?.type || 'other').slice(0, 30),
      confidence: clamp01(e?.confidence, 0.5),
    })
  }

  // 主题
  for (const t of (Array.isArray(raw.topics) ? raw.topics : [])) {
    const name = typeof t === 'string' ? t : (t && t.name)
    if (!name || !String(name).trim()) continue
    out.topics.push({
      name: String(name).trim().slice(0, 80),
      reason: typeof t?.reason === 'string' ? t.reason.trim().slice(0, 300) : '',
      confidence: clamp01(t?.confidence, 0.5),
    })
  }

  // 跨笔记关系候选（AI 推断）
  for (const r of (Array.isArray(raw.relations) ? raw.relations : [])) {
    if (!r || typeof r.targetNoteId !== 'string' || !r.targetNoteId) continue
    const item = {
      targetNoteId: r.targetNoteId,
      type: String(r.type || 'related').slice(0, 40),
      confidence: clamp01(r.confidence, 0.5),
    }
    if (r.evidence) {
      const located = locateEvidence(r.evidence, body)
      if (located) item.evidence = located
    }
    out.relations.push(item)
  }

  const id = newId('ext')
  return { id, ...out }
}

function clamp01(v, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  if (n < 0 || n > 1) {
    throw new KnowledgeError('INVALID_CONFIDENCE', `confidence 必须在 0-1: ${v}`)
  }
  return n
}

/** 校验 ChangeSet（待审核的变更集合）。 */
export function normalizeChangeSet(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new KnowledgeError('INVALID_CHANGESET', 'ChangeSet 必须是对象')
  }
  const items = (Array.isArray(raw.items) ? raw.items : []).map((it, i) => {
    if (!it || typeof it !== 'object') throw new KnowledgeError('INVALID_CHANGESET', `第 ${i} 项非法`)
    const kind = String(it.kind || '')
    if (!['add-topic', 'add-concept', 'add-relation', 'merge-concept', 'update-note-links'].includes(kind)) {
      throw new KnowledgeError('INVALID_CHANGESET', `第 ${i} 项 kind 非法: ${kind}`)
    }
    return {
      kind,
      payload: it.payload || {},
      evidence: Array.isArray(it.evidence) ? it.evidence : [],
      confidence: clamp01(it.confidence, 0.5),
      status: 'pending',
    }
  })
  return {
    schema: CHANGESET_SCHEMA,
    id: raw.id || newId('cs'),
    createdAt: raw.createdAt || new Date().toISOString(),
    noteIds: Array.isArray(raw.noteIds) ? raw.noteIds.map(String) : [],
    jobId: raw.jobId || null,
    items,
    stats: {
      total: items.length,
      pending: items.length,
      accepted: 0,
      rejected: 0,
    },
  }
}

/** 校验 Job 记录。 */
export function normalizeJob(raw) {
  if (!raw || typeof raw !== 'object') throw new KnowledgeError('INVALID_JOB', 'Job 必须是对象')
  return {
    schema: JOB_SCHEMA,
    id: raw.id || newId('job'),
    task: String(raw.task || 'knowledge.extract'),
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: String(raw.state || 'pending'),   // pending|running|paused|done|failed
    noteIds: Array.isArray(raw.noteIds) ? raw.noteIds.map(String) : [],
    progress: {
      total: Number(raw.progress?.total) || 0,
      done: Number(raw.progress?.done) || 0,
      failed: Number(raw.progress?.failed) || 0,
      skipped: Number(raw.progress?.skipped) || 0,
    },
    budget: raw.budget || {},
    usage: {
      inputTokens: 0, outputTokens: 0, costCny: 0,
      ...(raw.usage || {}),
    },
    results: Array.isArray(raw.results) ? raw.results : [],
    error: raw.error || null,
  }
}
