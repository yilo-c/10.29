// T5 · 统一文档索引（SIYI-TIDY-T5-20261205）
// 三视图（笔记/导图/图谱）共用同一份索引，保证一致。
// 索引写到 knowledge/documents-index.json，带 TTL。
import fs from 'node:fs'
import path from 'node:path'
import { ingestDocuments } from './documents.mjs'

const INDEX_FILE = '/storage/emulated/0/思忆集/knowledge/documents-index.json'
const TTL_MS = 5 * 60 * 1000
let cache = null

/** 建索引（只算一次，TTL 内复用） */
export function getDocumentIndex({ force = false } = {}) {
  const now = Date.now()
  if (!force && cache && now - cache.at < TTL_MS) return cache.value
  // 尝试读磁盘缓存（跨进程复用）
  if (!force) {
    try {
      const j = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'))
      if (j && j.builtAtMs && now - j.builtAtMs < TTL_MS) {
        cache = { at: j.builtAtMs, value: j }
        return j
      }
    } catch {}
  }
  const ing = ingestDocuments()
  const value = {
    schema: 'siyi.documents-index/v1',
    builtAt: new Date().toISOString(),
    builtAtMs: now,
    stats: ing.stats,
    docs: ing.docs.map(d => ({
      uid: d.uid,
      source: d.source,
      kind: d.kind,
      title: d.title,
      summary: d.summary,
      folder: d.folder || '',
      tags: d.tags || [],
      domain: d.domain || '',
      path: d.path,
      mtimeMs: d.mtimeMs,
      contentHash: d.contentHash,
      noteId: d.source === 'vault' ? d.uid.replace(/^vault:/, '') : '',
      hasExtraction: d.hasExtraction,
      revisionMatch: d.revisionMatch,
      concepts: (d.concepts || []).map(c => ({ name: c.name, definition: c.definition || '', evidence: c.evidence || null })),
      keyPoints: (d.keyPoints || []).map(k => k.claim),
      zone: d.zone,
    })),
  }
  try {
    fs.mkdirSync(path.dirname(INDEX_FILE), { recursive: true })
    fs.writeFileSync(INDEX_FILE + '.tmp', JSON.stringify(value, null, 2))
    fs.renameSync(INDEX_FILE + '.tmp', INDEX_FILE)
  } catch {}
  cache = { at: now, value }
  return value
}

/** 按来源过滤 */
export function docsOf(index, source) {
  return index.docs.filter(d => !source || d.source === source)
}

/** 统一统计（三视图共用口径） */
export function unifiedStats(index) {
  const vault = docsOf(index, 'vault')
  const archive = docsOf(index, 'archive')
  const session = docsOf(index, 'session')
  return {
    total: index.docs.length,
    vault: vault.length,
    archive: archive.length,
    session: session.length,
    withExtraction: vault.filter(d => d.hasExtraction && d.revisionMatch).length,
    extractionCoverage: vault.length ? Math.round(vault.filter(d => d.hasExtraction && d.revisionMatch).length / vault.length * 100) : 0,
    withFolder: vault.filter(d => d.folder && d.folder !== 'null').length,
    withTags: vault.filter(d => d.tags && d.tags.length).length,
  }
}
