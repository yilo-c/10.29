// SIYI-RESEARCH-COLLECT-20261215: robust list collection for 副业研究
// - 21ic project site is 404/deprecated; its budget/bid role is covered by 52solution detail script.
// - GitHub: HTML trending parser with official Search API fallback.
// - proginn: browser UA + Referer + retry; detect rate-limit page.
// - freshness: compare normalized titles with previous day's raw; mark stale/fresh.
import fs from 'node:fs'
import path from 'node:path'

const JOB_DIR = '/storage/emulated/0/思忆集/knowledge/jobs/research-collect'
const OUT = process.argv[2] || path.join(JOB_DIR, new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10) + '-raw.json')
const UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
const NOISE = /^(skip to|navigation menu|trending|collections|github sponsors|repositories|developers|footer|security|community|more|更多|推荐|服务热线|登录|注册|首页|搜索|menu|home|about|contact|datasheet|京ICP|京公网|版权所有|copyright|行业及技术活动|在线咨询|在线客服|帮助中心|频道|排行)/i
const NOISE_WORDS = new Set(['程序员', '作品', 'APP', 'app', '在线咨询', '在线客服', '更多', '推荐', '登录', '注册'])

async function fetchText(url, headers = {}, timeout = 30000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', 'Accept': 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers },
    signal: AbortSignal.timeout(timeout), redirect: 'follow',
  })
  const text = await r.text()
  return { status: r.status, text }
}
async function fetchRetry(url, headers, tries = 2, timeout = 30000) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetchText(url, headers, timeout)
      if (r.status >= 200 && r.status < 300) return r
      last = new Error('HTTP ' + r.status)
    } catch (e) { last = e }
    if (i < tries - 1) await new Promise(r => setTimeout(r, 1000 + i * 1000))
  }
  throw last || new Error('fetch failed')
}

function cleanText(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}
function extractTitles(html) {
  const out = []
  const re = /<(?:h[1-3]|a)\b[^>]*>([^<]{6,100})</g
  for (const m of String(html).matchAll(re)) {
    const t = cleanText(m[1])
    if (!t || NOISE.test(t) || NOISE_WORDS.has(t) || /^[\d\s.,]+$/.test(t)) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= 25) break
  }
  return out
}
function parseGitHubTrending(html) {
  const arts = [...String(html).matchAll(/<article[^>]*class="[^"]*Box-row[^"]*"[\s\S]*?<\/article>/gi)].map(m => m[0])
  const out = []
  for (const a of arts) {
    const hm = a.match(/href="\/([^"\/]+\/[^"\/"]+)"[^>]*>/)
    if (!hm) continue
    const desc = cleanText((a.match(/<p[^>]*>([\s\S]*?)<\/p>/) || [])[1] || '')
    const line = hm[1] + (desc ? ' — ' + desc.slice(0, 90) : '')
    if (out.length < 20) out.push(line)
  }
  return out
}
async function githubSearch() {
  const d = new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10)
  const url = `https://api.github.com/search/repositories?q=created:%3E${d}+embedded+in:name,description&sort=stars&order=desc&per_page=15`
  const r = await fetchRetry(url, { Accept: 'application/vnd.github+json' }, 2, 20000)
  const j = JSON.parse(r.text)
  return (j.items || []).slice(0, 20).map(x => `${x.full_name} ★${x.stargazers_count || 0}${x.description ? ' — ' + String(x.description).slice(0, 90) : ''}`)
}

const SOURCES = [
  { name: 'GitHub trending', url: 'https://github.com/trending?since=daily', type: 'github' },
  { name: '程序员客栈', url: 'https://www.proginn.com/cat/embedded', type: 'generic', headers: { Referer: 'https://www.proginn.com/' } },
  { name: '电子工程专辑', url: 'https://www.eet-china.com/', type: 'generic' },
  { name: '我爱方案网', url: 'https://www.52solution.com/', type: 'generic' },
]

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
function prevRawMap() {
  try {
    const files = fs.readdirSync(JOB_DIR).filter(f => /^\d{4}-\d{2}-\d{2}-raw\.json$/.test(f) && f < today + '-raw.json').sort().reverse()
    for (const f of files) {
      try {
        const arr = JSON.parse(fs.readFileSync(path.join(JOB_DIR, f), 'utf8'))
        if (Array.isArray(arr)) return { date: f.slice(0, 10), map: new Map(arr.map(x => [x.name, Array.isArray(x.titles) ? x.titles : []])) }
      } catch {}
    }
  } catch {}
  return { date: null, map: new Map() }
}
const prev = prevRawMap()
const sig = (titles) => titles.map(t => String(t).trim().toLowerCase()).join('|')
function titleOverlap(a, b) {
  if (!a?.length || !b?.length) return 0
  const norm = (t) => String(t).trim().toLowerCase().replace(/\s+/g, ' ')
  const A = new Set(a.map(norm)), B = new Set(b.map(norm))
  let hit = 0
  for (const t of A) if (B.has(t)) hit++
  return hit / Math.max(1, Math.min(A.size, B.size))
}

const out = []
for (const s of SOURCES) {
  const t0 = Date.now()
  const entry = { name: s.name, url: s.url, ok: false, titles: [], ms: 0 }
  try {
    if (s.type === 'github') {
      try {
        const r = await fetchText(s.url, {}, 15000)
        entry.http = r.status; entry.bytes = r.text.length
        entry.titles = r.status === 200 ? parseGitHubTrending(r.text) : []
      } catch (e) { entry.error = 'trending: ' + String(e.message).slice(0, 60) }
      if (entry.titles.length < 3) {
        const apiTitles = await githubSearch()
        if (apiTitles.length) { entry.titles = apiTitles; entry.note = 'fallback: GitHub Search API'; entry.ok = true; delete entry.error }
        else if (entry.titles.length) entry.ok = true
      } else entry.ok = true
    } else {
      const r = await fetchRetry(s.url, s.headers || {}, 2, 30000)
      entry.http = r.status; entry.bytes = r.text.length
      if (s.name === '程序员客栈' && /人太多了|访问过于频繁|too many/i.test(r.text.slice(0, 5000))) {
        entry.rateLimited = true; entry.error = 'rate limited page'
      } else {
        entry.titles = extractTitles(r.text)
        entry.ok = entry.titles.length > 0
        if (!entry.ok) entry.error = 'no titles extracted'
      }
    }
  } catch (e) { entry.error = String(e.message).slice(0, 90) }
  entry.ok = !!entry.ok && entry.titles.length > 0
  const prevTitles = prev.map.get(s.name)
  entry.stale = !!(entry.ok && Array.isArray(prevTitles) && prevTitles.length && (sig(prevTitles) === sig(entry.titles) || titleOverlap(prevTitles, entry.titles) >= 0.8))
  entry.fresh = !!(entry.ok && !entry.stale)
  entry.ms = Date.now() - t0
  if (entry.stale) entry.note = (entry.note ? entry.note + '; ' : '') + 'same as previous raw ' + prev.date
  out.push(entry)
  console.log((entry.ok ? '✓' : '✗') + ' ' + s.name + ' ' + (entry.http || entry.error || '') + ' ' + (entry.bytes || 0) + 'B 标题' + entry.titles.length + (entry.stale ? ' [stale]' : entry.fresh ? ' [fresh]' : ''))
}
// 保留已下线源的审计记录（不计入有效源总数）
out.push({ name: '21ic 项目列表', url: 'https://www.21ic.com/project/', ok: false, deprecated: true, error: 'platform 404/下线；预算/竞标改由我爱方案网详情页(job-research-detail)获取', titles: [], stale: false, fresh: false })
fs.writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log('采集完成:', out.filter(x => !x.deprecated && x.ok).length + '/' + out.filter(x => !x.deprecated).length, '源成功；fresh', out.filter(x => x.fresh).length)
