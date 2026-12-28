// 阶段 A1 · DSH 会话扫描器（SIYI-MIND-SESSION-20261205）
// 只读扫描 session.v4.jsonl.zstd：解压 → 过滤系统注入 → 生成统一文档对象。
// 不做 AI 提取（在 build-session.mjs），不做隐私过滤（用户确认）。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'

const ROOT = '/data/data/com.siyi.dshapp/files/dsh-home/sessions'
const HIDE_KINDS = new Set(['runtime-context', 'time-context', 'model-selection', 'system', 'context'])
const MAX_RAW = 3000
const LOG = (m) => { try { process.stdout.write('[session-scan] ' + m + '\n') } catch {} }
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

/** 递归找 *.jsonl.zstd */
function findSessions(dir, acc = []) {
  let es = []
  try { es = fs.readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  for (const e of es) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) findSessions(p, acc)
    else if (e.name.endsWith('.jsonl.zstd')) acc.push(p)
  }
  return acc
}

/** 从文本事件数组提取 text */
function textOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter(c => c && c.type === 'text' && typeof c.text === 'string')
    .map(c => c.text).join('')
}

/**
 * 单个会话文件 → 文档对象；空壳（无真实消息）返回 null。
 */
function parseSession(file) {
  let raw
  try { raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8') }
  catch (e) { return { error: 'decompress', file } }

  let title = '', realTexts = [], hasReal = false
  for (const line of raw.split('\n')) {
    if (!line) continue
    let j
    try { j = JSON.parse(line) } catch { continue }   // 单行失败跳过
    if (j.type === 'session/title') {
      title = String(j.data?.title || j.data?.text || '')
    } else if (j.type === 'user/message') {
      const kind = j.data?.source?.kind
      if (HIDE_KINDS.has(kind)) continue                 // 系统注入，排除
      const t = textOf(j.data?.content)
      if (t.trim()) { realTexts.push(t); hasReal = true }
    }
  }
  if (!hasReal) return null                              // 空壳会话跳过

  const rel = path.relative(ROOT, file)
  const rawText = realTexts.join('\n').slice(0, MAX_RAW)
  const fallbackTitle = realTexts[0].replace(/\s+/g, ' ').trim().slice(0, 40)
  return {
    uid: 'session:' + sha(rel).slice(0, 16),
    source: 'session',
    zone: 'active',
    kind: 'session',
    title: title || fallbackTitle || '无标题会话',
    path: rel,
    raw: rawText,
    mtimeMs: (() => { try { return fs.statSync(file).mtimeMs } catch { return 0 } })(),
    userMessages: realTexts.length,
  }
}

/**
 * 扫描全部会话（或 limit 个）
 */
export function scanSessions({ limit = 0 } = {}) {
  const files = findSessions(ROOT)
  const out = [], errors = []
  let empty = 0
  for (const f of files) {
    if (limit && out.length >= limit) break
    const r = parseSession(f)
    if (r && r.error) { errors.push(r); continue }
    if (r === null) { empty++; continue }
    out.push(r)
  }
  const result = {
    totalFiles: files.length,
    scanned: out.length,
    emptySkipped: empty,
    errors,
    sessions: out,
  }
  LOG(`扫描完成: 文件${files.length} | 有效${out.length} | 空壳跳过${empty} | 错误${errors.length}`)
  return result
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = scanSessions({ limit: 50 })
  console.log('文件:', r.totalFiles, '| 有效:', r.scanned, '| 空壳:', r.emptySkipped, '| 错误:', r.errors.length)
  console.log('样例:', r.sessions.slice(0, 3).map(s => `${s.uid} | ${s.title}`).join('\n       '))
}
