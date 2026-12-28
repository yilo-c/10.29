// M1 · 思维导图：文本准备 + 分批 + prompt + 校验器
// 阶段 A2 重写（SIYI-MIND-UID-20261204）：uid 为权威身份，序号仅为一次性 AI 输入别名。
// 数据源统一走 scan.mjs（vault + 忆集 md），非法 ULID 不再伪造。
import crypto from 'node:crypto'
import { scanAll, SCAN_SCHEMA } from './scan.mjs'

export const MIND_SCHEMA = 'siyi.mindmap/v1'
export { SCAN_SCHEMA }
const BATCH_SIZE = 40          // 阶段 C：26 → 40
const MAX_TITLE_CHARS = 120
const BODY_CHARS = 600
const MAX_TOP_BRANCHES = 10    // 阶段 C：25 → 35
const MIN_DEPTH = 2

/**
 * 统一文档准备。返回带 index（一次性 AI 别名）与 uid（权威身份）的 items。
 * 每项：{ index, uid, source, zone, path, title, summary, kind, domain, sensitivity }
 * 序号按 uid 稳定排序后分配，目录顺序变化不影响 uid。
 */
export function prepareNotes(limit = 0) {
  const scan = scanAll()
  // 按 uid 排序，保证同样内容每次得到同样序号
  const docs = scan.docs.slice().sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
  const items = []
  for (const d of docs) {
    items.push({
      index: 'N' + String(items.length + 1).padStart(3, '0'),
      uid: d.uid,
      noteId: d.source === 'vault' ? d.uid.replace(/^vault:/, '') : '',  // 向后兼容前端
      source: d.source,
      zone: d.zone,
      path: d.path,
      title: String(d.title || '').slice(0, MAX_TITLE_CHARS) || '未命名',
      folder: '',
      tags: [],
      hasSummary: false,
      summary: d.summary || '',
      material: d.summary || '',
      kind: d.kind,
      domain: d.domain,
      sensitivity: d.sensitivity,
    })
    if (limit && items.length >= limit) break
  }
  return items
}

/** 扫描诊断（problems / duplicates / 归档目录），供报告与 UI 使用 */
export function scanDiagnostics() {
  const s = scanAll()
  return { problems: s.problems, duplicates: s.duplicates, archiveDirs: s.archiveDirs, stats: s.stats }
}

/** 分批 */
export function batchItems(items, size = BATCH_SIZE) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** 分组阶段 prompt：只分组，不起名 */
export function buildGroupPrompt(batch) {
  const lines = batch.map(it => `${it.index} | ${it.source} | ${it.title} | ${(it.material || '').slice(0, 200)}`).join('\n')
  return `【任务】把下面的文档按"主题相近"分组。只输出JSON，不解释不调工具。

【硬约束】
1. members 只能用输入里出现的索引号（如 N001），禁止编造
2. 每篇文档只能出现在一个组里（不重复、不遗漏）
3. 每组 2-8 篇；太少或太多都不合适
4. 只分组，不要给组起名（名字统一在下一步生成）
5. source=vault 是笔记，source=archive 是忆集文档（方案/报告/日报），可混在同一主题组

格式：{"groups":[{"members":["N001","N002"]}, ...]}

【文档清单】
${lines}`
}

/** 全局命名+总结+建树 prompt */
export function buildTreePrompt(groupSummaries, items) {
  const idxMap = items.map(it => `${it.index} | ${it.source} | ${it.title}`).join('\n')
  return `【任务】根据分组结果生成归类树。层级由内容决定：内容多/复杂的分支可以 4-6 层，内容少的 2 层即可。只输出JSON，不解释不调工具。

【硬约束】
1. 叶子 id 只能用【索引对照表】里存在的索引号，禁止编造
2. 每个索引号在全树中恰好出现一次（不重复、不遗漏）
3. 根下面必须有 3-10 个一级主题（按内容大类）；禁止把同类内容拆成并列一级主题（例：所有求职内容归到同一个"求职"主题下，内部再分子主题）
4. 叶子是文档：id 用索引号，title 必须逐字复制【索引对照表】里的原标题，禁止改写
5. 主题节点要有 name（8字以内）和 summary（1-2句，基于 members 内容）

格式：
{"root":{"name":"我的信息","children":[
  {"name":"主题名","summary":"...","children":[
    {"name":"子主题","summary":"...","children":[{"id":"N001","title":"原标题"}]}
  ]}
]}}

【分组结果（已含内容摘要）】
${groupSummaries}

【索引对照表（title 必须逐字复制）】
${idxMap}`
}

/**
 * 校验树。uid 为权威身份；index 仅用于本轮比对。
 * 返回 { ok, errors[], stats }
 */
export function validateTree(tree, items, opts = {}) {
  const minDepth = opts.minDepth ?? MIN_DEPTH
  const errors = []
  const byIndex = new Map(items.map(i => [i.index, i]))
  const titleByIndex = new Map(items.map(i => [i.index, i.title]))
  const seenIndex = new Set()
  const seenUid = new Set()
  let maxDepth = 0, leafCount = 0, branchCount = 0

  function walk(node, depth, pathStr) {
    maxDepth = Math.max(maxDepth, depth)
    if (node.id || node.uid) {
      leafCount++
      // 挂载节点（series/sessionGroup/sessionLeaf）只有 uid，不参与 index 校验
      if (!node.id) {
        if (seenUid.has(node.uid)) errors.push(`${pathStr}: 重复 uid ${node.uid}`)
        seenUid.add(node.uid)
        if (node.children && node.children.length) errors.push(`${pathStr}: 挂载叶子不该有 children`)
        return
      }
      const it = byIndex.get(node.id)
      if (!it) { errors.push(`${pathStr}: 幻觉索引 ${node.id}`); return }
      if (seenIndex.has(node.id)) errors.push(`${pathStr}: 重复索引 ${node.id}`)
      seenIndex.add(node.id)
      if (it.uid) {
        if (seenUid.has(it.uid)) errors.push(`${pathStr}: 重复 uid ${it.uid}`)
        seenUid.add(it.uid)
      }
      if (node.title !== titleByIndex.get(node.id)) errors.push(`${pathStr}: 标题被改写 (${node.title} != ${titleByIndex.get(node.id)})`)
      if (node.children && node.children.length) errors.push(`${pathStr}: 叶子不该有 children`)
      return
    }
    if (!node.name && !node.title) errors.push(`${pathStr}: 缺 name`)
    if (node.children) {
      if (depth === 1) branchCount++
      if (depth >= 1 && node.children.length === 0) errors.push(`${pathStr}: 空主题`)
      node.children.forEach((c, i) => walk(c, depth + 1, `${pathStr}/${c.name || c.id || i}`))
    } else if (depth < 2) errors.push(`${pathStr}: 非叶子节点缺 children`)
  }

  try {
    if (!tree || !tree.root) errors.push('无 root')
    else walk(tree.root, 0, 'root')
  } catch (e) { errors.push('树遍历异常: ' + e.message) }

  for (const it of items) if (!seenIndex.has(it.index)) errors.push(`遗漏 ${it.index} (${it.title.slice(0, 20)})`)

  if (maxDepth < minDepth) errors.push(`层级不足: ${maxDepth} < ${minDepth}`)
  if (branchCount > MAX_TOP_BRANCHES) errors.push(`一级主题过多: ${branchCount} > ${MAX_TOP_BRANCHES}`)
  if (branchCount < 3) errors.push(`一级主题过少: ${branchCount} < 3`)

  return {
    ok: errors.length === 0,
    errors: errors.slice(0, 50),
    stats: { nodes: items.length, leafCount, branchCount, maxDepth, covered: seenIndex.size },
  }
}

/** 计算树的 revision */
export function treeRevision(tree) {
  return crypto.createHash('sha256').update(JSON.stringify(tree)).digest('hex').slice(0, 16)
}

// C2: 同类主题未合并检测（一级主题名关键词重合）
export function detectSiblings(tree) {
  const FAMILY = {
    // 仅保留"本质是同一件事"的族；不同角度的主题不算同类
    '求职岗位': ['岗位扫描','双线扫描','数据中心岗','闲岗监控','测试验证岗','特发求职','职业路径','岗位核实','岗位深挖'],
  }
  const hits = []
  for (const [family, keys] of Object.entries(FAMILY)) {
    const matched = (tree.root?.children || []).filter(c => keys.some(k => (c.name || '').includes(k)))
    if (matched.length >= 2) hits.push({ family, names: matched.map(c => c.name) })
  }
  return hits
}

export const CONFIG = { BATCH_SIZE, BODY_CHARS, MAX_TOP_BRANCHES, MIN_DEPTH, detectSiblings }
