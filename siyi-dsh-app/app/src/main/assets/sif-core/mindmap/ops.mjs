// M5 · 思维导图：增量归位 + 手动编辑/锁定 + 数据迁移
// SIYI-MIND-M5-20261201
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { prepareNotes, validateTree, treeRevision } from './prepare.mjs'

const TREE_FILE = '/storage/emulated/0/思忆集/knowledge/mindmaps/mm-all-notes.json'
const AUDIT_DIR = '/storage/emulated/0/思忆集/knowledge/mindmaps/audit'
const LOG = (m) => { try { process.stdout.write('[mindmap-ops] ' + m + '\n') } catch {} }

function readTree() { try { return JSON.parse(fs.readFileSync(TREE_FILE, 'utf8')) } catch { return null } }
function writeTree(tree) {
  fs.mkdirSync(path.dirname(TREE_FILE), { recursive: true })
  fs.writeFileSync(TREE_FILE + '.tmp', JSON.stringify(tree, null, 2))
  fs.renameSync(TREE_FILE + '.tmp', TREE_FILE)
}
function audit(op, detail) {
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true })
    const rec = { at: new Date().toISOString(), op, detail }
    fs.appendFileSync(path.join(AUDIT_DIR, 'ops.jsonl'), JSON.stringify(rec) + '\n')
  } catch {}
}
function walkNodes(node, fn, parent = null) {
  fn(node, parent)
  for (const c of (node.children || [])) walkNodes(c, fn, node)
}

/**
 * 迁移：给叶子补 noteId（按当前 index→noteId 映射）。
 * 幂等：已有 noteId 的不动。
 */
export function migrateNoteIds(tree, items) {
  // 阶段 A2：按 noteId 反查 uid（index 不可靠，noteId 对 vault 稳定）
  const byNoteId = new Map(items.filter(i => i.noteId).map(i => [i.noteId, i]))
  let added = 0, dead = 0
  walkNodes(tree.root, n => {
    if (n.uid) return
    const it = n.noteId ? byNoteId.get(n.noteId) : null
    if (it && it.uid) { n.uid = it.uid; n.source = it.source; n.path = it.path; added++ }
    else if (n.id || n.noteId) { n.dead = true; dead++ }
  })
  if (added || dead) { tree.revision = treeRevision(tree.root); writeTree(tree); audit('migrate-uids', { added, dead }) }
  return { added, dead }
}

// 中文 2-gram + 英文数字串，零依赖分词
function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  for (const m of s.matchAll(/[a-z0-9]+/g)) if (m[0].length >= 2) out.push(m[0])
  const cjk = s.replace(/[^\u4e00-\u9fa5]+/g, ' ')
  for (const seg of cjk.split(/\s+/)) {
    if (seg.length < 2) continue
    for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2))
  }
  return out
}

/** 收集每个主题节点的词频（叶子标题 + 子主题名） */
function collectTopics(tree) {
  const topics = []
  walkNodes(tree.root, n => {
    if (n.id) return // 叶子
    const terms = []
    terms.push(...tokenize(n.name || ''))
    for (const c of (n.children || [])) {
      if (c.id) terms.push(...tokenize(c.title || ''))
      else terms.push(...tokenize(c.name || ''))
    }
    const tf = {}
    for (const t of terms) tf[t] = (tf[t] || 0) + 1
    const pathParts = []
    // 用 name 链作为标识
    function findPath(root, target, acc) {
      if (root === target) return acc
      for (const c of (root.children || [])) {
        const r = findPath(c, target, acc.concat(c.name || c.title || c.id))
        if (r) return r
      }
      return null
    }
    topics.push({ node: n, tf, path: findPath(tree.root, n, [])?.join('/') || n.name, size: terms.length })
  })
  return topics
}

/** 关键词匹配：新笔记 → 最合适的主题 */
export function classify(note, tree) {
  const topics = collectTopics(tree)
  const tokens = tokenize((note.title || '') + ' ' + (note.tags || []).join(' ') + ' ' + (note.material || '').slice(0, 200))
  const tf = {}
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1
  let best = null, bestScore = 0
  for (const tp of topics) {
    let score = 0
    for (const [t, c] of Object.entries(tp.tf)) if (tf[t]) score += Math.min(c, 3) * tf[t]
    score = score / Math.sqrt(tp.size || 1)
    if (score > bestScore) { bestScore = score; best = tp }
  }
  return bestScore >= 2 ? { topic: best, score: bestScore } : null
}

/** 找树里已覆盖的 noteId */
function coveredIds(tree) {
  const set = new Set()
  walkNodes(tree.root, n => { if (n.uid) set.add(n.uid) })
  return set
}

/**
 * 增量归位主流程。新笔记按关键词挂入已有主题，挂不进的进「待归档」。
 * 跳过 locked 主题（用户手动锁定，自动不动）。
 */
export function runIncremental() {
  const tree = readTree()
  if (!tree) return { ok: false, error: '树不存在' }
  const items = prepareNotes()
  migrateNoteIds(tree, items)
  const have = coveredIds(tree)
  const pending = items.filter(i => !have.has(i.uid))

  // SIYI-MIND-PRUNE-20261219：清理已删除笔记在树里留下的叶子。
  // 只清 vault:/archive: 文档叶子（session/series 由 session-scan 生成，不在 prepareNotes 里，不能动）。
  // 锁定节点（locked）不清，避免用户手工锁定后被自动删除。
  const liveUids = new Set(items.map(i => i.uid))
  let removed = 0
  ;(function pruneDeleted(n) {
    if (!n.children) return
    const keep = []
    for (const c of n.children) {
      const u = String(c.uid || '')
      const isDoc = u.startsWith('vault:') || u.startsWith('archive:')
      if (isDoc && !c.locked && !liveUids.has(u)) { removed++; continue }
      pruneDeleted(c)
      keep.push(c)
    }
    n.children = keep
  })(tree.root)
  if (removed) LOG('  已摘除已删除笔记的叶子 ' + removed + ' 个')

  if (!pending.length && !removed) {
    // SIYI-VALIDATE-SCOPE-20261221：即使没有新笔记/无删除，也刷新一次校验，
    // 让旧的误报（series/session 被当幻觉 uid）在下一次调用时被清掉。
    try { tree.validation = validateUidTree(tree, items); writeTree(tree) } catch {}
    return { ok: true, added: 0, unclassified: 0, message: '无新笔记', validation: tree.validation }
  }

  // 找/建「待归档」分支（只在有新笔记时才需要；纯清理不新建空分支）
  let bucket = null
  if (pending.length) {
    walkNodes(tree.root, n => { if (!n.id && (n.name === '待归档' || n.lockedBucket)) bucket = n })
    if (!bucket) {
      bucket = { name: '待归档', summary: '新增笔记，待归入合适主题', children: [], autoBucket: true }
      tree.root.children.push(bucket)
    }
  }

  let added = 0, classified = 0
  for (const note of pending) {
    const hit = classify(note, tree)
    const leaf = { uid: note.uid, source: note.source, path: note.path, title: note.title, auto: true }
    if (hit && !hit.topic.node.locked) {
      hit.topic.node.children.push(leaf)
      classified++
    } else {
      bucket.children.push(leaf)
    }
    added++
  }
  // 摘掉迁移时标记的 dead 叶子（非法 ID，点开报 400）
  let pruned = 0
  ;(function prune(n) {
    if (!n.children) return
    const keep = []
    for (const c of n.children) { if (c.dead) { pruned++; continue } prune(c); keep.push(c) }
    n.children = keep
  })(tree.root)
  if (pruned) LOG(`  已摘除 dead 叶子 ${pruned} 个`)
  tree.revision = treeRevision(tree.root)
  // 树已是 uid 形态，用 uid 校验（validateTree 按 index 校验，不适用增量后的树）
  tree.validation = validateUidTree(tree, items)
  writeTree(tree)
  audit('incremental', { added, classified, unclassified: added - classified, removed })
  LOG(`增量归位 ${added} 篇（归类 ${classified}，待归档 ${added - classified}）`)
  return { ok: true, added, classified, unclassified: added - classified, removed, validation: tree.validation }
}

/**
 * 手动编辑：rename / summary / lock / unlock / move / delete / reclassify
 * 改动直接写树，留 audit 记录；锁定的节点增量归位会跳过。
 */
export function applyEdit(op) {
  const tree = readTree()
  if (!tree) return { ok: false, error: '树不存在' }
  if (op.expectedRevision && op.expectedRevision !== tree.revision) {
    return { ok: false, error: 'CONFLICT: 树已被修改', actual: tree.revision }
  }
  const targetPath = op.path
  if (!targetPath) return { ok: false, error: '缺 path' }
  // 按 name 路径找节点
  function findByPath(root, parts) {
    if (!parts.length) return root
    const next = parts[0]
    for (const c of (root.children || [])) if ((c.name || c.title || c.id) === next) return findByPath(c, parts.slice(1))
    return null
  }
  const node = findByPath(tree.root, targetPath.split('/').filter(Boolean))
  if (!node) return { ok: false, error: '节点未找到: ' + targetPath }
  switch (op.type) {
    case 'rename': {
      // SIYI-MIND-G-20261205：新节点（series/sessionGroup/sessionLeaf）只有 title 字段
      const nv = String(op.value || '').slice(0, 40)
      if (node.name !== undefined) node.name = nv
      else node.title = nv
      node.locked = true   // 改名后锁定，防 AI 重建覆盖用户改动
      break
    }
    case 'summary': node.summary = String(op.value || '').slice(0, 300); node.locked = true; break
    case 'lock': node.locked = true; break
    case 'unlock': node.locked = false; break
    case 'delete': {
      // 从父节点移除
      let removed = false
      walkNodes(tree.root, (n) => {
        if (removed) return
        const i = (n.children || []).indexOf(node)
        if (i >= 0) { n.children.splice(i, 1); removed = true }
      })
      if (!removed) return { ok: false, error: '无法删除根节点' }
      break
    }
    case 'move': {
      const destParts = String(op.target || '').split('/').filter(Boolean)
      const dest = findByPath(tree.root, destParts)
      if (!dest || dest.id) return { ok: false, error: '目标主题不存在' }
      // 先摘除
      let removed = false
      walkNodes(tree.root, (n) => {
        if (removed) return
        const i = (n.children || []).indexOf(node)
        if (i >= 0) { n.children.splice(i, 1); removed = true }
      })
      if (!removed) return { ok: false, error: '源节点未找到' }
      dest.children.push(node)
      break
    }
    default: return { ok: false, error: '未知 op: ' + op.type }
  }
  tree.revision = treeRevision(tree.root)
  writeTree(tree)
  audit('edit-' + op.type, { path: targetPath, value: op.value, target: op.target })
  return { ok: true, revision: tree.revision }
}

export const OPS = { TREE_FILE, AUDIT_DIR }

/** uid 形态树的校验：uid 唯一、标题对应、无遗漏 */
export function validateUidTree(tree, items) {
  const errors = []
  const byUid = new Map(items.map(i => [i.uid, i]))
  const seen = new Set()
  let leafCount = 0, branchCount = 0
  walkNodes(tree.root, n => {
    if (n.uid) {
      // SIYI-VALIDATE-SCOPE-20261221：树里还有 session-scan 生成的 series/sessionGroup/session 节点，
      // 它们不在 prepareNotes()（vault+archive）文档集合里，不属于「幻觉 uid」；
      // 只对 vault:/archive: 文档叶子做集合校验（与 runIncremental 的 prune 口径一致）。
      const u = String(n.uid)
      const isDocUid = u.startsWith('vault:') || u.startsWith('archive:')
      leafCount++
      if (!isDocUid) return
      if (!byUid.has(u)) { errors.push("幻觉 uid " + u); return }
      if (seen.has(n.uid)) errors.push("重复 uid " + n.uid)
      seen.add(n.uid)
      const it = byUid.get(n.uid)
      // SIYI-TITLEWARN-20261221：AI 重写标题（titleSource==='ai'）后与扫描原题不同是预期，
      // 不再误报「标题不符」；仅对非 AI 改写节点做严格比对。
      if (it && n.title !== it.title && n.titleSource !== 'ai') errors.push("标题不符 " + n.uid)
    } else if (n.children) { if (!n.name) errors.push("主题缺 name") }
  })
  for (const it of items) if (!seen.has(it.uid)) errors.push("遗漏 " + it.uid)
  return { ok: errors.length === 0, errors: errors.slice(0, 30), stats: { nodes: items.length, leafCount, branchCount, covered: seen.size } }
}
