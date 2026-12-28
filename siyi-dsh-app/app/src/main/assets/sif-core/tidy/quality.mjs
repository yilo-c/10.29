// T2 · 统一质检（8 项，纯本地、零 AI、零写入）SIYI-TIDY-T2-20261205
import { ingestDocuments } from './documents.mjs'

const DATE_RE = /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/
const SESSION_MARK = /^\[|【|会话|测试|自检|验证/
const CJK = /[\u4e00-\u9fa5]/

/** 标题宽度（中文1 / 英文0.5） */
function width(s) {
  let w = 0
  for (const ch of String(s || '')) {
    if (/\s/.test(ch)) w += 0.25
    else if (CJK.test(ch)) w += 1
    else w += 0.5
  }
  return Math.round(w * 100) / 100
}

/** 8 项质检 */
export function inspectQuality(docs) {
  const issues = []
  const add = (doc, type, severity, detail) => {
    issues.push({ uid: doc.uid, source: doc.source, kind: doc.kind, title: String(doc.title || '').slice(0, 80), type, severity, detail })
  }

  // 索引：contentHash+title → docs
  const contentIndex = new Map()
  for (const d of docs) {
    if (!d.contentHash || !d.title) continue
    const k = d.contentHash + '|' + d.title
    if (!contentIndex.has(k)) contentIndex.set(k, [])
    contentIndex.get(k).push(d)
  }

  const notes = docs.filter(d => d.source === 'vault')
  const seenTitle = new Map()

  for (const d of docs) {
    const t = String(d.title || '').trim()

    // ① 标题不规范
    if (!t || t === '未命名' || t === '未命名笔记') add(d, 'title-invalid', 'high', '标题为空或未命名')
    else if (DATE_RE.test(t) && !/日记|日报|周报|月报|年度/.test(t) && d.kind !== 'daily') add(d, 'title-dated', 'medium', '标题含日期/时间（会话式）')
    else if (width(t) > 40) add(d, 'title-too-long', 'medium', `标题过宽（${width(t)} > 40）`)
    else if (SESSION_MARK.test(t)) add(d, 'title-session-mark', 'low', '标题含会话/测试标记')

    // ② 缺分类（仅 vault）
    if (d.source === 'vault') {
      if (d.kind === 'moc') { /* 分类卡本身是分类节点 */ }
      else {
        const noFolder = !d.folder || d.folder === 'null'
        const noTags = !d.tags || d.tags.length === 0
        if (noFolder && noTags) add(d, 'no-classification', 'high', '既无 folder 也无 tags')
      else if (noFolder) add(d, 'no-folder', 'medium', '缺 folder')
      else if (noTags) add(d, 'no-tags', 'low', '缺 tags')
      }
    }

    // ③ 缺摘要 / 抽取失效（仅 vault）
    if (d.source === 'vault') {
      if (!d.hasExtraction) add(d, 'no-extraction', 'high', '未做语义抽取（无 summary）')
      else if (!d.revisionMatch) add(d, 'extraction-stale', 'high', '抽取结果 revision 失配（笔记改过，需重抽）')
    }

    // ④ 归类不当（启发式：标题与 folder 关键词冲突）
    if (d.source === 'vault' && d.folder && d.folder !== 'null' && t) {
      const f = d.folder
      const clash = [
        [/日记/, /日记/], [/资讯/, /资讯/], [/典籍/, /典籍/], [/项目/, /项目/], [/知识/, /知识/],
      ].some(([fkw, tkw]) => fkw.test(f) && !tkw.test(t) && !/^(资料|转载|摘录)/.test(t))
      if (clash) add(d, 'folder-mismatch', 'info', `标题与 folder「${f}」可能有出入（需 AI 复核）`)
    }

    // ⑤ 重复笔记
    if (d.contentHash && d.title) {
      const k = d.contentHash + '|' + d.title
      const group = contentIndex.get(k) || []
      if (group.length > 1 && group[0].uid === d.uid) add(d, 'duplicate-content', 'high', `与 ${group.length - 1} 篇内容重复`)
    }

    // ⑥ 过时笔记（含日期且早于 30 天）
    if (d.source === 'vault' && d.mtimeMs && Date.now() - d.mtimeMs > 30 * 86400000) {
      const days = Math.floor((Date.now() - d.mtimeMs) / 86400000)
      if (days > 60) add(d, 'stale', 'low', `已 ${days} 天未更新`)
    }

    // ⑦ 孤儿（无摘要、无双链、无标签 → 信息孤岛）
    if (d.source === 'vault' && !d.summary && !(d.tags && d.tags.length) && !d.folder) {
      add(d, 'orphan', 'medium', '无摘要/标签/分类，信息孤岛')
    }
  }

  // ⑧ 流水淹没（同一 pattern ≥5 篇）
  const seriesCount = new Map()
  for (const d of docs) {
    const p = String(d.title || '').replace(/\d{4}-\d{2}-\d{2}/g, '<D>').replace(/\d+/g, 'N').trim()
    seriesCount.set(p, (seriesCount.get(p) || 0) + 1)
  }
  const flooded = [...seriesCount.entries()].filter(([, c]) => c >= 5).sort((a, b) => b[1] - a[1])

  const byType = {}
  const bySeverity = {}
  for (const i of issues) {
    byType[i.type] = (byType[i.type] || 0) + 1
    bySeverity[i.severity] = (bySeverity[i.severity] || 0) + 1
  }
  const affected = new Set(issues.map(i => i.uid)).size

  return {
    issues, byType, bySeverity, affected,
    floodedPatterns: flooded.map(([p, c]) => ({ pattern: p, count: c })),
    stats: { docs: docs.length, issues: issues.length, affected, clean: docs.length - affected },
  }
}

/** 生成体检报告 */
export function tidyReport({ includeSessions = true } = {}) {
  const ing = ingestDocuments({ includeSessions })
  const q = inspectQuality(ing.docs)
  // 只对 vault/归档文档做重点建议；会话节点本身是自动产物
  const actionable = q.issues.filter(i => i.source === 'vault' || i.source === 'archive')
  const byDoc = {}
  for (const i of actionable) (byDoc[i.uid] ||= []).push(i)
  const suggestions = []
  for (const [uid, list] of Object.entries(byDoc)) {
    const d = ing.docs.find(x => x.uid === uid)
    suggestions.push({
      uid,
      title: d?.title || '',
      source: d?.source,
      kind: d?.kind,
      severity: list.some(x => x.severity === 'high') ? 'high' : list.some(x => x.severity === 'medium') ? 'medium' : 'low',
      issues: list.map(x => ({ type: x.type, detail: x.detail })),
    })
  }
  suggestions.sort((a, b) => {
    const w = { high: 0, medium: 1, low: 2 }
    return w[a.severity] - w[b.severity] || b.issues.length - a.issues.length
  })

  return {
    schema: 'siyi.tidy-report/v1',
    generatedAt: new Date().toISOString(),
    sources: ing.stats,
    quality: { issues: q.issues.length, affected: q.affected, clean: q.stats.clean, byType: q.byType, bySeverity: q.bySeverity },
    floodedPatterns: q.floodedPatterns,
    suggestions,
    totals: { documents: ing.docs.length, needsAttention: suggestions.length },
  }
}
