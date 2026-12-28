// 笔记编辑提案（AI 改稿安全契约）
//
// ── 为什么需要它 ──────────────────────────────────────────
// 方案硬约束：
//   1. AI 只能改「选中范围」，不能整篇覆盖
//   2. 必须 diff 确认，用户看到改了什么
//   3. 应用时带 expectedRevision，冲突不覆盖
//   4. 可一步撤销
//
// 本模块是纯数据层：生成提案、计算 diff、校验、生成应用指令。
// 不调模型、不写文件、不碰前端。

export const PROPOSAL_SCHEMA = 'siyi.edit-proposal/v1'
export const DIFF_SCHEMA = 'siyi.edit-diff/v1'

/**
 * 校验选区是否在正文中真实存在。
 * AI 返回的 quote 必须能在原文精确定位——这是防幻觉和防误改的关键。
 */
export function locateSelection(body, selection) {
  const q = String(selection || '')
  if (!q) return null
  const idx = body.indexOf(q)
  if (idx < 0) return null
  // 多重出现时拒绝（无法确定要改哪一处）
  if (body.indexOf(q, idx + 1) >= 0) return null
  return { quote: q, start: idx, end: idx + q.length }
}

/**
 * 生成改稿提案。
 * @param noteId 目标笔记 id
 * @param revision 当前 revision（作为 expectedRevision）
 * @param selection 原文选区（必须唯一存在）
 * @param replacement 替换文本
 * @param reason AI 给出的理由
 */
export function createEditProposal({ noteId, revision, selection, replacement, reason = '' } = {}) {
  if (!noteId) throw new Error('noteId 必填')
  if (!/^[0-9a-f]{64}$/.test(String(revision || ''))) throw new Error('revision 必须是 64 位 sha256')
  return {
    schema: PROPOSAL_SCHEMA,
    id: 'prop_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    noteId: String(noteId),
    baseRevision: String(revision),
    selection: String(selection || ''),
    replacement: String(replacement || ''),
    reason: String(reason || ''),
    status: 'proposed',   // proposed | accepted | rejected | applied | conflict
    createdAt: new Date().toISOString(),
  }
}

/** 计算行级 diff（简化版 LCS），只用于展示，不用于应用。 */
export function computeDiff(before, after) {
  const a = String(before || '').split('\n')
  const b = String(after || '').split('\n')
  const n = a.length, m = b.length
  // LCS 表
  const dp = Array.from({length:n+1},()=>new Array(m+1).fill(0))
  for (let i=n-1;i>=0;i--) for (let j=m-1;j>=0;j--) {
    dp[i][j] = a[i]===b[j] ? dp[i+1][j+1]+1 : Math.max(dp[i+1][j],dp[i][j+1])
  }
  const rows = []
  let i=0,j=0
  while (i<n && j<m) {
    if (a[i]===b[j]) { rows.push({type:'same',text:a[i]}); i++; j++ }
    else if (dp[i+1][j] >= dp[i][j+1]) { rows.push({type:'-',text:a[i]}); i++ }
    else { rows.push({type:'+',text:b[j]}); j++ }
  }
  while (i<n) rows.push({type:'-',text:a[i++]})
  while (j<m) rows.push({type:'+',text:b[j++]})
  return {
    schema: DIFF_SCHEMA,
    rows,
    added: rows.filter(r=>r.type==='+').length,
    removed: rows.filter(r=>r.type==='-').length,
  }
}

/**
 * 生成应用指令（不执行）。
 * 校验：选区必须唯一存在；替换后正文变化必须有意义。
 */
export function buildApplyInstruction(proposal, body) {
  if (!proposal || proposal.status !== 'accepted') {
    return { ok:false, error:'提案未接受' }
  }
  const sel = locateSelection(body, proposal.selection)
  if (!sel) {
    return { ok:false, error:'选区在正文中不存在或不唯一', code:'SELECTION_NOT_FOUND' }
  }
  const newBody = body.slice(0, sel.start) + proposal.replacement + body.slice(sel.end)
  if (newBody === body) {
    return { ok:false, error:'替换后正文无变化', code:'NO_CHANGE' }
  }
  return {
    ok: true,
    instruction: {
      kind: 'note.save',
      id: proposal.noteId,
      body: newBody,
      expectedRevision: proposal.baseRevision,
      editScope: { start: sel.start, end: sel.end },
    },
    diff: computeDiff(body, newBody),
  }
}

/**
 * 一步撤销：记录应用前的正文，生成回滚指令。
 */
export function buildUndoInstruction(proposal, bodyBefore, revisionAfter) {
  if (!proposal || proposal.status !== 'applied') return { ok:false, error:'提案未应用' }
  return {
    ok: true,
    instruction: {
      kind: 'note.save',
      id: proposal.noteId,
      body: bodyBefore,
      expectedRevision: revisionAfter,
      note: '撤销 ' + proposal.id,
    },
  }
}
