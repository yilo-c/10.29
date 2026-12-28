// 知识层聚合器：把 39 篇抽取结果聚合成可浏览的知识体系
//
// ── 与词频统计的区别 ──────────────────────────────────────
// analyze-concepts.mjs 只数词频，产出"哪些词出现多"。
// 这里产出真正的知识结构：
//   - 主题（Topic）：顶层分类，成员笔记
//   - 概念（Concept）：跨笔记复现的知识单元，带别名归一和证据
//   - 实体（Entity）：具体的人/产品/组织
//   - 每个节点都能追溯到源笔记 + revision + 证据
//
// ── 归一规则 ──────────────────────────────────────────────
// 大小写、空白、常见中英别名归一（DS/DeepSeek/深度求索）。
// 不自动合并语义相近但不同的概念——那是 AI 语义聚类的职责，
// 这里只做确定性的字符串归一，保证可复现、可审计。

import fs from 'node:fs'
import path from 'node:path'
import { createKnowledgeStore } from './store.mjs'

export const KNOWLEDGE_MAP_SCHEMA = 'siyi.knowledge-map/v1'

// 加载已审核的概念别名映射（member -> canonical）
function loadAliases(root) {
  try {
    const p = path.join(root, 'concept-aliases.json')
    return JSON.parse(fs.readFileSync(p, 'utf8')).aliases || {}
  } catch { return {} }
}

// 别名表：确定性归一（不做模糊语义合并）
const ALIASES = {
  'deepseek': 'DeepSeek',
  'ds': 'DeepSeek',
  '深度求索': 'DeepSeek',
  'siyi': '思忆集',
  'siyiji': '思忆集',
  'kg': '知识图谱',
  'knowledgegraph': '知识图谱',
  'workbuddy': 'WorkBuddy',
  'dsh': 'DSH',
  'hacker news': 'Hacker News',
  'hn': 'Hacker News',
  'infoq': 'InfoQ',
  'infoq中文': 'InfoQ 中文',
  'sspai': '少数派',
  'sspai.com': '少数派',
  'ruanyifeng': '阮一峰',
  'ruanyifeng.com': '阮一峰',
}

function normalizeName(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ')
  const key = s.toLowerCase().replace(/\s/g, '')
  if (ALIASES[key]) return ALIASES[key]
  if (ALIASES[s.toLowerCase()]) return ALIASES[s.toLowerCase()]
  return s
}

function keyOf(name) {
  return normalizeName(name).toLowerCase().replace(/\s/g, '')
}

/**
 * 从知识层构建知识地图。
 *
 * @param store createKnowledgeStore 实例
 * @param options.minConceptNotes 概念至少出现在几篇笔记才入选（默认2）
 */
export function buildKnowledgeMap(store, { minConceptNotes = 2 } = {}) {
  const aliases = loadAliases(store.root)
  const files = []
  const extRoot = path.join(store.root, 'extractions')
  for (const noteId of fs.readdirSync(extRoot)) {
    const d = path.join(extRoot, noteId)
    if (!fs.statSync(d).isDirectory()) continue
    for (const f of fs.readdirSync(d)) {
      if (!f.endsWith('.json')) continue
      const ex = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))
      // 只要 accepted 或 candidate，排除 stale
      if (ex.status === 'stale') continue
      files.push(ex)
    }
  }

  // 每个 noteId 只取最新 revision 的抽取
  const latest = new Map()
  for (const ex of files) {
    const cur = latest.get(ex.sourceNoteId)
    if (!cur || ex.extractedAt > cur.extractedAt) latest.set(ex.sourceNoteId, ex)
  }
  const extractions = [...latest.values()]

  const conceptMap = new Map()
  const topicMap = new Map()
  const entityMap = new Map()

  function add(map, item, ex, evidence) {
    if (!item || !item.name) return
    // 应用已审核的别名归一（member -> canonical）
    const rawName = normalizeName(item.name)
    const name = aliases[rawName] ? normalizeName(aliases[rawName]) : rawName
    const k = keyOf(name)
    if (!map.has(k)) {
      map.set(k, {
        id: k,
        name,
        aliases: new Set(),
        definition: item.definition || '',
        notes: new Map(),   // noteId -> { revision, evidence[], confidence[] }
        confidence: [],
      })
    }
    const node = map.get(k)
    if (item.aliases) for (const a of item.aliases) node.aliases.add(String(a))
    if (item.definition && !node.definition) node.definition = item.definition
    node.confidence.push(Number(item.confidence) || 0.5)
    if (!node.notes.has(ex.sourceNoteId)) {
      node.notes.set(ex.sourceNoteId, { revision: ex.sourceRevision, evidence: [], confidence: [] })
    }
    const nt = node.notes.get(ex.sourceNoteId)
    if (evidence) nt.evidence.push(evidence)
    nt.confidence.push(Number(item.confidence) || 0.5)
  }

  for (const ex of extractions) {
    const kpEvidence = (ex.keyPoints || []).filter(k => k.evidence).map(k => k.evidence)
    // 优先用概念自己的 evidence；没有才回退到 keyPoints（兼容旧数据）
    for (const c of (ex.concepts || [])) add(conceptMap, c, ex, c.evidence || kpEvidence[0] || null)
    for (const t of (ex.topics || [])) add(topicMap, t, ex, null)
    for (const e of (ex.entities || [])) add(entityMap, e, ex, null)
  }

  function toNodes(map, minNotes) {
    return [...map.values()]
      .map(node => {
        const notes = [...node.notes.entries()].map(([noteId, info]) => ({
          noteId,
          revision: info.revision,
          evidence: info.evidence.slice(0, 3),
        }))
        return {
          id: node.id,
          name: node.name,
          aliases: [...node.aliases].filter(a => normalizeName(a) !== node.name),
          definition: node.definition,
          noteCount: notes.length,
          notes,
          confidence: node.confidence.reduce((a, b) => a + b, 0) / node.confidence.length,
        }
      })
      .filter(n => n.noteCount >= minNotes)
      .sort((a, b) => b.noteCount - a.noteCount || a.name.localeCompare(b.name))
  }

  const topics = toNodes(topicMap, 2)
  const concepts = toNodes(conceptMap, minConceptNotes)
  const entities = toNodes(entityMap, 2)

  // 主题-概念关联：概念出现在哪些主题下的笔记里
  const topicConcepts = new Map()
  for (const topic of topics) {
    const topicNoteIds = new Set(topic.notes.map(n => n.noteId))
    const linked = concepts
      .filter(c => c.notes.some(n => topicNoteIds.has(n.noteId)))
      .map(c => c.id)
    topicConcepts.set(topic.id, linked)
  }

  const stats = {
    extractions: extractions.length,
    topics: topics.length,
    concepts: concepts.length,
    entities: entities.length,
    traceableNotes: new Set(extractions.map(e => e.sourceNoteId)).size,
    evidenceTotal: concepts.reduce((s, c) => s + c.notes.reduce((t, n) => t + n.evidence.length, 0), 0),
  }

  return {
    schema: KNOWLEDGE_MAP_SCHEMA,
    createdAt: new Date().toISOString(),
    stats,
    topics: topics.map(t => ({ ...t, conceptIds: topicConcepts.get(t.id) || [] })),
    concepts,
    entities,
  }
}
