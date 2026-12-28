// M3 · 思维导图 HTTP 处理器（无状态，供 siyi-vault.js 调用）
// SIYI-MIND-M3-20261201
import fs from 'node:fs'
import path from 'node:path'
import { MIND_SCHEMA, treeRevision, validateTree, prepareNotes } from './prepare.mjs'
// SIYI-MIND-M5-20261201
import { runIncremental, applyEdit } from './ops.mjs'

const OUT_DIR = '/storage/emulated/0/思忆集/knowledge/mindmaps'
const OUT_FILE = path.join(OUT_DIR, 'mm-all-notes.json')
const LOG = (m) => { try { process.stdout.write('[mindmap-route] ' + m + '\n') } catch {} }

function readTree() {
  try {
    if (!fs.existsSync(OUT_FILE)) return null
    return JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'))
  } catch { return null }
}

/** GET /siyi-vault/mindmap → 读树 */
export function handleMindmapGet(url) {
  const tree = readTree()
  if (!tree) return { ok: true, needsBuild: true, reason: '尚未生成思维导图' }
  // 校验 revision 与内容一致（防篡改）
  const actual = treeRevision(tree.root)
  return {
    ok: true,
    needsBuild: false,
    schema: tree.schema,
    mapId: tree.mapId,
    revision: tree.revision,
    builtAt: tree.builtAt,
    validation: tree.validation,
    root: tree.root,
    staleCheck: actual === tree.revision,
  }
}

/** GET /siyi-vault/mindmap-status → 状态摘要（不含全文，快速） */
export function handleMindmapStatus() {
  const tree = readTree()
  if (!tree) return { ok: true, built: false }
  const items = prepareNotes()
  return {
    ok: true, built: true,
    revision: tree.revision, builtAt: tree.builtAt,
    leafCount: tree.validation?.stats?.leafCount || 0,
    branchCount: tree.validation?.stats?.branchCount || 0,
    currentNotes: items.length,
    // 新增笔记数 = 当前笔记 - 树里的叶子数（粗略；精确靠 incremental）
    pendingNotes: Math.max(0, items.length - (tree.validation?.stats?.leafCount || 0)),
  }
}

/** POST /siyi-vault/mindmap/edit → 手动编辑节点（走提案，M5 完善；M3 先记录） */
export function handleMindmapEdit(body) {
  if (!body || !body.type) return { ok: false, error: '缺 type' }
  return applyEdit(body)
}

/** POST /siyi-vault/mindmap-incremental → 新笔记增量归位 */
export function handleMindmapIncremental() {
  return runIncremental()
}

export const MINDMAP_FILE = OUT_FILE
