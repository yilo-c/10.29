// accept→memory 闭环（SIYI-MEM-CONVERT-20261209，规格 v4 S5b/S5e；20261215 修复写回与frontmatter合并）
//
// 【在用户于 inbox 审核 accept 之后运行】，不是定时自动跑。
// 读 inbox 中 status=accepted && source.type=conversation 且未转换的项：
//   1. 找对应 vault 笔记（inboxAccept 已建 kind:source 笔记，按 vaultId）
//   2. 正确合并 frontmatter：kind:memory、memory_source/confidence/valid_until、tags 合并、folder=记忆
//   3. 备份原文件
//   4. 持久化 inbox 的 memoryConverted 标记（写回 pending.json，避免重复处理）
//   5. 调 sync-inject 刷新注入 + mindmap-incremental 刷新导图
// 不自动 accept；只处理已 accepted 的。
// 用法：node scripts/convert-accepted-memory.mjs [--dry]
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'

const INBOX_FILE = process.env.SIYI_INBOX_FILE || '/storage/emulated/0/思忆集/inbox/pending.json'
const VAULT_ROOT = process.env.SIYI_VAULT_DIR || '/storage/emulated/0/思忆集/vault'
const DRY = process.argv.includes('--dry')
const BAK = '/storage/emulated/0/思忆集/knowledge/tidy-backup/memory-convert-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')

function loadInbox() {
  for (const f of [INBOX_FILE, '/sdcard/思忆集/inbox/pending.json']) {
    try { if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (Array.isArray(j)) return { items: j, file: f } } } catch {}
  }
  return null
}
function findById(id, depth = 0) {
  if (!id) return null
  function walk(d, dep) {
    if (dep > 8) return null
    let es = []
    try { es = fs.readdirSync(d, { withFileTypes: true }) } catch { return null }
    for (const e of es) {
      if (e.name === '.siyi' || e.name === 'assets' || e.name === 'node_modules') continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) { const r = walk(p, dep + 1); if (r) return r }
      else if (e.name === id + '.md') return p
    }
    return null
  }
  return walk(VAULT_ROOT, depth)
}
function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { lines: [], body: text }
  return { lines: m[1].split(/\r?\n/), body: text.slice(m[0].length) }
}
function fieldValue(lines, key) {
  const line = lines.find(l => new RegExp('^' + key + ':').test(l))
  if (!line) return ''
  return line.replace(new RegExp('^' + key + ':\\s*'), '').trim()
}
function mergeTags(existing, extra) {
  const list = []
  const add = (v) => { v = String(v || '').trim().replace(/^["']|["']$/g, ''); if (v && !list.includes(v)) list.push(v) }
  const m = existing.trim().match(/^\[(.*)\]$/)
  if (m) m[1].split(',').forEach(add)
  else if (existing.trim()) add(existing)
  extra.forEach(add)
  return '[' + list.join(', ') + ']'
}
function buildFrontmatter(lines, updates) {
  const seen = new Set()
  const out = []
  for (const line of lines) {
    const mm = line.match(/^([A-Za-z0-9_-]+):/)
    if (mm && Object.prototype.hasOwnProperty.call(updates, mm[1])) {
      if (!seen.has(mm[1])) { out.push(`${mm[1]}: ${updates[mm[1]]}`); seen.add(mm[1]) }
    } else out.push(line)
  }
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) out.push(`${k}: ${v}`)
  return out.join('\n')
}
async function notifyMindmap() {
  try {
    const r = await fetch('http://127.0.0.1:3180/siyi-vault/mindmap-incremental', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(30000) })
    console.log('mindmap-incremental:', r.status)
  } catch (e) { console.log('mindmap-incremental 跳过:', String(e.message || e).slice(0, 60)) }
}

async function main() {
  const loaded = loadInbox()
  if (!loaded) { console.log('读不到 inbox 存储文件（已尝试', INBOX_FILE, '）'); return }
  const all = loaded.items
  const items = all.filter(i => i.status === 'accepted' && i.source?.type === 'conversation' && !i.memoryConverted)
  console.log('inbox 总', all.length, '| accepted 会话候选:', items.length, DRY ? '[DRY]' : '')
  if (!items.length) { console.log('无待处理项（需先在 inbox 审核 accept）'); return }
  if (!DRY) fs.mkdirSync(BAK, { recursive: true })
  let converted = 0, failed = 0
  for (const it of items) {
    const fact = (it.body || '').replace(/^## 事实\s*/m, '').split('\n')[0].trim() || it.title?.replace(/^记忆候选：/, '')
    const conf = (it.body?.match(/## 置信度\s*\n?\s*(\w+)/) || [])[1] || 'medium'
    const valid = (it.body?.match(/## 时效\s*\n?\s*(.+)/) || [])[1]?.trim()
    console.log((DRY ? '[dry] ' : '') + '转换:', fact.slice(0, 40), '| conf:', conf)
    if (DRY) { converted++; continue }
    const vid = it.vaultId || it.noteId
    const fp = vid ? findById(vid) : null
    if (!fp) { console.log('  ✗ 找不到 vault 笔记:', vid || '(无 vaultId)'); failed++; continue }
    fs.copyFileSync(fp, path.join(BAK, (vid || path.basename(fp, '.md')) + '.md'))
    const raw = fs.readFileSync(fp, 'utf8')
    const { lines, body } = parseFrontmatter(raw)
    const curKind = fieldValue(lines, 'kind').replace(/^["']|["']$/g, '')
    const now = new Date().toISOString()
    const tags = mergeTags(fieldValue(lines, 'tags'), ['记忆', '会话提取'])
    const updates = {
      kind: 'memory',
      memory_source: 'conversation',
      memory_confidence: conf || 'medium',
      memory_valid_until: valid && valid !== '长期' ? valid : 'null',
      tags,
      folder: '记忆',
      updated: `"${now}"`,
    }
    if (curKind === 'memory') console.log('  · 已是 memory，只持久化标记')
    const next = '---\n' + buildFrontmatter(lines, updates) + '\n---\n' + body
    const tmp = fp + '.tmp'
    fs.writeFileSync(tmp, next)
    fs.renameSync(tmp, fp)
    it.memoryConverted = true
    it.convertedAt = now
    console.log('  ✓ memory 化:', fp.replace(VAULT_ROOT, ''))
    converted++
  }
  if (!DRY) {
    // 严格持久化 inbox（旧版本没写回，导致 memoryConverted 永远只在内存）
    const tmp = loaded.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n')
    fs.renameSync(tmp, loaded.file)
    if (converted > 0) {
      try { execSync('node /storage/emulated/0/思忆集/app/sif/scripts/sync-inject.mjs', { stdio: 'inherit' }) } catch (e) { console.log('注入同步跳过:', String(e.message || e).slice(0, 60)) }
      await notifyMindmap()
    }
    fs.writeFileSync('/storage/emulated/0/思忆集/app/evidence/memory-convert-last.json', JSON.stringify({ date: new Date().toISOString(), converted, failed, items: items.map(i => i.id) }, null, 2))
  }
  console.log(`\n${DRY ? '[dry] ' : ''}完成 ${converted} 条，失败 ${failed} 条，备份 ${BAK}`)
}
main().catch(e => { console.error('转换失败:', e.message); process.exit(1) })
