// 注入同步（SIYI-SYNC-INJECT-20261209，规格 v4 S1b；20261215 改动态 memory 发现）
// 读 vault 中全部 kind:memory → 生成摘要 → 替换 prompt-inject.md 的 V1 区块（标题到标记行）。
// 口径硬规则 3 条保持不变；只在 memory 变更后由 accept 闭环/手动调用，不每次会话跑。
// 用法：node scripts/sync-inject.mjs [--dry]
import fs from 'node:fs'
import { loadMemoryNotes } from './memory-notes.mjs'

const PI = process.env.SIYI_PROMPT_INJECT || '/data/data/com.siyi.dshapp/files/dsh-home/prompt-inject.md'
const DRY = process.argv.includes('--dry')
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)

function summary(n) {
  const text = n.body || ''
  const title = n.title || ''
  const first = text.split('\n').map(l => l.trim())
    .find(l => l && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>') && l.length > 8) || ''
  return '- ' + title.replace(/^用户/, '') + '：' + first.replace(/[#*_>]/g, '').slice(0, 75)
}

const notes = loadMemoryNotes()
const facts = notes.length ? notes.map(summary).join('\n') : '- （暂无 kind:memory 笔记）'
const block = `## 用户个人事实（vault memory，${today()} 注入）

口径硬规则：
1. 「在职」= 过渡岗（保安→消控），不是目标行业在职；岗位条目必须区分过渡岗与目标岗（硬件/嵌入式）两套参照。
2. 任何「占收入X%」「相当于X个月支出」换算，在画像 D 区 P0 补齐前一律写「量级待补」，不得用 3000-5000 元/月他人口径代入。
3. 双城口径：昆明（当前，成本端）与深圳（2027-12 后，收入端）分列，不合并计算。

事实清单（vault kind:memory ${notes.length} 篇摘要，按更新时间倒序）：
${facts}

规则：涉及用户个人情况（经历/证书/方向/收入/时间窗）先读 vault 的 kind:memory 笔记核对，不要凭印象回答；记忆与画像卡冲突时以日期较新者为准并提示用户。

<!-- SIYI-MEM-INJECT-V1 -->`

const s = fs.readFileSync(PI, 'utf8')
const startMarker = '## 用户个人事实'
const endMarker = '<!-- SIYI-MEM-INJECT-V1 -->'
const si = s.indexOf(startMarker)
const ei = s.indexOf(endMarker)
if (si < 0 || ei < 0 || ei < si) { console.error('未找到注入区块边界，中止（不破坏原文件）'); process.exit(1) }
const before = s.slice(0, si)
const after = s.slice(ei + endMarker.length)
const next = before + block + after
if (DRY) { console.log('[dry] memory数', notes.length, '将替换', ei + endMarker.length - si, '字符 →', block.length, '字符'); process.exit(0) }
fs.writeFileSync(PI + '.tmp', next)
fs.renameSync(PI + '.tmp', PI)
console.log('✓ 注入区块已同步，memory数', notes.length, '新大小', next.length, 'B，V1标记', (next.match(/SIYI-MEM-INJECT-V1/g) || []).length)
