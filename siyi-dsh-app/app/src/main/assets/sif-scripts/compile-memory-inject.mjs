// 从 vault kind:memory 自动编译 prompt-inject.md 的「用户个人事实」段
// 用法：node scripts/compile-memory-inject.mjs [--dry]
// 硬边界：只编译已 accepted 的 memory，排除 secret 与已过期 memory_valid_until
import fs from 'node:fs'
import path from 'node:path'
import { createVaultService } from '../core/vault/service.mjs'

const ROOT = '/storage/emulated/0/思忆集'
const VAULT = path.join(ROOT, 'vault')
const TARGET = '/data/data/com.siyi.dshapp/files/dsh-home/prompt-inject.md'
const START = '## 用户个人事实（vault memory'
const END = '<!-- SIYI-MEM-INJECT-V1 -->'
const DRY = process.argv.includes('--dry')

const svc = createVaultService({ root: VAULT })
const { items } = svc.list({ limit: 100000, includeSensitive: false })
const today = new Date().toISOString().slice(0, 10)
const mems = items
  .filter(x => x.kind === 'memory' && x.status === 'active' && x.sensitivity !== 'secret')
  .filter(x => {
    const vu = x.memory_valid_until
    if (!vu) return true
    return String(vu).slice(0, 10) >= today
  })
  .sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')))

const lines = []
lines.push('## 用户个人事实（vault memory，编译于 ' + today + '，共 ' + mems.length + ' 篇有效记忆）')
lines.push('')
lines.push('口径硬规则：')
lines.push('1. 「在职」= 过渡岗（保安→消控），不是目标行业在职；岗位条目必须区分过渡岗与目标岗（硬件/嵌入式）两套参照。')
lines.push('2. 任何「占收入X%」「相当于X个月支出」换算，在画像 D 区 P0 补齐前一律写「量级待补」，不得用 3000-5000 元/月他人口径代入。')
lines.push('3. 双城口径：昆明（当前，成本端）与深圳（2027-12 后，收入端）分列，不合并计算。')
lines.push('')
lines.push('事实清单（vault kind:memory ' + mems.length + ' 篇，按 updated 倒序）：')
for (const m of mems) {
  const full = svc.get(m.id)
  const first = full.body.trim().split('\n').map(s => s.trim()).find(s => s && !s.startsWith('#') && !s.startsWith('>')) || ''
  const clean = first.replace(/\*\*/g, '').replace(/\s+/g, ' ').slice(0, 110)
  const upd = String(m.updated || '').slice(0, 10)
  lines.push(`- ${m.title}：${upd} ${clean}`)
}
lines.push('')
lines.push('规则：涉及用户个人情况（经历/证书/方向/收入/时间窗）先读 vault 的 kind:memory 笔记核对，不要凭印象回答；记忆与画像卡冲突时以日期较新者为准并提示用户。')
lines.push('')
lines.push(END)

const block = lines.join('\n')
if (DRY) { console.log(block); process.exit(0) }
let txt = fs.readFileSync(TARGET, 'utf8')
const s = txt.indexOf(START)
const e = txt.indexOf(END)
if (s < 0 || e < 0 || e <= s) throw new Error('prompt-inject.md 标记缺失，未修改')
const out = txt.slice(0, s) + block + txt.slice(e + END.length)
fs.writeFileSync(TARGET, out, 'utf8')
console.log('compiled', mems.length, 'memories ->', TARGET, 'bytes=', Buffer.byteLength(out))
