#!/usr/bin/env node
// L2 深核候选准备（SIYI-L2-PREP-20261209）
// 从最新 新鲜候选_*.json 选 L1 高分 Top N，生成待 LLM 多agent 深核清单。
// 零AI、零网络：只做筛选+排序+输出，供 schedule 触发的 AI workflow 读取。
// 用法：node scripts/l2-prepare.mjs [--top=15]
import fs from 'node:fs'
import path from 'node:path'
const PROF='/storage/emulated/0/Download/思忆集/忆集/画像_昆明在职23'
const DIR=path.join(PROF,'岗位日报')
const OUT_DIR='/storage/emulated/0/思忆集/knowledge/jobs/l2-deepreview'
const top=Number((process.argv.find(a=>a.startsWith('--top='))||'').split('=')[1]||15)
fs.mkdirSync(OUT_DIR,{recursive:true})
const today=()=>new Date(Date.now()+8*3600e3).toISOString().slice(0,10)

const files=fs.readdirSync(DIR).filter(f=>/^新鲜候选_.*\.json$/.test(f)&&!f.includes('_test')).sort()
const latest=files[files.length-1]
if(!latest){console.log('无候选JSON');process.exit(0)}
const all=JSON.parse(fs.readFileSync(path.join(DIR,latest),'utf8'))
// L1 高分：score>=70 或 verdict 可投/A；必须有详情URL；按分排序
const scored=all.filter(r=>r.url&&/zhaopin|jobdetail/.test(r.url))
  .map(r=>({...r,_s:Number(r.score||r.net||0)}))
  .filter(r=>r._s>=70||/^(A|可投)/.test(r.verdict||''))
  .sort((a,b)=>b._s-a._s)
  .slice(0,top)
const list=scored.map((r,i)=>({
  rank:i+1,title:r.title,company:r.comp,city:r.city,dist:r.dist,
  sal:r.sal,net:r.net,edu:r.edu,exp:r.exp,score:r._s,
  labels:r.labels,good:r.good,url:r.url,
  l1verdict:r.verdict||'',l1hit:r.hit||''
}))
const date=today()
const out={date,source:latest,total:all.length,selected:list.length,
  instruction:'对每个岗位用 read_page/web_fetch 抓真实JD，按 SOP L2 评分：fetched校验(失败不给A/score<75)、倒班-25/台账-15/派遣-20、双休白班+12、对口+10、Python+5、地域成都重庆+8。输出 jd_summary/shift/redflag/score/verdict(A/B/坑)/action。',
  jobs:list}
const fp=path.join(OUT_DIR,`${date}-l2-input.json`)
fs.writeFileSync(fp,JSON.stringify(out,null,2))
// 同时写一份易读 MD 清单
const md=['# L2 深核待办 '+date,`> L1源：${latest}｜候选${all.length}→精选${list.length}`,
'','AI 任务：分2组并行深核下列岗位真实JD，结果写回 岗位日报/L2深核_'+date+'.md','',
...list.map(j=>`${j.rank}. 【${j.city}】${j.title} · ${j.comp} · ${j.sal} · L1分${j._s}\n   ${j.url}`)].join('\n')
fs.writeFileSync(path.join(OUT_DIR,`${date}-l2-todo.md`),md)
console.log(`✓ 最新候选 ${all.length}，精选 Top${list.length} 待 L2 深核`)
console.log('输入:',fp)
console.log('清单:',path.join(OUT_DIR,`${date}-l2-todo.md`))
list.slice(0,5).forEach(j=>console.log(`  ${j.rank}. ${j.title.slice(0,24)} ${j.city} ${j.sal}`))
