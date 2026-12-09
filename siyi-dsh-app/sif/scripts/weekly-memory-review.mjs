#!/usr/bin/env node
// 记忆周复盘（SIYI-MEM-WEEKLY-20261209，规格 v4 S7 记忆维度）
// 与旧 weekly-review.mjs（内容复盘）互补：聚焦记忆系统。零AI、不自动accept、不改写memory。
// 用法：node scripts/weekly-memory-review.mjs [--dry]
import fs from 'node:fs'
import path from 'node:path'

const VAULT='/storage/emulated/0/思忆集/vault'
const INBOX='/storage/emulated/0/思忆集/inbox/pending.json'
const OUT='/storage/emulated/0/Download/思忆集/忆集/周复盘'
const DRY=process.argv.includes('--dry')
const MEM_IDS=['01M7M6QHV36VX7NVDH462JT8SV','01M7S0QDMVY5204BGE684H2AT0','01M7S1ME07TJ6QH88FWPMKM74B','01M7S2SVT9B9793MBW5HX5WWTV','01M7S8V79WM2H0PXTDZWH5P21F','01M7SJ9XEDX03DTWH9WBHWB48K','01M7SKXWDBHF9FHY0QQTKHGC71']
const today=()=>new Date(Date.now()+8*3600e3).toISOString().slice(0,10)

function grams(s){const t=String(s).replace(/[\s，。、,.·（）()【】]/g,'');const g=new Set();for(let i=0;i<t.length-1;i++)g.add(t.slice(i,i+2));return g}
function overlap(a,b){const A=grams(a);if(!A.size)return 0;const B=grams(b);let h=0;for(const g of A)if(B.has(g))h++;return h/A.size}

const mems=MEM_IDS.map(id=>{
  let fp=path.join(VAULT,'2026','2026-11',id+'.md')
  if(!fs.existsSync(fp)){
    fp=null
    function find(d,depth){if(fp||depth>4)return;try{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())find(p,depth+1);else if(e.name===id+'.md'){fp=p;return}}}catch{}}
    find(VAULT,0)
  }
  if(!fp)return null
  const t=fs.readFileSync(fp,'utf8')
  const title=(t.match(/^title:\s*(.+)$/m)||[])[1]||id
  const validUntil=(t.match(/memory_valid_until:\s*(.+)$/m)||[])[1]?.trim()||''
  const conf=(t.match(/memory_confidence:\s*(\w+)/m)||[])[1]||''
  const body=t.replace(/^---[\s\S]*?---/,'').replace(/## 补充（画像卡迁移[\s\S]*?(?=\n## |$)/,'').trim()
  return {id,title,validUntil,conf,body}
}).filter(Boolean)

let inbox=[]
try{inbox=JSON.parse(fs.readFileSync(INBOX,'utf8'))}catch{}
const pending=inbox.filter(i=>i.status==='pending')
const convPending=pending.filter(i=>i.source?.type==='conversation')
const accepted=inbox.filter(i=>i.status==='accepted'&&!i.memoryConverted)

const dups=[]
for(let i=0;i<mems.length;i++)for(let k=i+1;k<mems.length;k++){
  const r=overlap(mems[i].title+' '+mems[i].body.slice(0,300), mems[k].title+' '+mems[k].body.slice(0,300))
  if(r>0.5)dups.push([mems[i].title.slice(0,20),mems[k].title.slice(0,20),r.toFixed(2)])
}
const now=Date.now()
const expired=mems.filter(m=>{const d=Date.parse(m.validUntil);return m.validUntil&&m.validUntil!=='null'&&!isNaN(d)&&d<now})

const L=[]
L.push(`# 记忆周复盘 ${today()}`,'')
L.push('> 自动生成（零AI聚合）。仅建议，不自动改写/删除 memory，不自动 accept inbox。','')
L.push('## 总览')
L.push(`- memory 笔记：${mems.length} 篇`)
L.push(`- inbox pending：${pending.length}（会话候选 ${convPending.length}）`)
L.push(`- 已 accept 待转换：${accepted.length}（跑 convert-accepted-memory.mjs）`)
L.push(`- 疑似重复对：${dups.length}｜已过有效期：${expired.length}`,'')
if(convPending.length){L.push(`## 待审核会话候选（${convPending.length}）`);convPending.slice(0,20).forEach(i=>L.push(`- [ ] ${(i.title||'').replace(/^记忆候选：/,'')} _(${i.source?.excerpt||''})_`));L.push('')}
if(accepted.length){L.push(`## 已通过待转 memory（${accepted.length}）`);accepted.forEach(i=>L.push(`- ${i.title}（id:${i.vaultId||'?'}）`));L.push('')}
if(dups.length){L.push('## 疑似重复（建议合并，旧篇标 stale 不删）');dups.forEach(([a,b,r])=>L.push(`- ${a} ↔ ${b}（重合 ${r}）`));L.push('')}
if(expired.length){L.push('## 有效期已过（建议降 confidence 或更新）');expired.forEach(m=>L.push(`- ${m.title}（至 ${m.validUntil}）`));L.push('')}
if(!convPending.length&&!accepted.length&&!dups.length&&!expired.length)L.push('本周无待处理项。','')
L.push('## memory 清单');mems.forEach(m=>L.push(`- ${m.title}${m.conf?` [${m.conf}]`:''}${m.validUntil&&m.validUntil!=='null'?` (至${m.validUntil})`:''}`));L.push('')

const md=L.join('\n')
if(DRY){console.log('[dry]',md.length,'字符');console.log(md.slice(0,400));process.exit(0)}
fs.mkdirSync(OUT,{recursive:true})
const fp=path.join(OUT,`记忆周复盘_${today()}.md`)
fs.writeFileSync(fp,md)
console.log('✓ 写:',fp)
console.log(`memory ${mems.length} | pending ${convPending.length} | 待转换 ${accepted.length} | 重复 ${dups.length} | 过期 ${expired.length}`)
