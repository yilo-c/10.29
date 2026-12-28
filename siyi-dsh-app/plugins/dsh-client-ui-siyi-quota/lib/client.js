// 思忆集 · 统一额度池面板（只读 MVP · 20261218）
//
// 数据源：GET /siyi-quota-pool/pool（宿主插件 siyi-quota-pool.js）。
// 若接口不可用（插件未加载/引擎未重启），回退 GET /siyi-vault/models 只显示目录。
// 本阶段只读：不签到、不改策略、不注册 provider、不发起模型调用。
window.__ModuleLoader__.load({
  id: 'dsh-client-ui-siyi-quota',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    async function getJson(url) {
      const r = await fetch(url)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }

    // SIYI-CREDITS-20261219：channel-pack RPC（页面内同源 fetch，自动带 browser-auth cookie）
    // 内核的 /api 与 get-it-for-free 都走同一套 admission 校验，node 端 401，页面内可以
    async function cpRpc(method, payload, timeoutMs = 30000) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const r = await fetch('/api/channel-pack', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'siyi-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
            method: 'channel-pack',
            payload: { method, payload },
          }),
          signal: ctrl.signal,
        })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        const j = await r.json()
        // server-response envelope: { type:'server-response', rpcId, result:{ok, value} }
        const inner = (j && j.result) ? j.result : j
        if (inner && inner.ok === false) throw new Error((inner.error && (inner.error.message || inner.error.code)) || 'rpc failed')
        return inner && ('value' in inner) ? inner.value : inner
      } finally { clearTimeout(timer) }
    }

    // SIYI-CHCAP-20261221：可用签到接口判断（与 credits 面板白名单一致）
    const CLAIMABLE_PROVIDER_SET = new Set(['qoder', 'qodercn', 'codearts', 'lobsterai', 'trae', 'loomy', 'cline', 'buddy', 'workbuddy', 'raccoon', 'minimax', 'zcode'])
    function listIsClaimable(p) { return CLAIMABLE_PROVIDER_SET.has(p) }
    const C = {
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      border: 'var(--dsw-alias-border-l3)',
      bg: 'var(--dsw-alias-bg-layer-2)',
      ok: '#2da44e',
      warn: '#d29922',
      bad: '#cf222e',
    }

    function Card({ children, style }) {
      return h('div', { style: { padding: 10, borderRadius: 10, border: '.5px solid ' + C.border, background: C.bg, marginBottom: 8, ...style } }, children)
    }

    function Stat({ label, value, color }) {
      return h('div', { style: { flex: 1, minWidth: 90, padding: '8px 10px', borderRadius: 10, border: '.5px solid ' + C.border, background: C.bg } },
        h('div', { style: { fontSize: 11, color: C.tertiary, marginBottom: 4 } }, label),
        h('div', { style: { fontSize: 20, fontWeight: 600, color: color || C.primary, fontVariantNumeric: 'tabular-nums' } }, value),
      )
    }

    function QuotaPanel() {
      const [snap, setSnap] = useState(null)
      const [fallback, setFallback] = useState(null)
      const [err, setErr] = useState(null)
      const [loading, setLoading] = useState(true)
      const [tab, setTab] = useState('overview')
      const [expanded, setExpanded] = useState({})
      // SIYI-CREDITS-20261219：积分余额 / 签到状态（channel-pack credits.balances / credits.status）
      const [credits, setCredits] = useState({ loading: false, loaded: false, data: {}, err: null })
      const loadCredits = useCallback(async () => {
        setCredits(c => ({ ...c, loading: true, loaded: true, err: null }))
        try {
          // 只查 channel-pack 有账号的 provider（snap.accountLimits 来自 channel-pack state）
          const provs = [...new Set(((snap && snap.accountLimits) || []).map(a => a.provider).filter(Boolean))]
          const list = provs.length ? provs.map(p => ({ provider: p })) : ((snap && snap.channels) || [])
          const out = {}
          for (const ch of list) {
            const p = ch.provider
            if (!p) continue
            try {
              const bal = await cpRpc('credits.balances', { provider: p })
              const st = await cpRpc('credits.status', { provider: p })
              out[p] = { balances: Array.isArray(bal) ? bal : (bal && bal.accounts) || [], status: Array.isArray(st) ? st : (st && st.accounts) || [] }
            } catch (e) {
              out[p] = { error: (e && e.message) || 'unknown' }
            }
          }
          setCredits({ loading: false, loaded: true, data: out, err: null })
        } catch (e) {
          setCredits({ loading: false, loaded: true, data: {}, err: (e && e.message) || 'unknown' })
        }
      }, [snap])
      // SIYI-AUTOCHECKIN-20261219：自动签到状态与开关（channel-pack 自带，每天 10:05 UTC+8）
      const [autoCi, setAutoCi] = useState(null)   // { enabled, lastDate, ranToday, lastResult, lastAt, channels }
      const [autoBusy, setAutoBusy] = useState(false)
      const loadAutoCi = useCallback(async () => {
        try {
          const r = await cpRpc('usage.autoCheckin', {})
          setAutoCi((r && r.autoCheckin) || r || null)
        } catch (e) { setAutoCi({ error: (e && e.message) || 'unknown' }) }
      }, [])
      const setAutoCiEnabled = useCallback(async (en) => {
        setAutoBusy(true)
        try {
          const r = await cpRpc('usage.autoCheckin', { enabled: !!en })
          setAutoCi((r && r.autoCheckin) || r || null)
        } catch (e) { setAutoCi({ error: (e && e.message) || 'unknown' })
        } finally { setAutoBusy(false) }
      }, [])
      // SIYI-CLAIM-20261219：一键签到（credits.claimAll，每个 provider 一次；需用户确认）
      // SIYI-CLAIM-20261219：可签到 provider（来自 channel-pack credits.claimAll 分支）
      const CLAIMABLE = new Set(['qoder', 'qodercn', 'codearts', 'lobsterai', 'trae', 'loomy', 'cline', 'buddy', 'workbuddy', 'raccoon', 'minimax', 'zcode'])
      const [claiming, setClaiming] = useState(null)   // provider 或 'all'
      const [claimResult, setClaimResult] = useState(null)   // { provider: {summary, results} | {error} }
      // SIYI-SIM-20261221：选模模拟（不发模型请求）+ 运行记录（history.jsonl）
      const [sim, setSim] = useState({ loading: false, data: null, err: null, mode: 'zeroOnly', privateTask: false, needsTools: false, needsJson: false, contextTokens: '' })
      const runSim = useCallback(async (opts) => {
        // 只取选项字段（调用方常传整个 sim state，不能把 loading/data/err 再 spread 回去）
        const o = { mode: opts.mode || 'zeroOnly', privateTask: !!opts.privateTask, needsTools: !!opts.needsTools, needsJson: !!opts.needsJson, contextTokens: opts.contextTokens || '' }
        const q = new URLSearchParams({ mode: o.mode })
        if (o.privateTask) q.set('private', '1')
        if (o.needsTools) q.set('tools', '1')
        if (o.needsJson) q.set('json', '1')
        if (o.contextTokens) q.set('context', String(o.contextTokens))
        setSim(s => ({ ...s, ...o, loading: true, err: null }))
        try {
          const r = await getJson('/siyi-quota-pool/simulate?' + q.toString())
          setSim(s => ({ ...s, ...o, loading: false, data: r }))
        } catch (e) { setSim(s => ({ ...s, ...o, loading: false, err: (e && e.message) || 'unknown' })) }
      }, [])
      // SIYI-POLICY-20261221：用户策略（读/写 userPolicy 字段）
      const [polState, setPolState] = useState({ loading: false, data: null, err: null, mode: 'zeroOnly', maxCostCny: 0, saving: false })
      const loadPolicy = useCallback(async () => {
        setPolState(s => ({ ...s, loading: true, err: null }))
        try {
          const r = await getJson('/siyi-quota-pool/policy')
          const up = (r && r.userPolicy) || null
          setPolState(s => ({ ...s, loading: false, data: up, mode: (up && up.mode) || 'zeroOnly', maxCostCny: (up && up.maxCostCny) || 0 }))
        } catch (e) { setPolState(s => ({ ...s, loading: false, err: (e && e.message) || 'unknown' })) }
      }, [])
      const savePolicy = useCallback(async (mode, maxCostCny) => {
        setPolState(s => ({ ...s, saving: true, err: null }))
        try {
          const r = await fetch('/siyi-quota-pool/policy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode, maxCostCny }) })
          const j = await r.json()
          if (!j.ok) throw new Error(j.error || 'save failed')
          setPolState(s => ({ ...s, saving: false, data: j.userPolicy, mode: (j.userPolicy && j.userPolicy.mode) || mode }))
        } catch (e) { setPolState(s => ({ ...s, saving: false, err: (e && e.message) || 'unknown' })) }
      }, [])
      const [hist, setHist] = useState({ loading: false, items: [], err: null })
      const loadHist = useCallback(async () => {
        setHist(h => ({ ...h, loading: true, err: null }))
        try { const r = await getJson('/siyi-quota-pool/history?limit=50'); setHist({ loading: false, items: (r && r.items) || [], err: null }) }
        catch (e) { setHist({ loading: false, items: [], err: (e && e.message) || 'unknown' }) }
      }, [])
      const doClaim = useCallback(async (prov) => {
        const label = prov === 'all' ? '全部渠道' : prov
        if (!window.confirm('确认对「' + label + '」执行签到（会向渠道领取每日积分）？')) return
        setClaiming(prov)
        try {
          const allProvs = [...new Set(((snap && snap.accountLimits) || []).map(a => a.provider).filter(Boolean))].filter(p => CLAIMABLE.has(p))
          const provs = prov === 'all' ? allProvs : [prov]
          const out = {}
          for (const p of provs) {
            try {
              const r = await cpRpc('credits.claimAll', { provider: p }, 60000)
              out[p] = r
            } catch (e) { out[p] = { error: (e && e.message) || 'unknown' } }
          }
          setClaimResult(out)
          // 签到后刷新余额/状态
          try { await loadCredits() } catch (e) {}
        } finally { setClaiming(null) }
      }, [snap, loadCredits])

      const load = useCallback(async () => {
        setLoading(true); setErr(null)
        try {
          const s = await getJson('/siyi-quota-pool/pool')
          setSnap(s); setFallback(null)
        } catch (e) {
          // 宿主插件未加载 → 回退只显示模型目录
          try {
            const m = await getJson('/siyi-vault/models')
            setFallback(m); setSnap(null)
            setErr('额度池接口不可用（宿主插件 siyi-quota-pool 未加载，需重启引擎）。当前仅显示模型目录。')
          } catch (e2) { setErr('加载失败：' + (e2 && e2.message)) }
        }
        finally { setLoading(false) }
      }, [])

      useEffect(() => { load() }, [load])
      // SIYI-CREDITS-20261219：进入积分 tab 时按需加载（loaded 标记防重复/防失败重试死循环）
      useEffect(() => {
        if (tab === 'credits') {
          if (!credits.loaded && !credits.loading) loadCredits()
          if (!autoCi) loadAutoCi()
        }
      }, [tab, credits.loaded, credits.loading, loadCredits, autoCi, loadAutoCi])
      useEffect(() => {
        if (tab === 'simulate' && !sim.data && !sim.loading && !sim.err) runSim({})
        if (tab === 'history' && !hist.loading && !hist.items.length && !hist.err) loadHist()
        if (tab === 'policy' && !polState.loading && !polState.data && !polState.err) loadPolicy()
      }, [tab, sim.data, sim.loading, sim.err, hist.loading, hist.items.length, hist.err, runSim, loadHist, polState.loading, polState.data, polState.err, loadPolicy])

      if (loading) return h('div', { style: { padding: 24, color: C.tertiary, fontSize: 13 } }, '加载额度池…')

      const tabs = [
        ['overview', '总览'], ['credits', '积分'], ['simulate', '模拟'], ['policy', '策略'], ['accounts', '账户'], ['history', '记录'], ['channels', '渠道'], ['models', '模型'], ['usage', '用量'], ['diag', '诊断'],
      ]

      // 回退视图
      if (!snap && fallback) {
        return h('div', { style: { padding: '4px 2px', maxHeight: '70vh', overflowY: 'auto' } },
          h('div', { style: { padding: 10, borderRadius: 10, border: '.5px solid ' + C.warn, background: 'rgba(210,153,34,.1)', fontSize: 12, color: C.secondary, marginBottom: 10, lineHeight: 1.6 } }, err),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
            h(Stat, { label: '模型组', value: (fallback.groups || []).length }),
            h(Stat, { label: '模型总数', value: (fallback.groups || []).reduce((s, g) => s + (g.models || []).length, 0) }),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '默认模型'),
            h('div', { style: { fontSize: 14, fontWeight: 500 } }, fallback.default ? fallback.default.provider + ' / ' + fallback.default.model : '未设置'),
          ),
          (fallback.groups || []).map(g => h(Card, { key: g.id },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 } },
              h('span', { style: { fontSize: 14, fontWeight: 600, flex: 1 } }, g.name || g.id),
              h('span', { style: { fontSize: 11, color: C.tertiary } }, (g.models || []).length + ' 模型'),
            ),
            h('div', { style: { fontSize: 11, color: C.tertiary, lineHeight: 1.7, wordBreak: 'break-all' } }, (g.models || []).map(m => m.id).slice(0, 20).join(' · ') + ((g.models || []).length > 20 ? ' …' : '')),
          )),
          h('button', { onClick: load, style: { marginTop: 8, fontSize: 13, padding: '6px 14px', borderRadius: 8, cursor: 'pointer', border: '.5px solid ' + C.border, background: C.bg, color: C.primary } }, '重试'),
        )
      }
      if (!snap) return h('div', { style: { padding: 24, color: C.bad, fontSize: 13 } }, err || '无数据')

      const free = snap.free || {}
      const channels = snap.channels || []
      const routes = snap.routes || []
      const cat = snap.catalog || {}
      const sources = snap.sources || {}
      const giff = sources.getItForFree || {}
      const health = snap.health || {}
      const policy = snap.policy || {}
      const healthyCount = Object.values(health).filter(p => p && p.health === 'healthy').length
      const totalModels = cat.models || routes.length

      const tabBtn = (k, label) => h('button', {
        key: k, onClick: () => setTab(k),
        style: {
          flex: 1, minHeight: 34, borderRadius: 8, fontSize: 12, cursor: 'pointer',
          border: '.5px solid ' + (tab === k ? 'var(--dsw-alias-state-business-primary, #4F8DF7)' : C.border),
          background: tab === k ? 'var(--dsw-alias-state-business-primary, #4F8DF7)' : C.bg,
          color: tab === k ? '#fff' : C.primary, fontWeight: tab === k ? 600 : 400,
        },
      }, label)

      let body = null
      // SIYI-SIM-20261221：选模模拟 tab（只调 /simulate，不发模型请求）
      if (tab === 'simulate') {
        const r = sim.data && sim.data.result
        const sel = r && r.selected
        const opts = [
          ['mode', '策略', sim.mode || 'zeroOnly', (v) => runSim({ ...sim, mode: v })],
        ]
        body = h('div', null,
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '选模模拟（不发模型请求，只跑 choose 纯函数）'),
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
              h('button', { style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 }, onClick: () => runSim({ ...sim, privateTask: !sim.privateTask }) }, '私密任务: ' + (sim.privateTask ? '是' : '否')),
              h('button', { style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 }, onClick: () => runSim({ ...sim, needsTools: !sim.needsTools }) }, '需要工具: ' + (sim.needsTools ? '是' : '否')),
              h('button', { style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 }, onClick: () => runSim({ ...sim, needsJson: !sim.needsJson }) }, '需要JSON: ' + (sim.needsJson ? '是' : '否')),
              h('input', { value: sim.contextTokens, placeholder: '上下文 tokens（可选）', onChange: (e) => setSim(s => ({ ...s, contextTokens: e.target.value })), style: { width: 150, height: 28, padding: '0 8px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 } }),
              h('button', { style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: 'var(--dsw-alias-state-business-primary, #4F8DF7)', color: '#fff', fontSize: 12 }, disabled: sim.loading, onClick: () => runSim(sim) }, sim.loading ? '模拟中…' : '重新模拟'),
            ),
            sim.err ? h('div', { style: { fontSize: 12, color: C.warn } }, '模拟失败：' + sim.err) : null,
            r ? h('div', { style: { fontSize: 13, lineHeight: 1.8 } },
              h('div', { style: { fontWeight: 600, color: r.status === 'selected' ? C.ok : (r.status === 'blocked' ? C.bad : C.primary) } }, '状态：' + r.status),
              sel ? h('div', null, '选中：' + sel.provider + '/' + sel.modelId + '（costClass=' + sel.costClass + '）') : null,
              h('div', { style: { fontSize: 12, color: C.secondary } }, '合格 ' + ((r.eligible || []).length) + ' 条 · 排除 ' + ((r.excluded || []).length) + ' 条 · 策略版本 ' + (r.policyVersion || '—')),
              (r.excluded || []).length ? h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 4 } },
                (r.excluded || []).slice(0, 12).map((x, i) => h('div', { key: 'ex-' + i }, x.provider + '/' + x.modelId + ' ← ' + ((x.reasons || []).join('; ')).slice(0, 100)))) : null,
            ) : null,
          ),
        )
      } else if (tab === 'policy') {
        // SIYI-POLICY-20261221：策略编辑 tab（写 userPolicy 字段；不动 candidates）
        const modes = [
          ['zeroOnly', '仅零扣费（自动化默认）'],
          ['giftOnly', '允许赠送积分（禁现金）'],
          ['cappedPaid', '明确付费并设上限'],
          ['passthrough', '不过滤（人工聊天语义）'],
        ]
        body = h('div', null,
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '用户策略（写入 quota-policy.json 的 userPolicy 字段；candidates 由健康度插件维护）'),
            polState.err ? h('div', { style: { fontSize: 12, color: C.warn, marginBottom: 6 } }, '加载/保存失败：' + polState.err) : null,
            modes.map(([k, label]) => h('div', { key: k, style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
              h('button', {
                style: { flex: 1, textAlign: 'left', padding: '6px 10px', borderRadius: 8, fontSize: 12, cursor: 'pointer', border: '.5px solid ' + (polState.mode === k ? 'var(--dsw-alias-state-business-primary, #4F8DF7)' : C.border), background: polState.mode === k ? 'rgba(79,141,247,.12)' : C.bg, color: C.primary },
                onClick: () => setPolState(s => ({ ...s, mode: k })),
              }, (polState.mode === k ? '● ' : '○ ') + label),
              k === 'cappedPaid' ? h('input', { type: 'number', min: 0, step: 0.1, value: polState.maxCostCny, onChange: (e) => setPolState(s => ({ ...s, maxCostCny: Number(e.target.value) || 0 })), placeholder: '上限(元)', style: { width: 90, height: 28, padding: '0 8px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 } }) : null,
            )),
            h('button', { style: { marginTop: 4, padding: '6px 12px', borderRadius: 8, border: 'none', background: 'var(--dsw-alias-state-business-primary, #4F8DF7)', color: '#fff', fontSize: 12, cursor: 'pointer' }, disabled: polState.saving, onClick: () => savePolicy(polState.mode, polState.maxCostCny) }, polState.saving ? '保存中…' : '保存策略'),
            polState.data ? h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 6 } }, '已保存：' + polState.data.mode + (polState.data.mode === 'cappedPaid' ? ' · 上限 ' + polState.data.maxCostCny + ' 元' : '') + ' · ' + (polState.data.updatedAt || '')) : h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 6 } }, '当前未保存 userPolicy（使用默认 zeroOnly）'),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 11, color: C.tertiary, lineHeight: 1.7 } },
              '说明：zeroOnly=仅 zero；giftOnly=zero+gift（禁现金）；cappedPaid=zero+gift+paid（task.estimatedCostCny 超上限则排除）；passthrough=不过滤（仅人工）。自动任务默认 zeroOnly，不因策略放宽而绕过。'),
          ),
        )
      } else if (tab === 'accounts') {
        // SIYI-ACCOUNTS-20261221：账户视图（账号级限额/登录状态/到期时间）
        const limits = snap.accountLimits || []
        body = h('div', null,
          h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 8 } }, '账号级限额（来自 channel-pack state.json）：共 ' + limits.length + ' 个账号'),
          limits.length ? limits.map((a) => h(Card, { key: a.accountId },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, a.provider + ' · ' + (a.nickname || a.accountId)),
              h('span', { style: { fontSize: 11, color: a.loginExpired ? C.bad : (a.enabled ? C.ok : C.tertiary) } }, a.loginExpired ? '登录过期' : (a.enabled ? '启用' : '停用')),
            ),
            h('div', { style: { fontSize: 11, color: C.secondary, lineHeight: 1.8, marginTop: 4 } },
              '限额中 ' + (a.activeLimitCount || 0) + ' 个' + (a.nextUnlockAt ? ' · 最近解锁 ' + new Date(a.nextUnlockAt).toLocaleString() : '') +
              (a.expiresAt ? ' · 凭据到期 ' + new Date(a.expiresAt).toLocaleString() : ''),
              (a.limits || []).length ? h('div', { style: { marginTop: 2 } }, (a.limits || []).map((l, i) => h('div', { key: 'lim-' + i, style: { fontSize: 11, color: l.expired ? C.tertiary : C.warn } },
                l.model + '：' + (l.until ? new Date(l.until).toLocaleString() : '?') + (l.expired ? '（已过期）' : '（生效中）')))) : null,
            ),
          )) : h('div', { style: { fontSize: 12, color: C.tertiary } }, '无账号数据'),
        )
      } else if (tab === 'history') {
        // SIYI-HISTORY-20261221：运行记录（auto-model/history.jsonl 最近 50 条）
        body = h('div', null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
            h('span', { style: { fontSize: 12, color: C.secondary, flex: 1 } }, '自动化选模运行记录（只记路由与结果，不含提示词/笔记原文）'),
            h('button', { style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 }, disabled: hist.loading, onClick: loadHist }, hist.loading ? '加载…' : '刷新'),
          ),
          hist.err ? h('div', { style: { fontSize: 12, color: C.warn, marginBottom: 6 } }, '读取失败：' + hist.err) : null,
          hist.items.length ? hist.items.map((h0, i) => h(Card, { key: 'hist-' + i, style: { padding: '6px 10px' } },
            h('div', { style: { fontSize: 12, color: C.primary, lineHeight: 1.6 } },
              (h0.kind || '?') + ' · ' + (h0.at || '') +
              (h0.kind === 'decision' ? ' · ' + (h0.from || '?') + ' → ' + (h0.to || '?') + '（' + (h0.policy || '') + '）' : '') +
              (h0.kind === 'blocked' ? ' · ' + (h0.reason || '') : '') +
              (h0.kind === 'request-error' ? ' · ' + (h0.attempted || '') + ' 失败' + (h0.code ? ' ' + h0.code : '') : '')),
          )) : h('div', { style: { fontSize: 12, color: C.tertiary } }, hist.loading ? '加载中…' : '暂无运行记录（下一次定时任务触发后会写入）'),
        )
      } else if (tab === 'credits') {
        // 首次进入自动加载（用 loaded 标记避免失败时死循环）
        const data = credits.data || {}
        body = h('div', null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
            h('span', { style: { fontSize: 12, color: C.secondary, flex: 1 } },
              '来自 channel-pack credits.balances / credits.status（页面内同源调用，只读）'),
            h('button', { className: 'siyi-btn', style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 12 }, disabled: credits.loading, onClick: loadCredits }, credits.loading ? '查询中…' : '刷新积分'),
            h('button', { className: 'siyi-btn', style: { padding: '4px 10px', borderRadius: 8, border: '.5px solid ' + C.border, background: 'var(--dsw-alias-state-business-primary, #4F8DF7)', color: '#fff', fontSize: 12 }, disabled: !!claiming || credits.loading, onClick: () => doClaim('all') }, claiming ? '签到中…' : '一键签到'),
          ),
          // SIYI-AUTOCHECKIN-20261219：自动签到状态（channel-pack 自带，每天 10:05 UTC+8；默认已启用）
          autoCi ? h('div', { style: { marginBottom: 8, padding: 8, borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h('span', { style: { fontSize: 12, fontWeight: 600, flex: 1 } }, '自动签到'),
              h('button', {
                className: 'siyi-btn',
                style: { padding: '2px 10px', borderRadius: 6, border: '.5px solid ' + C.border, background: autoCi.enabled ? 'var(--dsw-alias-state-business-primary, #4F8DF7)' : C.bg, color: autoCi.enabled ? '#fff' : C.primary, fontSize: 11 },
                disabled: autoBusy,
                onClick: () => setAutoCiEnabled(!autoCi.enabled),
              }, autoBusy ? '…' : (autoCi.enabled ? '已开启' : '已关闭')),
            ),
            autoCi.error ? h('div', { style: { fontSize: 11, color: C.warn } }, '读取失败：' + autoCi.error) :
              h('div', { style: { fontSize: 11, color: C.secondary, lineHeight: 1.6 } },
                '每天 10:05（UTC+8）自动签到；今天' + (autoCi.ranToday ? '已执行' : '未执行') + (autoCi.running ? ' · 正在运行' : '') +
                (autoCi.lastResult ? ' · 上次：' + autoCi.lastResult : '') +
                (autoCi.lastAt ? ' · ' + new Date(autoCi.lastAt).toLocaleString() : '')),
            Array.isArray(autoCi.channels) && autoCi.channels.length ? h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 4 } },
              autoCi.channels.map(c => c.provider + '：' + c.text).join(' | ')) : null,
          ) : null,
          credits.err ? h('div', { style: { fontSize: 12, color: C.warn, marginBottom: 8 } }, '查询失败：' + credits.err) : null,
          claimResult ? h('div', { style: { marginBottom: 8, padding: 8, borderRadius: 8, border: '.5px solid ' + C.border, background: C.bg } },
            h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, '签到结果'),
            Object.entries(claimResult).map(([p, r]) => {
              const txt = r && r.error ? ('失败 - ' + r.error)
                : (r && r.summary ? ('已领 ' + r.summary.claimed + ' · 已领过 ' + r.summary.alreadyClaimed + ' · 失败 ' + r.summary.failed + ' · 共 ' + r.summary.totalCredit) : JSON.stringify(r).slice(0, 120))
              return h('div', { key: 'claim-' + p, style: { fontSize: 12, color: C.secondary, marginBottom: 2 } }, p + '：' + txt)
            }),
          ) : null,
          Object.keys(data).length === 0 ? h('div', { style: { fontSize: 12, color: C.tertiary } }, credits.loading ? '查询中…' : '暂无数据') :
            Object.entries(data).map(([p, v]) => {
              const bals = v.balances || []
              const sts = v.status || []
              return h(Card, { key: p },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 } },
                  h('span', { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, p),
                  CLAIMABLE.has(p) ? h('button', { style: { padding: '2px 8px', borderRadius: 6, border: '.5px solid ' + C.border, background: C.bg, color: C.primary, fontSize: 11 }, disabled: !!claiming, onClick: () => doClaim(p) }, claiming === p ? '签到中…' : '签到') : null,
                ),
                v.error ? h('div', { style: { fontSize: 12, color: C.warn, marginBottom: 6 } }, v.error) : null,
                (bals.length || sts.length) ? h('div', { style: { fontSize: 12, color: C.secondary } },
                  bals.map(b => h('div', { key: 'b-' + b.accountId, style: { marginBottom: 4 } },
                    (b.nickname || b.accountId) + '：余额 ' + (b.balance == null ? '未知' : JSON.stringify(b.balance)) + (b.error ? '（' + b.error + '）' : ''),
                  )),
                  sts.map(s => h('div', { key: 's-' + s.accountId, style: { marginBottom: 4 } },
                    (s.nickname || s.accountId) + '：' + (s.status == null ? '状态未知' : JSON.stringify(s.status).slice(0, 160)),
                  )),
                ) : h('div', { style: { fontSize: 12, color: C.tertiary } }, '无数据'),
              )
            }),
        )
      } else if (tab === 'overview') {
        // SIYI-CANRUN-20261221：首页先回答「下个任务能跑吗」
        const canRun = (() => {
          const zero = free.zeroList || []
          const limits = (snap.accountLimits || []).filter(a => a.provider && zero.some(k => k.startsWith(a.provider + '/')))
          const usable = limits.filter(a => a.enabled && a.loginExpired !== true)
          const blocked = limits.length - usable.length
          return { zeroCount: zero.length, usable: usable.length, blocked, verdict: zero.length === 0 ? 'blocked' : (usable.length > 0 ? 'ok' : 'blocked') }
        })()
        body = h('div', null,
          h(Card, { style: { borderColor: canRun.verdict === 'ok' ? C.ok : C.bad } },
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 4 } }, '下个自动化任务能跑吗'),
            h('div', { style: { fontSize: 15, fontWeight: 600, color: canRun.verdict === 'ok' ? C.ok : C.bad } },
              canRun.verdict === 'ok' ? '可以：仅零扣费，候选 ' + canRun.zeroCount + ' 路' : '不可：没有已确认零扣费的可用模型，自动任务会阻塞'),
            h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 4, lineHeight: 1.6 } },
              '零扣费模型 ' + canRun.zeroCount + ' 条 · 相关账号可用 ' + canRun.usable + ' 个' + (canRun.blocked ? ' · 登录过期/停用 ' + canRun.blocked + ' 个' : '')),
          ),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
            h(Stat, { label: '模型总数', value: totalModels }),
            h(Stat, { label: '已确认零扣费', value: free.zeroCount || 0, color: C.ok }),
            h(Stat, { label: '健康渠道', value: healthyCount, color: healthyCount ? C.ok : C.warn }),
            h(Stat, { label: '未确认成本', value: free.unknownCount || 0, color: C.tertiary }),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 4 } }, '账号额度状态'),
            (() => {
              const limits = (snap.accountLimits || []);
              const limited = limits.filter(a => a.activeLimitCount > 0).length;
              const expiredLogin = limits.filter(a => a.loginExpired === true).length;
              return h('div', { style: { fontSize: 12, lineHeight: 1.7 } },
                h('span', { style: { color: limited ? C.warn : C.ok } }, '限额中账号 ' + limited),
                ' · ',
                h('span', { style: { color: expiredLogin ? C.bad : C.ok } }, '登录过期 ' + expiredLogin),
                ' · 共 ' + limits.length + ' 个渠道账号'
              );
            })(),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 4 } }, '默认模型（人工聊天）'),
            h('div', { style: { fontSize: 14, fontWeight: 500 } }, cat.default ? cat.default.provider + ' / ' + cat.default.model : '未设置'),
            h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 4 } }, '自动化默认仅允许零扣费模型；人工聊天不受此限制。'),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '已确认零扣费模型（进入自动化池）'),
            (free.zeroList || []).length
              ? (free.zeroList || []).map(k => h('div', { key: k, style: { fontSize: 13, padding: '4px 0', borderBottom: '.5px solid ' + C.border, color: C.primary } }, '✓ ' + k))
              : h('div', { style: { fontSize: 12, color: C.tertiary } }, '暂无已确认零扣费的模型'),
            h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 6, lineHeight: 1.5 } }, free.unknownHint || ''),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 4 } }, 'Get It For Free 渠道状态'),
            h('div', { style: { fontSize: 12, color: giff.found ? C.primary : C.tertiary } }, giff.found ? ('已发现数据；freeChannelsEnabled=' + String(giff.freeChannelsEnabled)) : '未发现数据目录'),
            giff.found ? h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 4, lineHeight: 1.6 } },
              '可用性探测：' + (giff.availabilityAt ? new Date(giff.availabilityAt).toLocaleString() : '未知') + ' · 目录同步：' + (giff.catalogAt ? new Date(giff.catalogAt).toLocaleString() : '未知')) : null,
          ),
        )
      } else if (tab === 'channels') {
        body = h('div', null,
          channels.map(c => h(Card, { key: c.provider },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 14, fontWeight: 600, flex: 1 } }, c.provider),
              h('span', { style: { fontSize: 11, color: c.health && c.health.health === 'healthy' ? C.ok : C.tertiary } }, c.health ? (c.health.health + (c.health.successRate != null ? ' ' + Math.round(c.health.successRate * 100) + '%' : '')) : '无健康数据'),
            ),
            h('div', { style: { fontSize: 12, color: C.secondary, marginTop: 4, lineHeight: 1.7 } },
              '模型 ' + c.models + ' · 零扣费 ' + c.zero + ' · 未确认 ' + c.unknown,
              ' · 账号 ' + (c.accounts ? c.accounts.enabled + '/' + c.accounts.total : '0/0'),
              h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 2, lineHeight: 1.6 } },
                '余额 未知（无余额接口） · 单位 未知 · 重置 未知 · 签到 ' + (listIsClaimable(c.provider) ? '支持（积分面板）' : '未知/不支持')),
              
            c.usage ? h('div', { style: { fontSize: 11, color: C.tertiary, marginTop: 2, lineHeight: 1.6 } },
              '近7日：' + c.usage.requests + ' 请求 · 错误 ' + c.usage.errors + ' · 输入 ' + (c.usage.inputTokens||0) + ' tok'
            ) : null,
            c.activeLimitCount ? h('div', { style: { fontSize: 11, color: C.warn, marginTop: 2, lineHeight: 1.6 } },
              '限额中：' + c.activeLimitCount + ' 个模型' + (c.nextUnlockAt ? ' · 最近解禁 ' + new Date(c.nextUnlockAt).toLocaleString() : '')
            ) : null,
            c.loginExpiredCount ? h('div', { style: { fontSize: 11, color: C.bad, marginTop: 2, lineHeight: 1.6 } },
              '登录已过期：' + c.loginExpiredCount + ' 个账号（需重新登录该渠道）'
            ) : null,
            ),
          )),
          h('div', { style: { fontSize: 11, color: C.tertiary, lineHeight: 1.6, padding: '4px 2px' } }, '注：当前余额/积分未接入（只读 MVP）；健康度按 provider 聚合，暂未细化到单模型。'),
        )
      } else if (tab === 'models') {
        const zeroSet = new Set(free.zeroList || [])
        body = h('div', null,
          h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 8 } }, '共 ' + totalModels + ' 条路由；✓ 为已确认零扣费（' + zeroSet.size + '），其余默认不进入自动化免费池。'),
          routes.map(r => h('div', { key: r.key, style: { padding: '6px 8px', borderBottom: '.5px solid ' + C.border, display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { fontSize: 12, color: zeroSet.has(r.key) ? C.ok : C.tertiary, width: 16 } }, zeroSet.has(r.key) ? '✓' : '·'),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 12, color: C.primary, wordBreak: 'break-all' } }, r.key),
              h('div', { style: { fontSize: 10, color: C.tertiary } }, r.name + (r.costClass === 'zero' ? '' : ' · ' + (r.costReason || 'unknown'))),
            ),
            h('span', { style: { fontSize: 10, color: r.costClass === 'zero' ? C.ok : C.tertiary, flex: 'none' } }, r.costClass === 'zero' ? 'FREE' : '?'),
          )),
        )
      } else if (tab === 'usage') {
        const entries = Object.entries(health)
        body = h('div', null,
          h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 8 } }, '来自 quota-stats.json（按 provider 聚合，窗口 20 次/30 分钟）。'),
          entries.length ? entries.map(([p, v]) => h(Card, { key: p },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, p),
              h('span', { style: { fontSize: 11, color: v.health === 'healthy' ? C.ok : v.health === 'unhealthy' ? C.bad : C.tertiary } }, v.health || 'unknown'),
            ),
            h('div', { style: { fontSize: 11, color: C.secondary, marginTop: 4, lineHeight: 1.6 } },
              '样本 ' + (v.samples || 0) + ' · 成功率 ' + (v.successRate != null ? Math.round(v.successRate * 100) + '%' : '—') + ' · 连续失败 ' + (v.consecutiveFailures || 0) +
              ' · 模型 ' + ((v.models || []).slice(0, 4).join(', ') || '—'),
            ),
          )) : h('div', { style: { fontSize: 12, color: C.tertiary } }, '暂无健康统计'),
        )
      } else if (tab === 'diag') {
        body = h('div', null,
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '数据来源'),
            h('div', { style: { fontSize: 12, color: C.primary, lineHeight: 1.8 } },
              '模型目录：' + (sources.catalog || '—') + '\n健康统计：' + (sources.health || '—') + '\n策略：' + (sources.policy || '—'),
            ),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '策略'),
            h('div', { style: { fontSize: 12, color: C.primary, lineHeight: 1.8 } },
              '版本 ' + (policy.version ?? '—') + ' · 候选 ' + ((policy.candidates || []).length) + ' 条 · 预算任务 ' + ((policy.taskBudgets || []).length) + ' 项',
            ),
          ),
          h(Card, null,
            h('div', { style: { fontSize: 12, color: C.secondary, marginBottom: 6 } }, '未确认成本样例（前 30）'),
            h('div', { style: { fontSize: 11, color: C.tertiary, lineHeight: 1.7, wordBreak: 'break-all' } },
              ((free.unknownSample || []).map(x => x.key + '：' + x.reason).join('\n') || '—'),
            ),
          ),
          h('div', { style: { fontSize: 11, color: C.tertiary, lineHeight: 1.6, padding: '4px 2px' } }, '只读 MVP：不签到、不改策略、不注册 provider、不发起模型调用。'),
        )
      }

      return h('div', { style: { padding: '4px 2px', maxHeight: '70vh', overflowY: 'auto' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
          h('div', { style: { flex: 1, fontSize: 13, fontWeight: 600, color: C.primary } }, '模型与额度'),
          h('span', { style: { fontSize: 10, color: C.tertiary } }, snap.generatedAt ? new Date(snap.generatedAt).toLocaleTimeString() : ''),
          h('button', { onClick: load, style: { fontSize: 12, padding: '4px 10px', borderRadius: 8, cursor: 'pointer', border: '.5px solid ' + C.border, background: C.bg, color: C.primary } }, '刷新'),
        ),
        err ? h('div', { style: { fontSize: 11, color: C.warn, marginBottom: 8 } }, err) : null,
        h('div', { style: { display: 'flex', gap: 6, marginBottom: 10 } }, tabs.map(([k, l]) => tabBtn(k, l))),
        body,
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'siyi-quota',
        order: 88,
        label: () => '模型与额度',
        inject: () => ({}),
      }, props => h(QuotaPanel, { ...props }))), 'siyi-quota.section')
    }

    const inject = ['slots']
    exports.name = 'dsh-client-ui-siyi-quota'
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
