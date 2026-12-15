#!/usr/bin/env node
// 自动选择可用模型（SIYI-MODEL-SELECT-20261215 动态版）
// 免费优先 + 按任务类型推荐。零模型调用：读模型目录快照 + 免费清单 + 账本错误率。
// 目录来自 weekly-quota-refresh.mjs 写的 benchmark/results/model-catalog.json。
// 用法：node scripts/model-select.mjs [--json]
import fs from 'node:fs'
import path from 'node:path'
const SIF = '/storage/emulated/0/思忆集/app/sif'
const RESULTS = path.join(SIF, 'benchmark/results')
const CATALOG_FILE = path.join(RESULTS, 'model-catalog.json')
const QUOTA_FILE = path.join(RESULTS, 'weekly-quota-refresh.json')
const OUT = path.join(RESULTS, 'model-recommend.json')
const REPORT = '/storage/emulated/0/Download/思忆集/忆集/额度池周报-自动选模.md'
const asJson = process.argv.includes('--json')

let catalogDoc = null
try { catalogDoc = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')) } catch {}
let quota = {}
try { quota = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8')) } catch {}
const freeSet = new Set(quota.freeModels || [])

let entries = (catalogDoc?.catalog || []).map(x => ({
  key: x.key, provider: x.provider, model: x.model, name: x.name || '', price: x.price, tier: x.tier,
}))
// 目录 tier=free 也并入免费集（目录是本周实测快照）
for (const e of entries) if (e.tier === 'free') freeSet.add(e.key)
// 免费清单里但目录暂未列出的（手工确认/新号池）补成条目
for (const key of freeSet) {
  if (!entries.some(e => e.key === key)) {
    const i = key.indexOf('/')
    entries.push({ key, provider: i >= 0 ? key.slice(0, i) : '?', model: i >= 0 ? key.slice(i + 1) : key, name: '(free list)', price: 0, tier: 'free' })
  }
}
const usageByKey = new Map((quota.topUsed || []).map(x => [x.key, x]))
function errorRateFor(e) {
  const hit = usageByKey.get(e.key) ||
    [...usageByKey.values()].find(u => e.model && (u.key.endsWith('/' + e.model) || e.model.endsWith(u.key.split('/').pop())))
  return hit?.errorRate || 0
}
// 任务类型只给关键词规则，不写死具体模型 ID；目录变化后自动适配
const TASK_FILTERS = {
  '深度分析/代码': /deepseek-v4\.1|deepseek-v4-pro|glm-5\.4|minimax-m4|kimi-k3|qwen4|claude|sonnet|opus|gpt-6|code/i,
  '日常问答/批量提取': /hy4|hy3|flash|free|haiku|mini|fast/i,
  '搜索/读网页': /flash|fast|hy4|hy3|mini|qwen3\.8|glm-5\.3-flash/i,
  '长文本/知识整理': /ultrafast|deepseek-v4\.1|glm-5\.4|qwen4|minimax-m4|kimi-k3|long|pro/i,
  '免费兜底': /.*/,
}
const rec = {}
for (const [task, re] of Object.entries(TASK_FILTERS)) {
  let pool = entries.filter(e => re.test(e.key + ' ' + (e.name || '')))
  const freePool = pool.filter(e => freeSet.has(e.key))
  if (freePool.length) pool = freePool // 免费优先：有免费候选时只在免费里选
  const ranked = pool.map(e => {
    const free = freeSet.has(e.key)
    const errorRate = errorRateFor(e)
    return { model: e.key, provider: e.provider, id: e.model, name: e.name, free, tier: e.tier, errorRate, score: (free ? 1000 : 0) - errorRate * 100 }
  }).sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
  rec[task] = ranked.slice(0, 8)
}
const out = {
  schema: 'siyi.model-select/v2', at: new Date().toISOString(),
  source: catalogDoc ? 'model-catalog snapshot + weekly-quota freeModels + token-ledger errorRate' : 'quota freeModels only (catalog snapshot missing)',
  catalogTotal: entries.length, freeModels: [...freeSet].sort(), recommend: rec,
  note: '免费优先（只认目录 tier=free 或 weekly-quota freeModels）；同任务内按账本错误率排序；模型名为 provider/model。',
}
fs.mkdirSync(RESULTS, { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n')
const lines = ['# 自动选模推荐（本地生成，零模型调用）', '', `> ${out.at} | 来源: ${out.source} | 目录模型: ${entries.length} | 免费: ${freeSet.size}`, '']
for (const [task, r] of Object.entries(rec)) {
  lines.push(`## ${task}`)
  r.slice(0, 4).forEach((x, i) => lines.push(`${i + 1}. ${x.free ? '🆓' : '💰'} ${x.model}（错误率 ${(x.errorRate * 100).toFixed(1)}%）`))
  lines.push('')
}
fs.writeFileSync(REPORT, lines.join('\n'))
if (asJson) console.log(JSON.stringify(out, null, 2))
else {
  console.log('✓ 已写', OUT, '和', REPORT)
  for (const [t, r] of Object.entries(rec)) console.log(t + ':', r[0]?.model || '(无候选)', '| free:', r[0]?.free ?? '-')
}
