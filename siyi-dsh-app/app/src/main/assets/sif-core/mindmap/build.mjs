// M2 · 思维导图：AI 编排（分批分组 → 全局建树 → 校验重试）
// SIYI-MIND-M2-20261201
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { prepareNotes, batchItems, buildGroupPrompt, buildTreePrompt, validateTree, treeRevision, detectSiblings, MIND_SCHEMA, CONFIG } from './prepare.mjs'

const OUT_DIR = '/storage/emulated/0/思忆集/knowledge/mindmaps'
const OUT_FILE = path.join(OUT_DIR, 'mm-all-notes.json')
const LOG = (m) => { try { process.stdout.write('[mindmap] ' + m + '\n') } catch {} }

function post(pathname, body, timeout = 300000) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: 3180, path: pathname, method: 'POST', timeout,
      headers: { 'Content-Type': 'application/json' } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }))
    })
    r.on('error', reject); r.on('timeout', () => { r.destroy(); reject(new Error('timeout')) })
    r.write(JSON.stringify(body)); r.end()
  })
}

/** 调模型一次，返回文本 */
async function callModel(cand, prompt, timeoutMs) {
  const r = await post('/siyi-bench/run', {
    provider: cand.provider, model: cand.model,
    prompt, timeoutMs, earlyExitOnJson: true,
  }, timeoutMs + 30000)
  let j
  try { j = JSON.parse(r.body) } catch { throw new Error('非JSON响应: ' + r.body.slice(0, 120)) }
  if (!j.ok) throw new Error(j.error || 'HTTP ' + r.status)
  return j.text
}

/** 从 AI 文本里抠出第一个 JSON 对象 */
function extractJson(text) {
  if (!text) return null
  let cleaned = text.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '')
  // 常见前导说明文字：从第一个 { 开始
  const start = cleaned.indexOf('{')
  if (start < 0) return null
  cleaned = cleaned.slice(start)
  // 括号配对扫描（忽略字符串内的括号），取第一个完整对象
  let depth = 0, inStr = false, esc = false
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (c === '\\') { esc = true; continue }
      if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; continue }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(cleaned.slice(0, i + 1)) } catch (e) {
          // 配对成功但解析失败：可能是引号问题，尝试宽松修复
          try { return JSON.parse(cleaned.slice(0, i + 1).replace(/,s*}/g, '}')) } catch {}
        }
        return null
      }
    }
  }
  return null
}

/** 降级链候选（与 quota-policy v5 一致） */
const FALLBACKS = [
  { provider: 'workbuddy', model: 'hy4flash-free' },
  { provider: 'buddy', model: 'hy4flash-free' },
  { provider: 'workbuddy', model: 'hy3' },
  { provider: 'buddy', model: 'hy3' },
]

/** 带降级的调用：依次尝试候选 */
async function callWithFallback(prompt, attemptIdx = 0, timeoutMs = 240000) {
  const start = attemptIdx % FALLBACKS.length
  let lastErr
  for (let k = 0; k < FALLBACKS.length; k++) {
    const cand = FALLBACKS[(start + k) % FALLBACKS.length]
    try {
      LOG(`  调用 ${cand.provider}/${cand.model} ...`)
      const text = await callModel(cand, prompt, timeoutMs)
      const json = extractJson(text)
      if (!json) throw new Error('无法解析JSON')
      return { json, cand }
    } catch (e) {
      lastErr = e
      LOG(`    × ${e.message.slice(0, 100)}`)
    }
  }
  throw lastErr || new Error('所有候选失败')
}

/** 主构建流程 */
export async function buildMindMap({ limit = 0, onProgress = null } = {}) {
  // C0: 读阶段 A/B 成果
  const KM = '/storage/emulated/0/思忆集/knowledge/mindmaps'
  let seriesNodes = [], sessionData = null, seriesUids = new Set()
  try {
    const sj = JSON.parse(fs.readFileSync(KM + '/series.json', 'utf8'))
    seriesNodes = sj.series || []
    seriesUids = new Set(seriesNodes.flatMap(x => x.memberUids || []))
  } catch (e) { LOG('series.json 读取失败: ' + e.message) }
  try { sessionData = JSON.parse(fs.readFileSync(KM + '/sessions.json', 'utf8')) }
  catch (e) { LOG('sessions.json 读取失败: ' + e.message) }

  let items = prepareNotes(limit)
  const droppedSeries = items.filter(x => seriesUids.has(x.uid)).length
  items = items.filter(x => !seriesUids.has(x.uid))
  LOG(`流水排除: ${droppedSeries} 篇 → 待AI分类 ${items.length} 篇`)
  if (!items.length) throw new Error('没有可处理的笔记')
  LOG(`准备 ${items.length} 篇笔记`)

  // Step 1: 分批分组
  const batches = batchItems(items)
  LOG(`分 ${batches.length} 批`)
  const groupResults = []
  for (let i = 0; i < batches.length; i++) {
    LOG(`[批次 ${i + 1}/${batches.length}] 分组中...`)
    const prompt = buildGroupPrompt(batches[i])
    const { json, cand } = await callWithFallback(prompt, i)
    const groups = json.groups || []
    if (!groups.length) throw new Error(`批次 ${i + 1} 无分组`)
    groupResults.push({ batch: i + 1, groups, cand: `${cand.provider}/${cand.model}` })
    if (onProgress) onProgress({ phase: 'group', done: i + 1, total: batches.length })
    LOG(`  ✓ ${groups.length} 组`)
  }

  // Step 2: 汇总分组摘要（带成员的内容摘要，供命名+总结）
  const groupSummaries = groupResults.map(gr =>
    `【批次${gr.batch}】\n` + gr.groups.map((g, gi) => {
      const members = (g.members || []).map(idx => items.find(it => it.index === idx))
      const titles = members.filter(Boolean).map(m => `${m.index}:${m.title}`).join('、')
      return ` 组${gi + 1}: [${titles}]`
    }).join('\n')
  ).join('\n\n')

  // Step 3: 全局建树（带校验重试，最多 3 次）
  let treePrompt = buildTreePrompt(groupSummaries, items)
  let tree = null, lastErrors = []
  for (let attempt = 0; attempt < 3; attempt++) {
    LOG(`[建树 ${attempt + 1}/3] 生成中...`)
    const { json, cand } = await callWithFallback(treePrompt, attempt, 300000)
    tree = json.root ? json : { root: json }
    const minDepth = items.length < 30 ? 2 : 3
    const v = validateTree(tree, items, { minDepth })
    const siblings = detectSiblings(tree)
    if (siblings.length) {
      v.ok = false
      v.errors.push(`同类主题未合并: ${siblings.map(x => x.family + ': ' + x.names.join('/')).join('; ')}`)
    }
    if (v.ok) {
      LOG(`  ✓ 校验通过 ${JSON.stringify(v.stats)}`)
      break
    }
    lastErrors = v.errors
    LOG(`  × 校验失败 ${v.errors.length} 项: ${v.errors.slice(0, 2).join('; ')}`)
    if (attempt < 2) {
      // 把错误反馈给模型重试
      treePrompt = buildTreePrompt(groupSummaries, items) +
        `\n\n【上次输出有问题，必须修正】\n${v.errors.slice(0, 20).join('\n')}\n请重新输出完整树JSON。`
          if (siblings.length) treePrompt += `\n\n【关键】同类主题必须合并到一个一级主题下：${siblings.map(x => x.family + ': ' + x.names.join('/')).join('; ')}`
    }
  }
  if (!tree) throw new Error('建树失败')

  const finalMinDepth = items.length < 30 ? 2 : 3
  // SIYI-MIND-FIXTITLE-20261201：叶子标题一律用权威原标题覆盖（AI 可能截断/改写）
  const titleById = new Map(items.map(i => [i.index, i.title]))
  let fixed = 0
  function fixTitles(n) {
    if (n.id && titleById.has(n.id) && n.title !== titleById.get(n.id)) { n.title = titleById.get(n.id); fixed++ }
    for (const c of (n.children || [])) fixTitles(c)
  }
  if (tree.root) fixTitles(tree.root)
  if (fixed) LOG(`  已用权威标题修正 ${fixed} 个叶子`)
  let finalValidation = validateTree(tree, items, { minDepth: finalMinDepth })

  // 阶段 A2：把一次性 index 换成权威 uid（index 仅保留作调试）
  const byIndex = new Map(items.map(i => [i.index, i]))
  let uidFilled = 0
  function fillUid(n) {
    if (n.id) {
      const it = byIndex.get(n.id)
      if (it && it.uid) { n.uid = it.uid; if (it.source) n.source = it.source; if (it.path) n.path = it.path; if (it.noteId && !n.noteId) n.noteId = it.noteId; uidFilled++ }
    }
    for (const c of (n.children || [])) fillUid(c)
  }
  if (tree.root) fillUid(tree.root)
  if (uidFilled) LOG(`  已写入 uid：${uidFilled} 个叶子`)

  // ── C3: 挂载 series / sessions + 分页 ────────────────────
  let attachedSeries = 0, attachedGroups = 0, attachedIndep = 0
  if (tree.root && Array.isArray(tree.root.children)) {
    // 1. 找或建「会话记录」一级主题
    let sessBranch = tree.root.children.find(c => c.name === '会话记录')
    if (!sessBranch && sessionData) {
      sessBranch = { name: '会话记录', summary: 'DSH 会话的 AI 提取与汇总', children: [] }
      tree.root.children.push(sessBranch)
      attachedGroups = -1
    }

    // 2. 挂 sessionGroup（按 category 二级）
    if (sessionData && Array.isArray(sessionData.groups) && sessBranch) {
      const cats = new Map()
      for (const g of sessionData.groups) {
        if (!cats.has(g.category)) cats.set(g.category, { name: g.category, summary: g.category + '类会话的汇总', children: [] })
        cats.get(g.category).children.push({
          uid: g.uid, kind: 'sessionGroup', title: g.title, originalTitle: g.title,
          summary: g.summary, count: g.count, category: g.category,
          members: (g.members || []).slice(0, 20),
        })
        attachedGroups++
      }
      for (const c of cats.values()) sessBranch.children.push(c)

      // 3. 挂独立知识叶
      let indepBranch = sessBranch.children.find(c => c.name === '独立对话')
      if (!indepBranch && sessionData.independent?.length) {
        indepBranch = { name: '独立对话', summary: '会话中产生的独立结论与新发现', children: [] }
        sessBranch.children.push(indepBranch)
      }
      if (indepBranch) {
        for (const x of sessionData.independent) {
          indepBranch.children.push({ uid: x.uid, kind: 'sessionLeaf', title: x.title, originalTitle: x.originalTitle, summary: x.summary, source: 'session' })
          attachedIndep++
        }
      }
    }

    // 4. 挂 series 节点（挂到最相关的领域：按标题关键词匹配一级主题）
    for (const s of seriesNodes) {
      let host = tree.root.children.find(c => c.name === '职业路径' || c.name === '求职')
      if (/新闻|资讯/.test(s.title)) host = tree.root.children.find(c => /新闻|资讯/.test(c.name)) || host
      if (/日记|日常/.test(s.title)) host = tree.root.children.find(c => /日记|日常/.test(c.name)) || host
      if (/日报/.test(s.title) && !/岗位|双线/.test(s.title)) host = tree.root.children.find(c => /复盘|日报/.test(c.name)) || host
      if (!host) host = tree.root.children[0]
      if (!host) continue
      host.children ||= []
      host.children.push({
        uid: s.uid, kind: 'series', title: s.title, originalTitle: s.originalTitle,
        summary: s.summary, count: s.count, dateRange: s.dateRange,
        members: (s.members || []).slice(0, 12),
      })
      attachedSeries++
    }

    // 5. 分页（每页 ≤60 叶；按一级主题整块分配）
    const leafCount = (n) => { let c = 0; (function w(x) { if (x.uid) c++; for (const k of (x.children || [])) w(k) })(n); return c }
    const pages = []
    let cur = { name: '', childIndexes: [], leafCount: 0 }
    tree.root.children.forEach((child, i) => {
      const n = leafCount(child)
      if (cur.childIndexes.length && cur.leafCount + n > 60) {
        cur.name = `第 ${pages.length + 1} 页`
        pages.push(cur)
        cur = { name: '', childIndexes: [], leafCount: 0 }
      }
      cur.childIndexes.push(i); cur.leafCount += n
    })
    if (cur.childIndexes.length) { cur.name = `第 ${pages.length + 1} 页`; pages.push(cur) }
    LOG(`挂载: series=${attachedSeries} group=${attachedGroups} indep=${attachedIndep} | 分页=${pages.length}`)
    tree.pages = pages
  }
  finalValidation.mounted = { series: attachedSeries, groups: attachedGroups, independent: attachedIndep, pages: tree.pages?.length || 0 }

  const result = {
    schema: MIND_SCHEMA,
    mapId: 'mm-all-notes',
    revision: treeRevision(tree),
    builtAt: new Date().toISOString(),
    model: 'batch',
    groups: groupResults.map(g => ({ batch: g.batch, cand: g.cand })),
    validation: finalValidation,
    attached: { series: attachedSeries, groups: attachedGroups, independent: attachedIndep, pages: tree.pages?.length || 0 },
    pages: tree.pages || [],
    root: tree.root,
  }

  // 阶段 C3：先写 .new，校验通过才原子替换（失败不覆盖旧树）
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const NEW_FILE = OUT_FILE + '.new'
  fs.writeFileSync(NEW_FILE, JSON.stringify(result, null, 2))
  if (!finalValidation.ok) {
    LOG(`校验未通过，保留旧树。新树在 ${NEW_FILE}，错误：${finalValidation.errors.slice(0,3).join(';')}`)
    return { file: NEW_FILE, result, swapped: false }
  }
  fs.renameSync(NEW_FILE, OUT_FILE)
  LOG(`已原子替换: ${OUT_FILE} (${fs.statSync(OUT_FILE).size} 字节)`)
  return { file: OUT_FILE, result, swapped: true }
}

// CLI 入口
if (import.meta.url === `file://${process.argv[1]}`) {
  const limit = Number(process.argv[2]) || 0
  try {
    const { result } = await buildMindMap({ limit })
    console.log('\n=== 完成 ===')
    console.log('revision:', result.revision)
    console.log('校验:', JSON.stringify(result.validation))
    console.log('一级主题:', result.root.children?.length)
    console.log('前3主题:', result.root.children?.slice(0, 3).map(c => c.name).join(' / '))
  } catch (e) {
    console.error('构建失败:', e.message)
    process.exit(1)
  }
}
