// 每日增量记忆提取（SIYI-MEM-EXTRACT-20261209，规格 v4 S5/S9）
//
// 流程：读 state（已处理会话）→ scanSessions 找新真实会话 → AI 提稳定事实 →
//       2-gram 去重（对现有 memory + 本批）→ inbox-add(source=conversation, pending) → 更新 state。
// 硬边界：只进 inbox pending，绝不自动 accept；不写 vault memory。
// 失败：catch 写 state.failures，连续2天失败由汇报/值班提示用户。
//
// 用法：node scripts/daily-memory-extract.mjs [--max=N] [--dry]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanSessions } from '../core/mindmap/session-scan.mjs'
import { loadMemoryNotes } from './memory-notes.mjs'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const SIF = path.resolve(DIR, '..')
const STATE_DIR = path.join(SIF, 'state')
const STATE_F = path.join(STATE_DIR, 'memory-extract.json')
const EVID = '/storage/emulated/0/思忆集/app/evidence'
const VAULT = 'http://127.0.0.1:3180/siyi-vault'
const BENCH = 'http://127.0.0.1:3180/siyi-bench/run'
const INBOX_FILE = '/storage/emulated/0/思忆集/inbox/pending.json'
const MAX_NEW = Number((process.argv.find(a=>a.startsWith('--max='))||'').split('=')[1]||8)
const DRY = process.argv.includes('--dry')

fs.mkdirSync(STATE_DIR,{recursive:true}); fs.mkdirSync(EVID,{recursive:true})
const log=(...a)=>console.log('[mem-extract]',...a)
const today=()=>new Date(Date.now()+8*3600e3).toISOString().slice(0,10)

function loadState(){
  try{return JSON.parse(fs.readFileSync(STATE_F,'utf8'))}catch{return {processed:{},lastRun:null,lastRunOk:null,failures:[],totalAdded:0}}
}
function saveState(s){fs.writeFileSync(STATE_F,JSON.stringify(s,null,2))}
function grams(s){const t=String(s).replace(/[\s，。、,.·（）()【】]/g,'');const g=new Set();for(let i=0;i<t.length-1;i++)g.add(t.slice(i,i+2));return g}
function memGrams(){
  const notes = loadMemoryNotes()
  const txt = notes.map(n => `${n.title}\n${n.body}`).join('\n')
  return grams(txt)
}
function pendingGrams(){
  try {
    const items = JSON.parse(fs.readFileSync(INBOX_FILE, 'utf8'))
    return (Array.isArray(items) ? items : [])
      .filter(i => i.status === 'pending')
      .map(i => grams(`${i.body || ''}\n${i.title || ''}`))
  } catch { return [] }
}
function isDup(fact, memG, batchG, pendingG = []){
  const a = grams(fact); if (!a.size) return true
  const close = (other) => {
    if (!other) return false
    let hit = 0
    for (const g of a) if (other.has(g)) hit++
    return hit / a.size > 0.6
  }
  if (close(memG)) return true
  for (const bg of batchG) if (close(bg)) return true
  for (const pg of pendingG) if (close(pg)) return true
  return false
}

const EXCLUDE=/知识抽取引擎|【任务】|只回复|只输出|siyi-vault|job-daily-scan|SiyiCap|自动化|定时|purge|悬浮窗|FloatingX|build-|APK|workflow|记忆与知识|执行规格|inbox-add|daily-memory/i
const SYS=`【任务】从下面会话的用户消息中抽取"关于用户本人的稳定事实"。只输出JSON。
【硬约束】
1. 只抽四类：稳定事实(学历/证书/经历/居住地/身体特征)、偏好习惯、明确决定、硬约束(收入底线/时间窗/不可谈判项)
2. 不抽：一次性任务、调试过程、临时查询、模型/AI自述、他人信息、安全测试链接、纯工具操作
3. 每条 fact ≤40字，必须能在用户消息找到依据；quote 逐字复制 ≤60字
4. confidence: high=明确自述/medium=可推断/low=模糊
5. valid_until: 有时间窗写 YYYY-MM，否则 null
6. 没有可抽事实返回 {"items":[]}
格式：{"items":[{"fact":"","quote":"","confidence":"","valid_until":null}]}`

async function extractSession(raw){
  const userMsg=String(raw||'').replace(/\s+/g,' ').slice(0,600)
  if(userMsg.length<60)return []
  const body={provider:'workbuddy',model:'hy4flash-free',prompt:SYS+'\n\n【会话】\n'+userMsg,earlyExitOnJson:true,timeoutMs:90000}
  for(const [pv,md] of [['workbuddy','hy4flash-free'],['buddy','hy4flash-free'],['workbuddy','hy3']]){
    body.provider=pv;body.model=md
    try{
      const r=await fetch(BENCH,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(100000)})
      const j=await r.json()
      const txt=j.text||''
      const m=txt.match(/\{[\s\S]*"items"[\s\S]*\}/)
      if(!m)continue
      const parsed=JSON.parse(m[0])
      return (parsed.items||[]).filter(it=>it&&it.fact&&it.quote)
    }catch(e){log('  模型通道',pv,md,'失败:',String(e.message).slice(0,40))}
  }
  return null // 全部通道失败
}

async function inboxAdd(f){
  const body=`## 事实\n${f.fact}\n\n## 来源\nconversation · 每日增量提取 ${today()}\n\n## 证据\n> ${f.quote}\n\n## 置信度\n${f.confidence||'medium'}\n\n## 时效\n${f.valid_until||'长期'}`
  const r=await fetch(VAULT+'/inbox-add',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({title:`记忆候选：${f.fact}`,body,source:{type:'conversation',ref:'daily-memory-extract',excerpt:f.quote}}),
    signal:AbortSignal.timeout(20000)})
  return r.ok
}

async function main(){
  const state=loadState()
  const memG=memGrams()
  const pendingG=pendingGrams()
  const scan=scanSessions()
  const all=scan.sessions||[]
  // 候选：真实用户会话、未处理过、过滤工具/任务
  const candidates=all.filter(s=>{
    if(!(s.userMessages>=2)||!(s.raw&&s.raw.length>=60))return false
    if(EXCLUDE.test(s.title||''))return false
    if(state.processed[s.uid])return false
    const toolHits=(s.raw.match(/node |\.mjs|fetch\(|grep|logcat|ps -A|kill -9|siyi-vault\/|device_|SiyiCap|inbox-add|01M9CHK/g)||[]).length
    if(toolHits>=8)return false
    return true
  }).sort((a,b)=>(b.mtimeMs||0)-(a.mtimeMs||0)).slice(0,MAX_NEW)

  log(`扫描 ${all.length} 会话，新候选 ${candidates.length}（上限${MAX_NEW}）${DRY?' [DRY]':''}`)
  let scanned=0,extracted=0,dedup=0,added=0,failed=0
  const batchG=[]
  const newProcessed={}
  for(const s of candidates){
    scanned++
    const items=await extractSession(s.raw)
    state.processed[s.uid]=Date.now(); newProcessed[s.uid]=1
    if(items===null){failed++;state.failures.push({task:'extract',at:new Date().toISOString(),error:'model channels all failed: '+(s.uid||'').slice(0,20)});continue}
    extracted+=items.length
    for(const f of items){
      if(isDup(f.fact,memG,batchG,pendingG)){dedup++;continue}
      batchG.push(grams(f.fact))
      if(DRY){log('  [dry] 将加入:',f.fact);added++;continue}
      const ok=await inboxAdd(f)
      if(ok){added++;state.totalAdded=(state.totalAdded||0)+1;log('  +',f.fact)}
      else failed++
    }
  }
  // 只保留最近500条processed记录，避免state无限膨胀
  const keys=Object.keys(state.processed)
  if(keys.length>2000){const keep=keys.slice(-1500);const np={};keep.forEach(k=>np[k]=state.processed[k]);state.processed=np}
  state.lastRun=new Date().toISOString()
  state.lastRunOk=failed===0
  if(failed===0)state.failures=[]
  else state.failures=state.failures.slice(-20)
  saveState(state)
  const summary={date:today(),scanned,extracted,dedup,added,failed,totalAdded:state.totalAdded}
  fs.writeFileSync(path.join(EVID,'memory-extract-last.json'),JSON.stringify(summary,null,2))
  log('完成:',JSON.stringify(summary))
}
main().catch(e=>{
  const state=loadState();state.failures=state.failures||[];
  state.failures.push({task:'daily-memory-extract',at:new Date().toISOString(),error:String(e.message).slice(0,120)});
  saveState(state);console.error('[mem-extract] 致命错误:',e.message);process.exit(1)
})
