#!/usr/bin/env node
// 值班报告生成器（个人助手 第三阶段）
//
// 输入：5 条自动化规则的产物 + 使用时长文件
// 输出：小问日报/YYYY-MM-DD.md
//
// 三段式：
//   1. 产物巡检：今天该有的产物有没有、时间新不新、漏跑标出来
//   2. 使用时长：读外部导出的 usagestats JSON（App 无 DUMP 权限，不直接采集）
//   3. 雷达摘要：读岗位/新闻/研究日志的结论行，做 5-10 条摘要
//
// 零模型调用：全部是确定性文本处理，不消耗积分。

import fs from 'node:fs'
import path from 'node:path'

const BASE = '/storage/emulated/0/Download/思忆集/忆集'
const OUT_DIR = path.join(BASE, '小问日报')
const PROFILE = path.join(BASE, '画像_昆明在职23')

// 今天是北京时间（Asia/Shanghai），用本地日期
function todayStr() {
  const d = new Date()
  const y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,'0'), day = String(d.getDate()).padStart(2,'0')
  return `${y}-${m}-${day}`
}
// SIYI-DUTY-TIMEFIX-20261123：第一个非 -- 开头的参数才是日期，避免 --force 被当日期
const DATE = process.argv.slice(2).find(a => !a.startsWith('--')) || todayStr()

// 5 条规则 → 产物路径（相对 BASE）
const RULES = [
  { id: 1, name: '岗位统一扫描', time: '07:00', job: 'daily-scan', files: [
    path.join(PROFILE, '岗位日报', `精筛可投_${DATE}.md`),
  ]},
  { id: 2, name: '每日新闻简报', time: '07:45', job: 'news-brief', files: [
    path.join(PROFILE, '新闻简报', `${DATE}.md`),
  ]},
  { id: 3, name: 'Hy4 免费状态监控', time: '09:00', job: 'hy4-probe', files: [
    path.join(BASE, '副业研究', 'hy4-状态记录.md'),
  ], mtimeWindow: true},
  { id: 4, name: '副业研究日报', time: '09:30', job: 'research-collect', files: [
    path.join(BASE, '副业研究', '研究日志.md'),
  ], mtimeWindow: true},
  { id: 5, name: '插件积分自动领取', time: '每日', files: [
    '/data/data/com.siyi.dshapp/files/dsh-home/channel-pack/state.json',
  ], mtimeWindow: true},
]

// SIYI-DUTY-SCHED-20261215：只读检查预期定时任务是否存在/重复/停用
const SCHEDULE_FILE = '/data/data/com.siyi.dshapp/files/dsh-home/storages/schedule.json'
const EXPECTED_TASKS = [
  { name: '岗位扫描', match: /全国岗位扫描|岗位全量采集/ },
  { name: '每日值班报告', match: /每日值班报告/ },
  { name: '每日新闻简报', match: /每日新闻简报/ },
  { name: 'Hy4 免费状态探测', match: /Hy4/ },
  { name: '副业研究数据采集', match: /副业研究/ },
  { name: '增量记忆提取', match: /增量记忆提取/ },
  { name: '每周额度池刷新', match: /额度池/ },
  { name: '每周个人助手复盘', match: /个人助手复盘/ },
  { name: '记忆周复盘', match: /记忆周复盘/ },
  { name: '岗位L2深核准备', match: /L2\s*深核/ },
  { name: '考研英语二泛读', match: /考研英语/ },
]
let scheduleTasks = []
let scheduleError = null
try {
  const s = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'))
  scheduleTasks = Object.entries(s.tables?.tasks || {}).map(([id, t]) => ({
    id, title: t.record?.title || '', status: t.status || 'active', sessionId: t.sessionId || '',
    kind: t.record?.kind || '', time: t.record?.time || '', scheduledAt: t.record?.scheduledAt || '',
  }))
} catch (e) { scheduleError = String(e && e.message || e) }
function inspectScheduleTasks() {
  if (scheduleError) return { error: scheduleError, rows: [], missing: ['读取 schedule.json 失败'] }
  const rows = EXPECTED_TASKS.map(ex => {
    const hits = scheduleTasks.filter(t => ex.match.test(t.title))
    const active = hits.filter(t => t.status === 'active')
    const status = active.length > 0 ? (active.length > 1 ? '重复' : '正常') : (hits.length ? '已停用' : '缺失')
    return { ...ex, hits, active, status }
  })
  const missing = rows.filter(r => r.status !== '正常').map(r => r.name + '(' + r.status + ')')
  return { error: null, rows, missing }
}
const scheduleCheck = inspectScheduleTasks()

// SIYI-DUTY-TIMEFIX-20261123：当前北京时间是否已过规则执行时间（time 形如 08:10；"每日"视为已到）
function ruleDue(rule) {
  if (!rule.time || !/^\d{1,2}:\d{2}$/.test(rule.time)) return true
  const now = new Date()
  const [hh, mm] = rule.time.split(":").map(Number)
  return now.getHours() * 60 + now.getMinutes() >= hh * 60 + mm
}

// SIYI-SCHED-FIX-20261206：任务状态目录（job-daily-scan.sh 写的 status.json）
const JOB_STATUS_DIR = path.join(BASE, '..', 'knowledge', 'jobs', 'daily-scan')

// 读某任务今天的状态（没有就返回 null）
function readJobStatus(jobName, date) {
  try {
    const p = path.join(JOB_STATUS_DIR, date + '.json')
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    return j.job === jobName ? j : null
  } catch { return null }
}

// 状态文件：小问日报停在 11-11 的漏跑检测
function inspectRule(rule) {
  const results = rule.files.map(f => {
    try {
      const st = fs.statSync(f)
      const ageH = (Date.now() - st.mtimeMs) / 3600000
      const fresh = rule.mtimeWindow ? ageH <= 30 : true
      return { file: f, ok: true, fresh, ageH: ageH.toFixed(1) }
    } catch {
      return { file: f, ok: false, fresh: false, ageH: null }
    }
  })
  const anyOk = results.some(r => r.ok)
  const anyFresh = results.some(r => r.fresh)
  let status = '正常'
  let detail = ''
  // SIYI-SCHED-FIX-20261206：有 status.json 时能区分「未启动 / 执行失败 / 被中断」
  const js = rule.job ? readJobStatus(rule.job, DATE) : null
  if (js) {
    const failedRoutes = (js.routes || []).filter(r => !r.ok)
    const missingArt = (js.artifacts || []).filter(a => !a.ok)
    if (js.status === 'success' && anyFresh) {
      status = '正常'
    } else if (js.status === 'partial') {
      status = '部分失败'
      detail = failedRoutes.length
        ? '失败: ' + failedRoutes.map(r => r.name).join(',')
        : (missingArt.length ? '缺产物: ' + missingArt.map(a => a.path.split('/').pop()).join(',') : '')
    } else if (js.status === 'running') {
      status = '运行中'
      detail = '已跑 ' + ((js.routes || []).filter(r => r.ok).length) + '/' + (js.routes || []).length + ' 路'
    } else {
      status = '执行失败'
      detail = js.status || ''
    }
  } else if (!anyOk) {
    // SIYI-DUTY-TIMEFIX-20261123：未到执行时间的不算漏跑，标待执行
    status = ruleDue(rule) ? '漏跑' : '待执行'
  } else if (!anyFresh) {
    status = '产物过期'
  }
  return { ...rule, status, detail, results }
}

// 雷达摘要：从结论行/今日推荐提取
function firstLine(file, pattern, maxLen=160) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    // 从后往前找匹配（最新结论）
    for (let i = lines.length - 1; i >= 0; i--) {
      if (pattern.test(lines[i])) {
        let s = lines[i].replace(/^[-#> ]+/, '').trim()
        if (s.length > maxLen) s = s.slice(0, maxLen) + '…'
        return s
      }
    }
  } catch {}
  return null
}
function summaryLine(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    for (const l of text.split('\n')) {
      if (/^- 抓取|^- 高才|^- 决策分布|^- 当前.*淡季|^- 分池[:：]/.test(l)) return l.replace(/^- /,'').trim()
    }
  } catch {}
  return null
}

const rules = RULES.map(inspectRule)
const normal = rules.filter(r=>r.status==='正常').length
// SIYI-DUTY-TIMEFIX-20261123：待执行不计异常
const pending = rules.filter(r=>r.status==='待执行').length
const missing = rules.filter(r=>r.status!=='正常' && r.status!=='待执行')

// 使用时长：读外部导出
const usagePath = '/storage/emulated/0/思忆集/app/usagestats-latest.json'
let usage = null
try { usage = JSON.parse(fs.readFileSync(usagePath,'utf8')) } catch {}

let md = `# 小问日报 ${DATE}\n\n`
md += `生成时间 ${new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}　共 ${rules.length} 项，正常 ${normal}，异常 ${missing.length}${pending ? `，待执行 ${pending}` : ''}\n\n`
md += `## 规则产出\n`
for (const r of rules) {
  const mark = r.status==='正常' ? '✓' : '✗'
  md += `- [${mark}] ${r.name}（${r.time}）→ ${r.status}\n`
  for (const f of r.results) {
    if (!f.ok) md += `    缺: ${path.basename(f.file)}\n`
    else if (!f.fresh) md += `    过期 ${f.ageH}h: ${path.basename(f.file)}\n`
  }
}
md += `\n## 定时任务检查\n`
if (scheduleCheck.error) md += `- ✗ 读取 schedule.json 失败: ${scheduleCheck.error}\n`
else {
  const okCount = scheduleCheck.rows.filter(r => r.status === '正常').length
  md += `- ${okCount}/${scheduleCheck.rows.length} 项正常\n`
  for (const ex of scheduleCheck.rows) {
    if (ex.status !== '正常') {
      md += `- [✗] ${ex.name} → ${ex.status}`
      if (ex.hits.length) md += `（${ex.hits.map(t => t.status + ':' + t.sessionId.slice(-8)).join(', ')}）`
      md += `\n`
    }
  }
}
md += `\n## 雷达摘要\n`
const jobFile = path.join(PROFILE,'岗位日报',`精筛可投_${DATE}.md`)
const newsFile = path.join(PROFILE,'新闻简报',`${DATE}.md`)
const researchFile = path.join(BASE,'副业研究','研究日志.md')
const jobSum = summaryLine(jobFile)
const newsSum = summaryLine(newsFile)
const researchCon = firstLine(researchFile, /^(?:-\s*)?(?:今日)?结论[:：]/)
md += `- 岗位：${jobSum || '今日无岗位日报'}\n`
md += `- 新闻：${newsSum || '今日无新闻简报'}\n`
md += `- 副业：${researchCon || '今日无新结论'}\n`
md += `\n## 使用时长\n`
if (usage && usage.totalMinutes != null) {
  md += `- App 前台时长：${usage.totalMinutes} 分钟（来源：外部导出）\n`
} else {
  md += `- 无外部导出数据（App 身份无 DUMP 权限，需 shizuku/rish 导出）\n`
}
md += `\n## 需要你做的事\n`
if (missing.length) {
  for (const r of missing) md += `- 检查「${r.name}」为什么${r.status}\n`
}
if (scheduleCheck.missing.length) {
  md += `- 检查定时任务：${scheduleCheck.missing.join('、')}\n`
}
if (!missing.length && !scheduleCheck.missing.length) md += `- 无。今天没有发现异常。\n`

fs.mkdirSync(OUT_DIR, { recursive: true })
const outFile = path.join(OUT_DIR, `${DATE}.md`)
// 保护历史报告：已存在则不覆盖（除非 --force），避免回看历史时误改当日真实记录
if (fs.existsSync(outFile) && !process.argv.includes('--force')) {
  console.log('报告已存在，跳过（加 --force 才覆盖）:', outFile)
  process.exit(0)
}
fs.writeFileSync(outFile, md, 'utf8')
console.log('值班报告已生成:', outFile)
console.log(`规则: ${normal}/${rules.length} 正常 | 漏跑/异常: ${missing.length}` + (pending ? ` | 待执行: ${pending}` : ''))
