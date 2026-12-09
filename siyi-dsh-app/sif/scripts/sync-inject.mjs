// 注入同步（SIYI-SYNC-INJECT-20261209，规格 v4 S1b）
// 读 7 篇 memory → 生成摘要 → 替换 prompt-inject.md 的 V1 区块（标题到标记行）。
// 口径硬规则 3 条保持不变；只在 memory 变更后手动/闭环调用，不每次会话跑。
// 用法：node scripts/sync-inject.mjs [--dry]
import fs from 'node:fs'
const PI='/data/data/com.siyi.dshapp/files/dsh-home/prompt-inject.md'
const MEMDIR='/storage/emulated/0/思忆集/vault/2026/2026-11'
const MEM_IDS=['01M7M6QHV36VX7NVDH462JT8SV','01M7S0QDMVY5204BGE684H2AT0','01M7S1ME07TJ6QH88FWPMKM74B','01M7S2SVT9B9793MBW5HX5WWTV','01M7S8V79WM2H0PXTDZWH5P21F','01M7SJ9XEDX03DTWH9WBHWB48K','01M7SKXWDBHF9FHY0QQTKHGC71']
const DRY=process.argv.includes('--dry')

function summary(id){
  const t=fs.readFileSync(`${MEMDIR}/${id}.md`,'utf8').replace(/^---[\s\S]*?---/,'')
  const title=(t.match(/^title:\s*(.+)$/m)||[])[1]||t.split('\n').find(l=>l.startsWith('#'))?.replace(/^#+\s*/,'')||''
  const first=t.split('\n').map(l=>l.trim()).find(l=>l&&!l.startsWith('#')&&!l.startsWith('|')&&l.length>20)||''
  return '- '+title.replace(/^用户/,'')+'：'+first.replace(/[#*_>]/g,'').slice(0,75)
}
const facts=MEM_IDS.map(summary).join('\n')
const block=`## 用户个人事实（vault memory，2026-12-09 注入）

口径硬规则：
1. 「在职」= 过渡岗（保安→消控），不是目标行业在职；岗位条目必须区分过渡岗与目标岗（硬件/嵌入式）两套参照。
2. 任何「占收入X%」「相当于X个月支出」换算，在画像 D 区 P0 补齐前一律写「量级待补」，不得用 3000-5000 元/月他人口径代入。
3. 双城口径：昆明（当前，成本端）与深圳（2027-12 后，收入端）分列，不合并计算。

事实清单（vault kind:memory ${MEM_IDS.length} 篇摘要，按更新时间）：
${facts}

规则：涉及用户个人情况（经历/证书/方向/收入/时间窗）先读 vault 的 kind:memory 笔记核对，不要凭印象回答；记忆与画像卡冲突时以日期较新者为准并提示用户。

<!-- SIYI-MEM-INJECT-V1 -->`

let s=fs.readFileSync(PI,'utf8')
const startMarker='## 用户个人事实'
const endMarker='<!-- SIYI-MEM-INJECT-V1 -->'
const si=s.indexOf(startMarker)
const ei=s.indexOf(endMarker)
if(si<0||ei<0||ei<si){console.error('未找到注入区块边界，中止（不破坏原文件）');process.exit(1)}
const before=s.slice(0,si)
const after=s.slice(ei+endMarker.length)
const next=before+block+after
if(DRY){console.log('[dry] 将替换',ei+endMarker.length-si,'字符 →',block.length,'字符');process.exit(0)}
fs.writeFileSync(PI,next)
console.log('✓ 注入区块已同步，新大小',next.length,'B，V1标记',(next.match(/SIYI-MEM-INJECT-V1/g)||[]).length)
