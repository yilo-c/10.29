// 副业研究·详情页量化字段抓取（SIYI-RESEARCH-DETAIL-20261206）
//
// 背景：21ic 项目平台服务端部署损坏（HTML 引用的 JS/CSS 全 404），
//       它是历史「竞标人数/报价区间」的唯一来源，失效后所有方向评分无法复核。
// 替代：我爱方案网详情页实测可拿到 预算/竞标人数/浏览数/截止时间/发布时间。
//
// 用法：node scripts/job-research-detail.mjs [--limit=8]
// 产物：knowledge/jobs/research-detail/<日期>.json

import fs from 'node:fs'
import path from 'node:path'

const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const JOB_DIR = '/storage/emulated/0/思忆集/knowledge/jobs/research-detail'
const arg = (k, d) => Number((process.argv.find(a => a.startsWith(`--${k}=`)) || `--${k}=${d}`).split('=')[1])
const LIMIT = arg('limit', 8)

const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
fs.mkdirSync(JOB_DIR, { recursive: true })

const clean = (h) => h
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<style[\s\S]*?<\/style>/g, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&#x[0-9a-f]+;/gi, ' ')
  .replace(/\s+/g, ' ')

async function get(url, timeout = 40000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeout) })
  return { status: r.status, text: await r.text() }
}

// 从详情页提取量化字段
function parseDetail(html, url) {
  const txt = clean(html)
  const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1]?.replace(/\s*-\s*我爱方案网\s*$/, '').trim() || ''
  // 主预算：页面顶部第一个金额（在「N人浏览/N人竞标」之后）。
  // 实测格式有两种：「…请大家踊跃竞标！ ￥30000.00 发布时间：…」
  //               「…3 人竞标 反馈 收藏 … 发布类似需求 … ￥7000.00」
  // 后面的金额都属于「猜您感兴趣的任务」推荐列表，不能取。
  const firstMoney = txt.match(/[￥¥]\s*([\d,]+(?:\.\d+)?)/)
  const budget = firstMoney ? Number(firstMoney[1].replace(/,/g, '')) : null
  // 竞标人数：「11 人竞标」
  const bidM = txt.match(/(\d+)\s*人竞标/)
  const bids = bidM ? Number(bidM[1]) : null
  // 浏览数
  const viewM = txt.match(/(\d+)\s*人浏览/)
  const views = viewM ? Number(viewM[1]) : null
  // 发布与截止
  const pub = (txt.match(/发布时间[：:]\s*([\d.]+)/) || [])[1] || null
  const deadline = (txt.match(/截止时间[：:]\s*([^ ]+(?:\s*[天时分秒]+[^ ]*){0,4})/) || [])[1]?.trim() || null
  const status = /已选中/.test(txt.slice(0, 3000)) ? '已选中' : (/竞标中/.test(txt.slice(0, 3000)) ? '竞标中' : null)
  return { url, title, budget, bids, views, publishedAt: pub, deadline, status, ok: budget !== null || bids !== null }
}

const out = { schema: 'siyi.research-detail/v1', date: today, collectedAt: new Date().toISOString(), source: '我爱方案网', items: [], failed: [] }

try {
  const list = await get('https://www.52solution.com/')
  const links = [...new Set([...list.text.matchAll(/href="(\/kb\/\d+)"/g)].map(m => m[1]))].slice(0, LIMIT)
  console.log(`列表页拿到 ${links.length} 个项目链接`)
  for (const l of links) {
    const url = 'https://www.52solution.com' + l
    try {
      const d = await get(url)
      if (d.status !== 200) { out.failed.push({ url, http: d.status }); continue }
      const item = parseDetail(d.text, url)
      out.items.push(item)
      console.log(`  ${item.ok ? '✓' : '·'} ${item.title.slice(0, 30)} | ￥${item.budget ?? '?'} | ${item.bids ?? '?'}人竞标`)
    } catch (e) {
      out.failed.push({ url, error: String(e.message).slice(0, 80) })
      console.log(`  ✗ ${l} ${String(e.message).slice(0, 50)}`)
    }
  }
} catch (e) {
  out.error = String(e.message).slice(0, 120)
  console.log('列表页失败:', out.error)
}

out.stats = { total: out.items.length, withBudget: out.items.filter(x => x.budget !== null).length, withBids: out.items.filter(x => x.bids !== null).length, failed: out.failed.length }
const file = path.join(JOB_DIR, today + '.json')
fs.writeFileSync(file, JSON.stringify(out, null, 2))
console.log('\n=== 完成 ===')
console.log(JSON.stringify(out.stats))
console.log('产物:', file)
