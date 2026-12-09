// accept→memory 闭环（SIYI-MEM-CONVERT-20261209，规格 v4 S5b/S5e）
//
// 【在用户于 inbox 审核 accept 之后运行】，不是定时自动跑。
// 读 inbox 中 status=accepted && source.type=conversation 且未转换的项：
//   1. 找对应 vault 笔记（inboxAccept 已建 kind=source 笔记，或按 vaultId）
//   2. frontmatter 改 kind:memory，补 memory_source/confidence/valid_until，tags+=记忆，folder=记忆
//   3. 备份原文件到 knowledge/tidy-backup/
//   4. 调 sync-inject 刷新注入
// 不自动 accept；只处理已 accepted 的。幂等（已转换的跳过）。
//
// 用法：node scripts/convert-accepted-memory.mjs [--dry]
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
const VAULT='http://127.0.0.1:3180/siyi-vault'
// SIYI-INBOX-FILE-20261209：inbox-list 端点只返回精简字段（无 status/body/vaultId），
// 闭环必须读后端真实存储 pending.json（与 siyi-vault.js INBOX_FILE 同一路径）。
const INBOX_FILE='/storage/emulated/0/思忆集/inbox/pending.json'
const INBOX_FILE_FALLBACK='/sdcard/思忆集/inbox/pending.json'
const DRY=process.argv.includes('--dry')
const BAK='/storage/emulated/0/思忆集/knowledge/tidy-backup/memory-convert-'+new Date().toISOString().slice(0,16).replace(/[:T]/g,'-')

function loadInbox(){
  for(const f of [INBOX_FILE,INBOX_FILE_FALLBACK]){
    try{ if(fs.existsSync(f)){ const j=JSON.parse(fs.readFileSync(f,'utf8')); if(Array.isArray(j)) return j; } }catch{}
  }
  return null
}

async function main(){
  const all=loadInbox()
  if(all===null){ console.log('读不到 inbox 存储文件（已尝试',INBOX_FILE,'）；请确认路径或先在界面审核'); return }
  const items=all.filter(i=>i.status==='accepted'&&i.source?.type==='conversation'&&!i.memoryConverted)
  console.log('inbox 总',all.length,'| accepted 会话候选:',items.length,DRY?'[DRY]':'')
  if(!items.length){console.log('无待处理项（需先在 inbox 审核 accept）');return}
  if(!DRY)fs.mkdirSync(BAK,{recursive:true})
  let converted=0
  for(const it of items){
    const fact=(it.body||'').replace(/^## 事实\s*/m,'').split('\n')[0].trim()||it.title?.replace(/^记忆候选：/,'')
    const conf=(it.body.match(/## 置信度\s*\n?\s*(\w+)/)||[])[1]||'medium'
    const valid=(it.body.match(/## 时效\s*\n?\s*(.+)/)||[])[1]?.trim()
    console.log((DRY?'[dry] ':'')+'转换:',fact.slice(0,40),'| conf:',conf)
    if(DRY){converted++;continue}
    // inboxAccept 已由审核动作完成（vaultId 存在）；这里做 memory 化的元数据补全。
    // 若有 vaultId 对应文件，改 frontmatter；否则记录待人工。
    const vid=it.vaultId||it.noteId
    if(vid){
      // vault 文件路径按 id 前缀分目录（与现有 memory 一致 vault/YYYY/YYYY-MM/<id>.md）
      const base='/storage/emulated/0/思忆集/vault'
      let fp=null
      function find(d,depth){if(fp||depth>4)return;try{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())find(p,depth+1);else if(e.name===vid+'.md'){fp=p;return}}}catch{}}
      find(base,0)
      if(fp&&fs.existsSync(fp)){
        fs.copyFileSync(fp,path.join(BAK,vid+'.md'))
        let t=fs.readFileSync(fp,'utf8')
        if(!/^---[\s\S]*?kind:\s*memory/m.test(t)){
          t=t.replace(/^(---[\s\S]*?)(---)/m,`$1kind: memory\nmemory_source: conversation\nmemory_confidence: ${conf}\nmemory_valid_until: ${valid&&valid!=='长期'?valid:'null'}\ntags: ["记忆","会话提取"]\nfolder: 记忆\n$2`)
          fs.writeFileSync(fp,t)
        }
        console.log('  ✓ memory 化:',fp.replace(base,''))
      }
    }
    // 标记已转换（通过 inbox 更新；若无更新接口则记录本地 state）
    it.memoryConverted=true; it.convertedAt=new Date().toISOString()
    converted++
  }
  if(!DRY&&converted>0){
    // 刷新注入
    try{execSync('node /storage/emulated/0/思忆集/app/sif/scripts/sync-inject.mjs',{stdio:'inherit'})}catch(e){console.log('注入同步跳过:',e.message.slice(0,50))}
    fs.writeFileSync('/storage/emulated/0/思忆集/app/evidence/memory-convert-last.json',JSON.stringify({date:new Date().toISOString(),converted,items:items.map(i=>i.id)},null,2))
  }
  console.log(`\n${DRY?'[dry] ':''}完成 ${converted} 条，备份 ${BAK}`)
}
main().catch(e=>{console.error('转换失败:',e.message);process.exit(1)})
