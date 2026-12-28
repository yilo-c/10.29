// K2：审核发布层——只发布 accepted 且证据匹配当前 revision 的语义关系
// 输出独立语义图，不污染结构图（双链/标签）
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function contentHashOf(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/** 解析 vault 笔记 frontmatter 得到正文与 revision */
function readNote(vault, id) {
  // 找 id.md（跨 YYYY/YYYY-MM 目录）
  const y = new Date().toISOString().slice(0, 4)
  // 优先扫当年，再全库兜底
  const dirs = []
  for (const d of fs.readdirSync(vault)) {
    const p = path.join(vault, d)
    if (fs.statSync(p).isDirectory()) for (const m of fs.readdirSync(p)) dirs.push(path.join(p, m))
  }
  dirs.sort((a, b) => (b.includes(y) ? 1 : 0) - (a.includes(y) ? 1 : 0))
  for (const d of dirs) {
    const f = path.join(d, id + '.md')
    if (!fs.existsSync(f)) continue
    const txt = fs.readFileSync(f, 'utf8')
    const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(txt)
    if (!fm) return { meta: {}, body: txt, revision: contentHashOf(txt) }
    const meta = {}
    for (const line of fm[1].split('\n')) {
      const m = /^(\w+):\s*(.*)$/.exec(line)
      if (m) meta[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
    return { meta, body: fm[2], revision: contentHashOf(txt) }
  }
  return null
}

/** 校验 evidence.quote 是否在正文中（原样或去空白） */
function evidenceValid(ev, body) {
  if (!ev || typeof ev.quote !== 'string' || !ev.quote.trim()) return false
  const norm = (s) => String(s).replace(/\s+/g, '')
  return norm(body).includes(norm(ev.quote))
}

/**
 * 构建已审核语义图
 * @param root knowledge 根目录
 * @param vault vault 根目录
 * @returns { nodes, edges, stats }
 */
export function buildSemanticGraph(root, vault) {
  const extRoot = path.join(root, 'extractions')
  const nodes = new Map()
  const edges = []
  const stats = { scanned: 0, accepted: 0, revisionOk: 0, evidenceOk: 0, published: 0, skipped: [] }

  if (!fs.existsSync(extRoot)) return { nodes: [], edges: [], stats }

  for (const noteId of fs.readdirSync(extRoot)) {
    const dir = path.join(extRoot, noteId)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      stats.scanned++
      let ex
      try { ex = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { continue }
      // 只发布已审核
      if (ex.status !== 'accepted') { stats.skipped.push({ noteId, reason: 'not_accepted' }); continue }
      stats.accepted++
      const note = readNote(vault, ex.sourceNoteId || noteId)
      if (!note) { stats.skipped.push({ noteId, reason: 'note_missing' }); continue }
      if (note.revision !== ex.sourceRevision) { stats.skipped.push({ noteId, reason: 'revision_mismatch' }); continue }
      stats.revisionOk++

      const eid = ex.sourceNoteId || noteId
      if (!nodes.has('note:' + eid)) nodes.set('note:' + eid, { id: 'note:' + eid, type: 'note', refId: eid, title: note.meta.title || eid })
      for (const c of (ex.concepts || [])) {
        if (!c.name) continue
        if (!evidenceValid(c.evidence, note.body)) { stats.skipped.push({ noteId, reason: 'evidence_mismatch', concept: c.name }); continue }
        stats.evidenceOk++
        const cid = 'concept:' + c.name
        if (!nodes.has(cid)) nodes.set(cid, { id: cid, type: 'concept', label: c.name, definition: c.definition || '' })
        edges.push({ from: cid, to: 'note:' + eid, type: 'has-concept', evidence: c.evidence })
      }
      stats.published++
    }
  }
  return { nodes: [...nodes.values()], edges, stats }
}
