// 全域统一扫描 · 稳定 UID · 去重（阶段 A / SIYI-MIND-SCAN-20261204）
// 只读扫描 vault + 忆集 Markdown；归档物只生成目录清单，不生成文档对象。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseNote } from '../vault/service.mjs'

export const SCAN_SCHEMA = 'siyi.scan/v1'
const VAULT = '/storage/emulated/0/思忆集/vault'
const ARCHIVE = '/storage/emulated/0/Download/思忆集/忆集'
const KNOWLEDGE = '/storage/emulated/0/思忆集/knowledge'
const EXTRACTIONS = path.join(KNOWLEDGE, 'extractions')
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const BODY_CHARS = 600
const LOG = (m) => { try { process.stdout.write('[scan] ' + m + '\n') } catch {} }

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
function stableHash(s) { return sha(s).slice(0, 16) }

/** 找 extraction 摘要（仅 vault） */
function findExtraction(noteId) {
  const dir = path.join(EXTRACTIONS, noteId)
  if (!fs.existsSync(dir)) return null
  for (const f of fs.readdirSync(dir)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      if (j.status === 'accepted' && j.summary) return j.summary
    } catch {}
  }
  return null
}

/** 递归列 .md（排除隐藏与 .siyi） */
function listMd(dir, acc = []) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) listMd(p, acc)
    else if (e.name.toLowerCase().endsWith('.md')) acc.push(p)
  }
  return acc
}

/** 从忆集 md 提取 title：首个 # 标题 → 文件名去日期/扩展名 */
function archiveTitle(text, file) {
  for (const line of text.split('\n').slice(0, 20)) {
    const m = line.match(/^#\s+(.+)$/)
    if (m) return m[1].trim().slice(0, 120)
  }
  let base = path.basename(file, '.md')
  base = base.replace(/^\d{4}-\d{2}-\d{2}[_-]?/, '').replace(/^\d{6,}_/, '')
  return base.trim().slice(0, 120) || '未命名'
}

/** zone 判定：忆集一律 memory；vault 按 folder/kind 粗判 */
function zoneOf(source, meta) {
  if (source === 'archive') return 'memory'
  if (meta.status === 'open' || meta.kind === 'task') return 'active'
  return 'active' // vault 默认视为可继续编辑的内容
}

/** 单份文档 → 统一对象 */
function toDoc({ file, source, root }) {
  const raw = fs.readFileSync(file, 'utf8')
  const st = fs.statSync(file)
  const rel = path.relative(root, file)
  let meta = {}, body = raw, uid, title, summary = '', sensitivity = 'personal', kind = 'note', folder = '', tags = []
  if (source === 'vault') {
    // 复用 service.mjs parseNote；解析失败不伪造 ID，标记 needsRemap
    try { const parsed = parseNote(raw); meta = parsed.meta || {}; body = parsed.body || raw }
    catch (e) { return { needsRemap: true, reason: 'parse-failed', path: rel, source, error: String(e.message) } }
    const id = String(meta.id || path.basename(file, '.md'))
    if (!ULID_RE.test(id)) return { needsRemap: true, reason: 'invalid-ulid', path: rel, source, rawId: id }
    uid = 'vault:' + id
    title = String(meta.title || path.basename(file, '.md')).slice(0, 120)
    folder = meta.folder || ''
    tags = Array.isArray(meta.tags) ? meta.tags : (meta.tags ? [meta.tags] : [])
    summary = findExtraction(id) || body.replace(/\s+/g, ' ').trim().slice(0, BODY_CHARS)
    sensitivity = meta.sensitivity === 'secret' ? 'secret' : 'personal'
    kind = String(meta.kind || 'note')
  } else {
    // 忆集：93% 无 frontmatter，用轻量解析；有 frontmatter 时尊重 title/sensitivity
    try {
      const parsed = parseNote(raw)
      meta = parsed.meta || {}; body = parsed.body || raw
    } catch { meta = {}; body = raw }
    uid = 'archive:' + stableHash(rel)       // 稳定：基于相对路径
    title = String(meta.title || archiveTitle(body, file)).slice(0, 120)
    summary = body.replace(/\s+/g, ' ').trim().slice(0, BODY_CHARS)
    sensitivity = meta.sensitivity === 'secret' ? 'secret' : 'personal'
    const folder = rel.split(path.sep)[0] || ''
    kind = /日报|周复盘/.test(folder) ? 'daily' : /考研/.test(folder) ? 'note' : /方案|报告|说明/.test(title) ? 'plan' : 'source'
  }
  return {
    uid, source, zone: zoneOf(source, meta), path: rel, title, summary,
    kind, domain: '', sensitivity, mtimeMs: st.mtimeMs, bytes: st.size,
    folder, tags,
    contentHash: sha(title + '\n' + body).slice(0, 16),
  }
}

/** 归档物目录清单（非 md，不生成文档对象） */
function listArchiveDirs() {
  const out = []
  for (const e of fs.readdirSync(ARCHIVE, { withFileTypes: true })) {
    if (e.name.startsWith('.') || !e.isDirectory()) continue
    const dir = path.join(ARCHIVE, e.name)
    let count = 0, bytes = 0
    function w(d) {
      for (const x of fs.readdirSync(d, { withFileTypes: true })) {
        if (x.name.startsWith('.')) continue
        const p = path.join(d, x.name)
        if (x.isDirectory()) w(p)
        else if (!x.name.toLowerCase().endsWith('.md')) { count++; bytes += fs.statSync(p).size }
      }
    }
    w(dir)
    if (count) out.push({ dir: e.name, files: count, bytes })
  }
  return out
}

/** 全量扫描主入口 */
export function scanAll({ includeArchive = true } = {}) {
  const docs = [], problems = []
  // vault
  for (const f of listMd(VAULT)) {
    const d = toDoc({ file: f, source: 'vault', root: VAULT })
    if (d.needsRemap) { problems.push(d); continue }
    if (d.sensitivity === 'secret') continue
    docs.push(d)
  }
  // 忆集
  if (includeArchive) {
    for (const f of listMd(ARCHIVE)) {
      const d = toDoc({ file: f, source: 'archive', root: ARCHIVE })
      if (d.needsRemap) { problems.push(d); continue }
      if (d.sensitivity === 'secret') continue
      docs.push(d)
    }
  }
  // 去重：uid 唯一；contentHash+title 相同视为同一内容（保留先出现的）
  const byUid = new Map(), byContent = new Map(), duplicates = []
  for (const d of docs) {
    const cKey = d.contentHash + '|' + d.title
    if (byUid.has(d.uid)) { duplicates.push({ uid: d.uid, path: d.path, reason: 'duplicate-uid' }); continue }
    if (byContent.has(cKey)) { duplicates.push({ uid: d.uid, path: d.path, reason: 'duplicate-content', of: byContent.get(cKey).uid }); continue }
    byUid.set(d.uid, d); byContent.set(cKey, d)
  }
  const unique = [...byUid.values()]
  const archiveDirs = includeArchive ? listArchiveDirs() : []
  const archiveFiles = archiveDirs.reduce((s, x) => s + x.files, 0)
  const result = {
    schema: SCAN_SCHEMA,
    scannedAt: new Date().toISOString(),
    docs: unique,
    problems,
    duplicates,
    archiveDirs,
    stats: {
      total: unique.length,
      vault: unique.filter(d => d.source === 'vault').length,
      archive: unique.filter(d => d.source === 'archive').length,
      problems: problems.length,
      duplicates: duplicates.length,
      archiveFiles,
    },
  }
  LOG(`扫描完成: total=${result.stats.total} vault=${result.stats.vault} archive=${result.stats.archive} problems=${result.stats.problems} dup=${result.stats.duplicates} 归档文件=${result.stats.archiveFiles}`)
  return result
}

// ── 阶段 B：流水时间线聚合 ─────────────────────────────────
// 判据：标题去掉日期与数字后模式相同，且该模式 >= MIN_SERIES 篇 → 判定为流水
export const MIN_SERIES = 5

export function seriesPattern(title) {
  return String(title || '').replace(/\d{4}-\d{2}-\d{2}/g, '<D>').replace(/\d+/g, 'N').trim()
}

/**
 * 检测流水（每日/每次重复产出的同质文档）
 * 返回 { series: [...], singles: [...] }
 * series 项：{ pattern, count, dateRange, members:[{uid,title,date}], docs:[] }
 */
export function detectSeries(docs, minSize = MIN_SERIES) {
  const buckets = new Map()
  for (const d of docs) {
    const key = seriesPattern(d.title)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(d)
  }
  const series = [], singles = []
  for (const [pattern, list] of buckets) {
    if (list.length < minSize || /未命名|无标题|untitled/i.test(pattern)) { singles.push(...list); continue }
    const dates = list
      .map(d => (String(d.title || '').match(/\d{4}-\d{2}-\d{2}/) || [])[0])
      .filter(Boolean).sort()
    series.push({
      pattern,
      count: list.length,
      dateRange: dates.length ? `${dates[0]} ~ ${dates[dates.length - 1]}` : '',
      members: list.map(d => ({
        uid: d.uid,
        title: d.title,
        date: (String(d.title || '').match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null,
      })),
      docs: list,
    })
  }
  series.sort((a, b) => b.count - a.count)
  return { series, singles }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = scanAll()
  console.log(JSON.stringify(r.stats, null, 2))
  console.log('样例:', r.docs.slice(0, 3).map(d => `${d.uid} | ${d.title}`).join('\n       '))
}
