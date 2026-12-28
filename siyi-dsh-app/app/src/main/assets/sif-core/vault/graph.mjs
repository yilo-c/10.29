// 知识图谱构建（GraphDocument v1）
//
// ── 为什么单独成模块 ──────────────────────────────────────────
// 旧实现 handleGraph 有三个数据缺陷：
//   1. 标签只进 tags 数组，没有形成节点或边 → 标签关联在图谱里不存在
//   2. 同名标题在 byTitle Map 里后者覆盖前者 → 可能连到错误的笔记
//   3. degree 用原始出链数 → 悬空链接也计入，入链不计，前后端口径不一致
//
// 这里把「解析」和「渲染」分开：本模块只产出中立的结构化文档，
// 前端负责布局与交互。这样换渲染器不用改数据，也便于单测。
//
// ── 节点命名空间 ──────────────────────────────────────────────
//   note:<ULID>     正式笔记
//   tag:<标签名>     标签
//   missing:<标题>   被引用但不存在的目标
// 用命名空间避免「笔记标题恰好等于某个标签」时 id 冲突。

export const GRAPH_SCHEMA = 'siyi.graph/v1'

/** 归一化标题用于匹配：去首尾空白、合并内部空白、统一小写。 */
export function normalizeTitle(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * 构建图谱文档。
 *
 * @param notes [{ id, meta, body }]
 * @param options.includeTags  是否生成 tag 节点与 tagged 边（默认 true）
 * @param options.includeMissing 是否把悬空引用作为 missing 节点（默认 true）
 * @param options.includeOrphans 是否保留完全孤立的笔记（默认 true）
 */
export function buildGraph(notes, {
  includeTags = true,
  includeMissing = true,
  includeOrphans = true,
  legacyIds = false,   // 兼容旧前端：note 用裸 id，边只保留 note→note
} = {}) {
  const list = Array.isArray(notes) ? notes : []

  // ── 1. 建立标题索引：一个标题可能对应多篇笔记 ──────────────
  const byTitle = new Map()      // normalizedTitle -> [noteId...]
  const byAlias = new Map()      // normalizedAlias -> [noteId...]
  const noteById = new Map()

  for (const n of list) {
    noteById.set(n.id, n)
    const title = n.meta && n.meta.title
    if (title) {
      const k = normalizeTitle(title)
      if (!byTitle.has(k)) byTitle.set(k, [])
      byTitle.get(k).push(n.id)
    }
    const aliases = Array.isArray(n.meta && n.meta.aliases) ? n.meta.aliases : []
    for (const a of aliases) {
      const k = normalizeTitle(a)
      if (!k) continue
      if (!byAlias.has(k)) byAlias.set(k, [])
      byAlias.get(k).push(n.id)
    }
  }

  /** 解析一个双链目标。返回 { target, ambiguous } */
  function resolveLink(label) {
    const k = normalizeTitle(label)
    if (!k) return { target: null, reason: 'empty' }

    const exact = byTitle.get(k)
    if (exact && exact.length === 1) return { target: exact[0], reason: 'title' }
    if (exact && exact.length > 1) return { target: null, reason: 'ambiguous', candidates: exact }

    const alias = byAlias.get(k)
    if (alias && alias.length === 1) return { target: alias[0], reason: 'alias' }
    if (alias && alias.length > 1) return { target: null, reason: 'ambiguous', candidates: alias }

    return { target: null, reason: 'missing' }
  }

  const nodes = []
  const edges = []
  const issues = []
  const tagCounts = new Map()
  const seenEdge = new Set()
  const missingNodes = new Map()   // normalizedLabel -> node

  // 每个笔记的出链/入链计数（只算成功解析的）
  const outCount = new Map()
  const inCount = new Map()
  for (const n of list) { outCount.set(n.id, 0); inCount.set(n.id, 0) }

  let resolvedLinks = 0
  let missingLinks = 0

  // ── 2. 笔记节点与双链边 ────────────────────────────────────
  for (const n of list) {
    const meta = n.meta || {}
    const body = n.body || ''
    const links = extractWikilinks(body)

    for (const label of links) {
      const r = resolveLink(label)

      if (r.target) {
        const key = n.id + '->' + r.target + '->' + normalizeTitle(label)
        if (!seenEdge.has(key)) {
          seenEdge.add(key)
          edges.push({
            id: 'w:' + edges.length,
            source: 'note:' + n.id,
            target: 'note:' + r.target,
            type: 'wikilink',
            label: String(label).trim(),
            via: r.reason,       // title | alias
          })
        }
        outCount.set(n.id, outCount.get(n.id) + 1)
        inCount.set(r.target, inCount.get(r.target) + 1)
        resolvedLinks++
        continue
      }

      if (r.reason === 'ambiguous') {
        issues.push({
          type: 'ambiguous-title',
          label: String(label).trim(),
          from: 'note:' + n.id,
          candidateIds: (r.candidates || []).map(x => 'note:' + x),
        })
        continue
      }

      // missing
      missingLinks++
      issues.push({
        type: 'missing-link',
        label: String(label).trim(),
        from: 'note:' + n.id,
      })
      if (includeMissing) {
        const mk = normalizeTitle(label)
        if (!missingNodes.has(mk)) {
          const id = 'missing:' + mk
          missingNodes.set(mk, {
            id,
            kind: 'missing',
            title: String(label).trim(),
            degree: 0,
          })
          nodes.push(missingNodes.get(mk))
        }
        const mnode = missingNodes.get(mk)
        mnode.degree += 1
        edges.push({
          id: 'w:' + edges.length,
          source: 'note:' + n.id,
          target: mnode.id,
          type: 'wikilink',
          label: String(label).trim(),
          dangling: true,
        })
      }
    }
  }

  // ── 3. 标签节点与 tagged 边 ────────────────────────────────
  if (includeTags) {
    for (const n of list) {
      const meta = n.meta || {}
      const set = new Set()
      for (const t of (Array.isArray(meta.tags) ? meta.tags : [])) {
        const v = String(t).trim()
        if (v) set.add(v)
      }
      // 正文 #标签 也算（与 extractLinks 口径一致）
      for (const t of extractHashtags(n.body || '')) set.add(t)

      for (const tag of set) {
        const key = normalizeTitle(tag)
        tagCounts.set(key, (tagCounts.get(key) || 0) + 1)
        edges.push({
          id: 't:' + edges.length,
          source: 'note:' + n.id,
          target: 'tag:' + key,
          type: 'tagged',
          label: tag,
        })
      }
    }
    // 只为实际出现的标签建节点
    for (const [key, count] of tagCounts) {
      nodes.push({
        id: 'tag:' + key,
        kind: 'tag',
        title: '#' + key,
        count,
        degree: count,
      })
    }
  }

  // SIYI-O6-20261124：同文件夹补链——每个 folder 选一个 hub（优先 MOC），把孤立笔记连到 hub
  if (includeOrphans) {
    const byFolder = new Map()
    for (const n of list) {
      const f = String((n.meta && n.meta.folder) || '').trim()
      if (!f || f === 'null') continue
      if (!byFolder.has(f)) byFolder.set(f, [])
      byFolder.get(f).push(n)
    }
    for (const [folder, members] of byFolder) {
      if (members.length < 2) continue
      // hub 优先：kind=moc 且 title 与 folder 名一致；否则第一个成员
      const hub = members.find(m => m.meta && m.meta.kind === 'moc' && String(m.meta.title).trim() === folder) || members[0]
      const nid = (id) => legacyIds ? id : 'note:' + id
      const hubId = nid(hub.id)
      for (const m of members) {
        if (m.id === hub.id) continue
        const deg = (outCount.get(m.id) || 0) + (inCount.get(m.id) || 0)
        if (deg > 0) continue  // 只补孤立节点
        const key = 'f:' + folder + ':' + m.id
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        edges.push({
          id: 'f:' + edges.length,
          source: hubId,
          target: nid(m.id),
          type: 'same-folder',
          label: folder,
          derived: true,
        })
        outCount.set(hub.id, (outCount.get(hub.id) || 0) + 1)
        inCount.set(m.id, (inCount.get(m.id) || 0) + 1)
      }
    }
  }


  // ── 4. 笔记节点（degree 用真实入/出边）─────────────────────
  for (const n of list) {
    const meta = n.meta || {}
    const out = outCount.get(n.id) || 0
    const inc = inCount.get(n.id) || 0
    nodes.push({
      id: 'note:' + n.id,
      noteId: n.id,
      kind: meta.kind || 'note',
      title: meta.title || '(无标题)',
      folder: meta.folder || null,
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      status: meta.status || null,
      outDegree: out,
      inDegree: inc,
      degree: out + inc,
    })
  }


  // ── 5. 孤立笔记统计 ────────────────────────────────────────
  const orphans = nodes.filter(n => n.kind !== 'tag' && n.kind !== 'missing' && n.degree === 0)
  const ambiguous = issues.filter(i => i.type === 'ambiguous-title').length
  const missing = issues.filter(i => i.type === 'missing-link').length

  let finalNodes = nodes
  let finalEdges = edges
  if (!includeOrphans) {
    const orphanIds = new Set(orphans.map(n => n.id))
    finalNodes = nodes.filter(n => !orphanIds.has(n.id))
    const keep = new Set(finalNodes.map(n => n.id))
    finalEdges = edges.filter(e => keep.has(e.source) && keep.has(e.target))
  }

  // 边过滤后重算 degree，避免显示与服务端不一致
  if (!includeOrphans) {
    const deg = new Map()
    for (const e of finalEdges) {
      deg.set(e.source, (deg.get(e.source) || 0) + 1)
      deg.set(e.target, (deg.get(e.target) || 0) + 1)
    }
    for (const n of finalNodes) n.degree = deg.get(n.id) || 0
  }

  // legacyIds：旧版前端只认裸 noteId，且不支持 tag/missing 节点。
  // 转换成它能渲染的格式，避免前缀 id 导致渲染崩溃白屏。
  // legacyIds：旧版前端只认裸 noteId，且不支持 tag/missing 节点。
  // 转换成它能渲染的格式，避免前缀 id 导致渲染崩溃白屏。
  if (legacyIds) {
    const strip = (x) => String(x).replace(/^note:/, '')
    const noteNodes = finalNodes
      .filter(n => n.kind !== 'tag' && n.kind !== 'missing')
      .map(n => ({ ...n, id: strip(n.id) }))
    const noteIds = new Set(noteNodes.map(n => n.id))
    const noteEdges = finalEdges
      .filter(e => (e.type === 'wikilink' && !e.dangling) || e.type === 'same-folder')
      .map(e => ({ source: strip(e.source), target: strip(e.target), label: e.type === 'same-folder' ? ('同:' + e.label) : e.label }))
      .filter(e => noteIds.has(e.source) && noteIds.has(e.target))
    return {
      schema: GRAPH_SCHEMA,
      nodes: noteNodes,
      edges: noteEdges,
      issues,
      stats: { notes: list.length, nodes: noteNodes.length, edges: noteEdges.length, resolvedLinks, missingLinks: missing, ambiguousTitles: ambiguous, orphans: orphans.length, tags: tagCounts.size },
    }
  }

  return {
    schema: GRAPH_SCHEMA,
    nodes: finalNodes,
    edges: finalEdges,
    issues,
    stats: {
      notes: list.length,
      nodes: finalNodes.length,
      edges: finalEdges.length,
      resolvedLinks,
      missingLinks: missing,
      ambiguousTitles: ambiguous,
      orphans: orphans.length,
      tags: tagCounts.size,
    },
  }
}

/** 抽取 [[目标]] 与 [[目标|显示]]，返回目标标题列表。 */
export function extractWikilinks(body) {
  const out = []
  const re = /\[\[([^\[\]|]+)(?:\|[^\[\]]*)?\]\]/g
  let m
  while ((m = re.exec(String(body || ''))) !== null) {
    const t = m[1].trim()
    if (t) out.push(t)
  }
  return out
}

/** 抽取正文 #标签。 */
export function extractHashtags(body) {
  const out = []
  const re = /(?:^|\s)#([\u4e00-\u9fa5A-Za-z0-9_-]+)/g
  let m
  while ((m = re.exec(String(body || ''))) !== null) out.push(m[1])
  return out
}

/**
 * 按条件过滤图谱（前端筛选用，避免每次请求重算）。
 * @param doc buildGraph 的结果
 * @param filter { kinds, folders, edgeTypes, hideOrphans, hideTags, focus, hops }
 */
export function filterGraph(doc, filter = {}) {
  const {
    kinds = null, folders = null, edgeTypes = null,
    hideOrphans = false, hideTags = false,
    focus = null, hops = 0,
  } = filter

  let nodes = doc.nodes.slice()
  if (hideTags) nodes = nodes.filter(n => n.kind !== 'tag')
  if (kinds && kinds.length) nodes = nodes.filter(n => kinds.includes(n.kind))
  if (folders && folders.length) {
    nodes = nodes.filter(n => n.kind === 'tag' || folders.includes(n.folder))
  }
  if (hideOrphans) nodes = nodes.filter(n => n.degree > 0 || n.kind === 'tag')

  // focus + hops：只保留焦点及其 N 跳邻居
  if (focus && hops > 0) {
    const adj = new Map()
    for (const e of doc.edges) {
      if (!adj.has(e.source)) adj.set(e.source, [])
      if (!adj.has(e.target)) adj.set(e.target, [])
      adj.get(e.source).push(e.target)
      adj.get(e.target).push(e.source)
    }
    const keep = new Set([focus])
    let frontier = [focus]
    for (let i = 0; i < hops; i++) {
      const next = []
      for (const id of frontier) {
        for (const nb of (adj.get(id) || [])) {
          if (!keep.has(nb)) { keep.add(nb); next.push(nb) }
        }
      }
      frontier = next
    }
    nodes = nodes.filter(n => keep.has(n.id))
  }

  const keepIds = new Set(nodes.map(n => n.id))
  let edges = doc.edges.filter(e => keepIds.has(e.source) && keepIds.has(e.target))
  if (edgeTypes && edgeTypes.length) edges = edges.filter(e => edgeTypes.includes(e.type))

  return {
    ...doc,
    nodes,
    edges,
    stats: { ...doc.stats, nodes: nodes.length, edges: edges.length },
  }
}

/** 计算某节点的邻居、入链、出链（详情面板用）。 */
export function neighborsOf(doc, nodeId) {
  const incoming = []
  const outgoing = []
  for (const e of doc.edges) {
    if (e.target === nodeId) incoming.push(e)
    if (e.source === nodeId) outgoing.push(e)
  }
  const byId = new Map(doc.nodes.map(n => [n.id, n]))
  const toNode = (id) => byId.get(id) || null
  return {
    incoming: incoming.map(e => ({ edge: e, node: toNode(e.source) })).filter(x => x.node),
    outgoing: outgoing.map(e => ({ edge: e, node: toNode(e.target) })).filter(x => x.node),
  }
}
