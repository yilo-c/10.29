// T1 · 统一 Document 模型 + 摄取器（SIYI-TIDY-T1-20261205）
// 合并 vault/忆集/会话三个来源，输出同一种 Document。
// 纯本地、只读、零 AI 调用。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { scanAll, seriesPattern } from '../mindmap/scan.mjs'
import { scanSessions } from '../mindmap/session-scan.mjs'

export const DOC_SCHEMA = 'siyi.document/v1'
const VAULT = '/storage/emulated/0/思忆集/vault'
const KNOWLEDGE = '/storage/emulated/0/思忆集/knowledge'
const EXTRACTIONS = path.join(KNOWLEDGE, 'extractions')
const SESSIONS = '/storage/emulated/0/思忆集/knowledge/mindmaps/sessions.json'
const SERIES = '/storage/emulated/0/思忆集/knowledge/mindmaps/series.json'
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

/** 读某笔记的抽取结果（含 revision 匹配状态） */
function readExtraction(noteId, contentHash) {
  const dir = path.join(EXTRACTIONS, noteId)
  if (!fs.existsSync(dir)) return { hasExtraction: false, revisionMatch: false, summary: '', keyPoints: [], concepts: [] }
  let best = null
  for (const f of fs.readdirSync(dir)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      if (j.status !== 'accepted') continue
      const match = j.sourceRevision === contentHash
      if (!best || (match && !best.revisionMatch)) best = { j, match }
    } catch {}
  }
  if (!best) return { hasExtraction: false, revisionMatch: false, summary: '', keyPoints: [], concepts: [] }
  return {
    hasExtraction: true,
    revisionMatch: best.match,
    summary: best.j.summary || '',
    keyPoints: (best.j.keyPoints || []).map(k => ({ claim: k.claim, evidence: k.evidence })),
    concepts: (best.j.concepts || []).map(c => ({ name: c.name, definition: c.definition, evidence: c.evidence })),
  }
}

/** 读会话聚合（阶段 A 成果） */
function readSessionGroups() {
  try {
    const j = JSON.parse(fs.readFileSync(SESSIONS, 'utf8'))
    return j.groups || []
  } catch { return [] }
}
function readIndependent() {
  try { return JSON.parse(fs.readFileSync(SESSIONS, 'utf8')).independent || [] } catch { return [] }
}
function readSeries() {
  try { return JSON.parse(fs.readFileSync(SERIES, 'utf8')).series || [] } catch { return [] }
}

/**
 * 摄取全部来源 → 统一 Document 数组
 * @param {object} opts { includeSessions: boolean }
 */
/** 全文 sha256（与知识层 sourceRevision 同算法） */
function fullHash(file) {
  try { return sha(fs.readFileSync(file, 'utf8')) } catch { return '' }
}

export function ingestDocuments({ includeSessions = true } = {}) {
  const docs = []
  const scan = scanAll()

  // 1. vault + 忆集文档
  for (const d of scan.docs) {
    const fullPath = d.source === 'vault' ? path.join(VAULT, d.path) : ''
    const contentHash = fullPath ? fullHash(fullPath) : (d.contentHash || '')
    const ext = d.source === 'vault' ? readExtraction(d.uid.replace(/^vault:/, ''), contentHash) : { hasExtraction: false, revisionMatch: false, summary: '', keyPoints: [], concepts: [] }
    docs.push({
      schema: DOC_SCHEMA,
      uid: d.uid,
      source: d.source,                    // vault | archive
      zone: d.zone || (d.source === 'vault' ? 'active' : 'memory'),
      title: d.title,
      originalTitle: d.title,
      titleSource: 'original',
      summary: ext.summary || d.summary || '',
      keyPoints: ext.keyPoints,
      concepts: ext.concepts,
      tags: d.tags || [],
      folder: d.folder || '',
      domain: '',
      kind: d.kind || 'note',
      path: d.path,
      mtimeMs: d.mtimeMs || 0,
      bytes: d.bytes || 0,
      contentHash,
      hasExtraction: ext.hasExtraction,
      revisionMatch: ext.revisionMatch,
      links: [],
      series: null,
      quality: null,
      locked: false,
    })
  }

  // 2. 会话聚合节点（阶段 A 成果，已是结构化数据）
  if (includeSessions) {
    for (const g of readSessionGroups()) {
      docs.push({
        schema: DOC_SCHEMA, uid: g.uid, source: 'session', zone: 'active',
        title: g.title, originalTitle: g.title, titleSource: 'original',
        summary: g.summary || '', keyPoints: [], concepts: [],
        tags: [], folder: '', domain: g.category || '', kind: 'sessionGroup',
        path: '', mtimeMs: 0, bytes: 0, contentHash: '',
        hasExtraction: false, revisionMatch: false,
        links: [], series: null, quality: null, locked: false,
        count: g.count || 0, value: g.value || '',
      })
    }
    for (const x of readIndependent()) {
      docs.push({
        schema: DOC_SCHEMA, uid: x.uid, source: 'session', zone: 'active',
        title: x.title, originalTitle: x.originalTitle || x.title, titleSource: 'original',
        summary: x.summary || '', keyPoints: [], concepts: [],
        tags: [], folder: '', domain: x.category || '', kind: 'sessionLeaf',
        path: x.path || '', mtimeMs: 0, bytes: 0, contentHash: '',
        hasExtraction: false, revisionMatch: false,
        links: [], series: null, quality: null, locked: false,
      })
    }
  }

  // 3. 流水 series（阶段 B 成果）
  for (const s of readSeries()) {
    docs.push({
      schema: DOC_SCHEMA, uid: s.uid, source: 'archive', zone: 'memory',
      title: s.title, originalTitle: s.originalTitle || s.title, titleSource: 'original',
      summary: s.summary || '', keyPoints: [], concepts: [],
      tags: [], folder: '', domain: '', kind: 'series',
      path: '', mtimeMs: 0, bytes: 0, contentHash: '',
      hasExtraction: false, revisionMatch: false,
      links: [], series: { pattern: s.pattern || s.originalTitle, dateRange: s.dateRange || '', count: s.count || 0 },
      quality: null, locked: false,
    })
  }

  // 4. 去重（同 uid / 同 contentHash+title）
  const byUid = new Map(), byContent = new Map(), duplicates = []
  for (const d of docs) {
    if (byUid.has(d.uid)) { duplicates.push({ uid: d.uid, reason: 'duplicate-uid' }); continue }
    if (d.contentHash && d.title) {
      const ck = d.contentHash + '|' + d.title
      if (byContent.has(ck)) { duplicates.push({ uid: d.uid, reason: 'duplicate-content', of: byContent.get(ck) }); continue }
      byContent.set(ck, d.uid)
    }
    byUid.set(d.uid, d)
  }

  return {
    schema: DOC_SCHEMA,
    scannedAt: new Date().toISOString(),
    docs: [...byUid.values()],
    duplicates,
    stats: {
      total: byUid.size,
      vault: docs.filter(d => d.source === 'vault').length,
      archive: docs.filter(d => d.source === 'archive').length,
      session: docs.filter(d => d.source === 'session').length,
      duplicates: duplicates.length,
      emptySkipped: scan.emptySkipped,
    },
  }
}
