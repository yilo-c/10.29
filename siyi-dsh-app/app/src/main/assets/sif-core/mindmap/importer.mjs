// 外部文档 → AI 总结 → inbox 待审（SIYI-MIND-P2-20261205）
// 独立模块：vault 插件调用它，避免在插件里塞复杂逻辑
import fs from 'node:fs'
import path from 'node:path'

const MEMORY_ROOT = '/storage/emulated/0/Download/思忆集/忆集'
const CANDIDATES = [
  { provider: 'workbuddy', model: 'hy4flash-free' },
  { provider: 'buddy', model: 'hy4flash-free' },
  { provider: 'workbuddy', model: 'hy3' },
]

/** 调 bench 生成内容 */
async function callBenchModel(cand, prompt, timeoutMs) {
  const body = JSON.stringify({ provider: cand.provider, model: cand.model, prompt, timeoutMs, earlyExitOnJson: true })
  const res = await fetch('http://127.0.0.1:3180/siyi-bench/run', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
    signal: AbortSignal.timeout(timeoutMs + 20000),
  })
  const j = await res.json()
  if (!j.ok) throw new Error(j.error || 'HTTP ' + res.status)
  return j.text
}

function buildPrompt(text) {
  const fence = '```'
  return [
    '【任务】把下面这篇文档整理成一篇笔记。只输出JSON，不解释。',
    '',
    '【硬约束】',
    '1. title：≤20字的主题名，不要日期',
    '2. summary：≤150字的摘要',
    '3. keyPoints：2-6 条要点，每条 ≤40 字',
    '4. tags：2-5 个标签',
    '',
    '格式：{"title":"","summary":"","keyPoints":[""],"tags":[""]}',
    '',
    '【文档】',
    fence,
    text.slice(0, 6000),
    fence,
  ].join('\n')
}

/**
 * 读外部文档 → AI 总结 → 返回笔记草稿
 * @param rel 相对 MEMORY_ROOT 的路径
 * @returns { ok, title, summary, keyPoints, tags, body, path }
 */
export async function summarizeExternal(rel) {
  const abs = path.resolve(MEMORY_ROOT, rel)
  if (!abs.startsWith(MEMORY_ROOT + path.sep)) return { ok: false, error: '路径越界' }
  if (!abs.endsWith('.md')) return { ok: false, error: '只支持 md' }
  let text = ''
  try { text = fs.readFileSync(abs, 'utf8') } catch { return { ok: false, error: '文件不存在' } }
  if (!text.trim()) return { ok: false, error: '文件为空' }

  const prompt = buildPrompt(text)
  let raw = null
  for (const cand of CANDIDATES) {
    try { raw = await callBenchModel(cand, prompt, 120000); break } catch { /* 换下一个 */ }
  }
  if (!raw) return { ok: false, error: 'AI 总结失败' }

  let j = null
  try {
    const m = String(raw).match(/\{[\s\S]*\}/)
    if (m) j = JSON.parse(m[0])
  } catch { /* 解析失败 */ }
  if (!j || !j.title) return { ok: false, error: 'AI 返回无法解析' }

  const keyPoints = Array.isArray(j.keyPoints) ? j.keyPoints.map(x => String(x)).slice(0, 8) : []
  const tags = Array.isArray(j.tags) ? j.tags.map(x => String(x)).slice(0, 8) : []
  const body = [String(j.summary || ''), ...keyPoints.map(k => '- ' + k)].filter(Boolean).join('\n\n')
  return { ok: true, title: String(j.title).slice(0, 200), summary: String(j.summary || ''), keyPoints, tags, body, path: rel }
}

export const IMPORTER = { MEMORY_ROOT }
