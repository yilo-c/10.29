#!/usr/bin/env node
// 每周额度池刷新作业
// 只读模型目录价格标记 + token账本，不调用模型、不消耗积分

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'

const SIF = '/storage/emulated/0/思忆集/app/sif'
const DATA = '/storage/emulated/0/思忆集'
const RESULTS = path.join(SIF, 'benchmark/results')
const OUT = path.join(RESULTS, 'weekly-quota-refresh.json')
const REPORT = '/storage/emulated/0/Download/思忆集/忆集/额度池周报-20261119.md'

// 复用 list-models.mjs 已验证的认证方式
function req(tokUrl, path, method, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: tokUrl.hostname, port: tokUrl.port, path, method, timeout: 20000,
      headers: { 'Content-Type': 'application/json', ...headers },
    }, res => {
      let d = ''; res.on('data', c => d += c)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }))
    })
    r.on('error', reject)
    r.on('timeout', () => { r.destroy(); reject(new Error('timeout')) })
    if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body))
    r.end()
  })
}

async function getCatalog() {
  const log = fs.readFileSync(path.join(DATA, 'app/engine-stdout.log'), 'utf8')
  const m = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/)
  if (!m) throw new Error('no token')
  const tokUrl = new URL(m[1])
  const auth = await req(tokUrl, tokUrl.pathname + tokUrl.search, 'GET')
  const sc = auth.headers['set-cookie']
  const cookies = Array.isArray(sc) ? sc.map(c => c.split(';')[0]) : (sc ? [sc.split(';')[0]] : [])
  const rpcBody = JSON.stringify({
    type: 'client-request', rpcId: '1', method: 'session/modelCatalog', payload: { args: {} },
  })
  const cat = await req(tokUrl, '/api/session/modelCatalog', 'POST', rpcBody, { Cookie: cookies.join('; ') })
  if (cat.status !== 200) throw new Error('catalog ' + cat.status)
  return JSON.parse(cat.body)
}

function parsePrice(name) {
  if (!name) return null
  const s = String(name)
  if (/FREE/i.test(s)) return 0
  const all = [...s.matchAll(/x([0-9.]+)/g)].map(m => parseFloat(m[1]))
  return all.length ? all[all.length - 1] : null
}

// 1. 模型目录
const j = await getCatalog()
const val = j.result?.value || j.value || j.result || j
const groups = val.groups || []
const catalog = []
for (const g of groups) {
  const gid = g.group?.id || g.id || '?'
  for (const mm of (g.group?.models || g.models || [])) {
    const price = parsePrice(mm.name)
    catalog.push({
      key: gid + '/' + mm.id, provider: gid, model: mm.id, name: mm.name || '', price,
      tier: price === 0 ? 'free' : price === null ? 'unmarked' : price <= 0.05 ? 'ultra-cheap' : price <= 0.15 ? 'cheap' : 'medium+',
    })
  }
}

// SIYI-MODEL-CATALOG-20261215：保存完整目录快照，供 model-select 动态派生（不硬编码模型名）
try {
  fs.writeFileSync(path.join(RESULTS, 'model-catalog.json'), JSON.stringify({
    schema: 'siyi.model-catalog/v1', at: new Date().toISOString(), catalog,
  }, null, 2) + '\n')
} catch (e) { console.log('模型目录快照写入失败:', e.message) }

// 2. 账本：最近 7 天
const ledgerStats = new Map()
for (const lp of [
  path.join(DATA, 'gateway/channel-pack/token-ledger.json'),
  path.join(DATA, 'gateway/sync/token-ledger.json'),
]) {
  try {
    const led = JSON.parse(fs.readFileSync(lp, 'utf8'))
    const days = Object.entries(led.days || {}).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 7)
    for (const [, rows] of days) {
      for (const [k, v] of Object.entries(rows)) {
        const parts = k.split('|')
        const key = (parts[1] || '?') + '/' + (parts[3] || parts[2] || '?')
        const a = ledgerStats.get(key) || { requests: 0, errors: 0, in: 0, out: 0 }
        a.requests += v.requests || 0; a.errors += v.errors || 0
        a.in += v.inputTokens || 0; a.out += v.outputTokens || 0
        ledgerStats.set(key, a)
      }
    }
  } catch {}
}

// 3. 与上次对比
let prev = null
try { prev = JSON.parse(fs.readFileSync(path.join(RESULTS, 'model-tier-list.json'), 'utf8')) } catch {}
const prevFree = new Set((prev?.tiers?.free || []).map(m => m.key))
const curFree = new Set(catalog.filter(m => m.tier === 'free').map(m => m.key))
// 手工维护的免费模型（用户确认、目录无 FREE 标记），不参与"不再免费"自动对比
const MANUAL_FREE = new Set(['buddy/hy3', 'workbuddy/hy3'])
const newlyFree = [...curFree].filter(k => !prevFree.has(k))
const noLongerFree = [...prevFree].filter(k => !curFree.has(k) && !MANUAL_FREE.has(k))

// 4. 报告
const freeList = [...new Set([...curFree, ...MANUAL_FREE])].sort()
const summary = {
  schema: 'siyi.weekly-quota-refresh/v1',
  refreshedAt: new Date().toISOString(),
  priceSource: 'modelCatalog name（目录标记，未烧积分）',
  usageSource: 'token-ledger 最近7天',
  catalogTotal: catalog.length,
  freeModels: freeList,
  newlyFree,
  noLongerFree,
  topUsed: [...ledgerStats.entries()]
    .map(([key, v]) => ({ key, ...v, errorRate: v.requests ? v.errors / v.requests : 0 }))
    .filter(x => x.requests > 0)
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 15),
  note: 'hy3 等由用户确认免费（MANUAL_FREE），目录无 FREE 标记，已手工合并；周报不误报其变化',
}
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2) + '\n', 'utf8')

let md = `# 额度池周报\n\n刷新：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}\n`
md += `价格来源：模型目录 name 标记（**未烧积分**）\n使用来源：token-ledger 最近 7 天\n\n`
md += `## 免费模型（目录标记 FREE）\n\n${freeList.length ? freeList.map(k => '- ' + k).join('\n') : '- 无'}\n\n`
md += `## 变化\n\n- 新增免费：${newlyFree.join(', ') || '无'}\n- 不再免费：${noLongerFree.join(', ') || '无'}\n\n`
md += `## 最近 7 天用量 Top\n\n| 模型 | 请求 | 错误率 | 输入token |\n|---|---|---|---|\n`
for (const x of summary.topUsed) md += `| ${x.key} | ${x.requests} | ${(x.errorRate * 100).toFixed(0)}% | ${x.in} |\n`
md += `\n## 注意\n\n- hy3 等由用户确认免费、目录无标记的模型，不在此自动清单内，需手工维护\n`
md += `- 本操作只读模型目录与账本，不调用模型、不消耗积分\n`
fs.writeFileSync(REPORT, md, 'utf8')

console.log('=== 每周额度池刷新完成 ===')
console.log('目录模型:', catalog.length, '| 免费:', freeList.length)
console.log('新增免费:', newlyFree.join(', ') || '无')
console.log('不再免费:', noLongerFree.join(', ') || '无')
console.log('周报:', REPORT)
