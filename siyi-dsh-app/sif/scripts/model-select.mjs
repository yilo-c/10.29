#!/usr/bin/env node
// 自动选择可用模型（SIYI-MODEL-SELECT-20261209）
// 免费优先 + 按任务类型推荐。零模型调用：只读本地账本/状态/目录标记。
// 用法：node scripts/model-select.mjs [--json]
import fs from 'node:fs'
import path from 'node:path'
const SIF='/storage/emulated/0/思忆集/app/sif'
const STATE='/data/data/com.siyi.dshapp/files/dsh-home/channel-pack/state.json'
const LEDGER='/data/data/com.siyi.dshapp/files/dsh-home/channel-pack/token-ledger.json'
const QUOTA=path.join(SIF,'benchmark/results/weekly-quota-refresh.json')
const OUT=path.join(SIF,'benchmark/results/model-recommend.json')
const REPORT='/storage/emulated/0/Download/思忆集/忆集/额度池周报-自动选模.md'
const asJson=process.argv.includes('--json')

const TASK_MODELS={
  '深度分析/代码':['deepseek/deepseek-v4.1-flash','zai-org/GLM-5.4','minimax/minimax-m4','moonshotai/Kimi-K3.1-Pro'],
  '日常问答/批量提取':['buddy/hy4flash-free','buddy/hy3','workbuddy/hy4flash-free','buddy/deepseek-v4.1-flash'],
  '搜索/读网页':['buddy/hy4flash-free','deepseek/deepseek-v4.1-flash-fast','workbuddy/hy3'],
  '长文本/知识整理':['minimax/minimax-m4','deepseek/deepseek-v4.1-flash-ultrafast','stealth/tinsel-alpha:free'],
  '免费兜底':['buddy/hy4free','buddy/hy4flash-free','buddy/hy3','workbuddy/hy4flash-free','workbuddy/hy3'],
}
const FREE_PAT=/free|flash|hy3|hy4/i

let ledger={}
try{ledger=JSON.parse(fs.readFileSync(LEDGER,'utf8'))}catch{}
let quota={}
try{quota=JSON.parse(fs.readFileSync(QUOTA,'utf8'))}catch{}
const freeSet=new Set(quota.freeModels||[])

// 从账本统计各模型错误率（近7天）
const stats={}
function walkLedger(o){
  if(!o||typeof o!=='object')return
  for(const [k,v] of Object.entries(o)){
    if(v&&typeof v==='object'&&('requests'in v||'errors'in v)){
      stats[k]={req:v.requests||0,err:v.errors||0,rate:v.requests?((v.errors||0)/v.requests):0}
    } else if(v&&typeof v==='object')walkLedger(v)
  }
}
walkLedger(ledger)

const rec={}
for(const [task,cands] of Object.entries(TASK_MODELS)){
  const ranked=cands.map(m=>{
    const base=m.split('/').pop()
    const st=Object.entries(stats).find(([k])=>k.endsWith(base)||base.endsWith(k.split('/').pop()))?.[1]
    const rate=st?st.rate:0
    const isFree=FREE_PAT.test(m)||freeSet.has(base)
    return {model:m,free:isFree,errorRate:rate,score:(isFree?100:0)-rate*100}
  }).sort((a,b)=>b.score-a.score)
  rec[task]=ranked
}
const out={schema:'siyi.model-select/v1',at:new Date().toISOString(),freeModels:[...freeSet],recommend:rec,
  note:'provider=command (llm-pi-ai, https://api.commandcode.ai/provider/v1) 为主用；buddy/workbuddy 免费档兜底；按错误率排序。'}
fs.mkdirSync(path.dirname(OUT),{recursive:true})
fs.writeFileSync(OUT,JSON.stringify(out,null,2))
const lines=['# 自动选模推荐（本地生成，零模型调用）','',`> ${out.at} | 免费模型: ${out.freeModels.join(', ')}`,'']
for(const [task,r] of Object.entries(rec)){
  lines.push(`## ${task}`)
  r.slice(0,4).forEach((x,i)=>lines.push(`${i+1}. ${x.free?'🆓':'💰'} ${x.model}（错误率 ${(x.errorRate*100).toFixed(1)}%）`))
  lines.push('')
}
fs.writeFileSync(REPORT,lines.join('\n'))
if(asJson)console.log(JSON.stringify(out,null,2))
else console.log('✓ 已写',OUT,'和',REPORT)
for(const [t,r] of Object.entries(rec))console.log(t+':',r[0]?.model,'| free:',r[0]?.free)
