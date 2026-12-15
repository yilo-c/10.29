// SIYI-MEM-DYNAMIC-20261215: discovery of kind:memory notes from the vault.
// All memory scripts share this loader instead of hardcoded IDs/month folders.
import fs from 'node:fs'
import path from 'node:path'

export const VAULT_DIR = process.env.SIYI_VAULT_DIR || '/storage/emulated/0/思忆集/vault'

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!mm) continue
    let v = mm[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    meta[mm[1]] = v
  }
  return { meta, body: text.slice(m[0].length) }
}

function walkMarkdown(dir, depth, out) {
  if (depth > 8) return out
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name === '.siyi' || e.name === 'assets' || e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkMarkdown(p, depth + 1, out)
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p)
  }
  return out
}

/** Load every note whose frontmatter kind is memory, newest update first. */
export function loadMemoryNotes(opts = {}) {
  const root = opts.vaultDir || VAULT_DIR
  const out = []
  for (const fp of walkMarkdown(root, 0, [])) {
    let text
    try { text = fs.readFileSync(fp, 'utf8') } catch { continue }
    const { meta, body } = parseFrontmatter(text)
    if (String(meta.kind || '').toLowerCase() !== 'memory') continue
    const id = meta.id || path.basename(fp, '.md')
    const title = meta.title || (text.match(/^#\s+(.+)$/m) || [])[1] || id
    let mtimeMs = 0
    try { mtimeMs = fs.statSync(fp).mtimeMs } catch {}
    const updated = meta.updated || meta.created || ''
    out.push({
      id, title, kind: 'memory',
      validUntil: String(meta.memory_valid_until || '').trim(),
      conf: String(meta.memory_confidence || '').trim(),
      body: body.trim(), meta, updated, fp, mtimeMs,
    })
  }
  out.sort((a, b) => (Date.parse(b.updated) || b.mtimeMs || 0) - (Date.parse(a.updated) || a.mtimeMs || 0))
  return out
}
