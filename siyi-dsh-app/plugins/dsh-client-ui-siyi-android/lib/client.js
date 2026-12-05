// 思忆集 · 安卓能力设置页（SIYI-ANDROID-SETTINGS-20261205）
//
// 为什么需要它：
//   1. 悬浮窗此前只有「已授权就自启」，App 内没有任何开关或状态显示 —— 用户无法控制。
//   2. 升级 APK 后 purge 补丁与模型偏好会被 CI 版本覆盖，之前只能靠人偶然发现。
//      这里把「定制是否被覆盖」做成可见状态 + 一键修复入口。
//
// 数据全部走同源 HTTP（/siyi-vault/android-status、android-overlay），
// 由 /sdcard/思忆集/plugins/siyi-vault.js 提供；悬浮窗开关再经 siyiDeviceBridge
// 落到 APK 的 device_overlay_* capability。业务逻辑在 JS，改它不用重出 APK。
window.__ModuleLoader__.load({
  id: 'dsh-client-ui-siyi-android',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const API = '/siyi-vault'

    async function getJson(path) {
      const r = await fetch(API + '/' + path)
      return r.json()
    }

    // ── 小组件 ────────────────────────────────────────────────
    function Row({ label, value, ok, action, onAction, hint }) {
      const color = ok === true ? '#2da44e' : ok === false ? '#cf222e' : 'var(--dsw-alias-label-tertiary)'
      return h('div', { style: { padding: '10px 0', borderBottom: '.5px solid var(--dsw-alias-border-l3)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { style: { flex: 1, fontSize: 14 } }, label),
          h('span', { style: { fontSize: 13, color, fontWeight: 500 } }, value),
          action ? h('button', {
            onClick: onAction,
            style: {
              fontSize: 12, padding: '4px 10px', borderRadius: 8, cursor: 'pointer',
              border: '.5px solid var(--dsw-alias-border-l3)',
              background: 'var(--dsw-alias-bg-layer-2)',
              color: 'var(--dsw-alias-label-primary)',
            },
          }, action) : null,
        ),
        hint ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', marginTop: 4, lineHeight: 1.5 } }, hint) : null,
      )
    }

    function Section({ title, children }) {
      return h('div', { style: { marginBottom: 18 } },
        h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6, color: 'var(--dsw-alias-label-secondary)' } }, title),
        children,
      )
    }

    // ── 主面板 ────────────────────────────────────────────────
    function AndroidSection() {
      const [st, setSt] = useState(null)
      const [err, setErr] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null)

      const load = useCallback(async () => {
        try { setSt(await getJson('android-status')); setErr(null) }
        catch (e) { setErr(String(e && e.message || e)) }
      }, [])

      useEffect(() => { load() }, [load])

      const overlay = async (on) => {
        setBusy(true); setMsg(null)
        try {
          const r = await getJson('android-overlay?on=' + (on ? '1' : '0'))
          setMsg(r && r.ok ? (on ? '悬浮球已开启' : '悬浮球已关闭') : ('失败：' + (r && r.error || '未知')))
          await load()
        } catch (e) { setMsg('失败：' + e.message) }
        finally { setBusy(false) }
      }

      if (err) return h('div', { style: { padding: 12, fontSize: 13, color: '#cf222e' } }, '读取失败：' + err)
      if (!st) return h('div', { style: { padding: 12, fontSize: 13 } }, '加载中…')

      const p = st.permissions || {}
      const ov = p.overlay || {}
      const granted = ov.granted === true
      const running = ov.running === true
      const purgeBad = st.purge && st.purge.overwritten
      const prefsEmpty = st.modelPrefs && st.modelPrefs.empty

      const permRow = (key, label, tool) => {
        const x = p[key] || {}
        const good = x.granted === true || x.canExact === true || x.read === true || x.available === true || x.ok === true && x.granted !== false
        return h(Row, {
          key, label,
          value: x.ok === false ? '查询失败' : (good ? '已授予' : '未授予'),
          ok: x.ok === false ? null : good,
        })
      }

      return h('div', { style: { padding: '4px 2px', maxHeight: '70vh', overflowY: 'auto' } },

        // 定制状态：最重要，放最前
        h(Section, { title: '定制状态（升级后必看）' },
          h(Row, {
            label: 'purge 行为补丁',
            value: purgeBad ? '⚠ 已被覆盖' : (st.purge && st.purge.backupFiles > 0 ? st.purge.backupFiles + ' 处生效' : '未应用'),
            ok: purgeBad ? false : (st.purge && st.purge.backupFiles > 0),
            hint: purgeBad
              ? '引擎被换过，52 处行为定制已失效。请在会话里执行 purge_apply 重新应用，然后重启引擎。'
              : ('声明版本 ' + (st.purge && st.purge.claimedVersion || '未知')),
          }),
          h(Row, {
            label: '模型偏好',
            value: prefsEmpty ? '⚠ 已清空' : ((st.modelPrefs && st.modelPrefs.disabledCount || 0) + ' 项禁用'),
            ok: prefsEmpty ? false : true,
            hint: prefsEmpty ? '禁用列表与排序被覆盖，之前删掉的模型商会重新出现。需重新配置。' : null,
          }),
          h(Row, { label: '引擎版本', value: (st.engine && st.engine.version) || '未知' }),
        ),

        // 悬浮窗
        h(Section, { title: '悬浮窗' },
          h(Row, {
            label: '显示悬浮窗权限',
            value: granted ? '已授予' : '未授予',
            ok: granted,
            hint: granted ? null : '需在 设置 → 应用 → 思忆集 → 显示悬浮窗 开启；HyperOS 另有独立开关。',
          }),
          h(Row, {
            label: '悬浮球',
            value: running ? '运行中' : '已关闭',
            ok: running,
            action: busy ? '处理中…' : (running ? '关闭' : '开启'),
            onAction: busy ? null : () => overlay(!running),
            hint: '跨 App 剪贴板速记与记忆审核入口。业务逻辑在 JS 插件，改它不用重装 APK。',
          }),
          msg ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', padding: '6px 0' } }, msg) : null,
        ),

        // 权限总览
        h(Section, { title: '权限总览' },
          permRow('calendar', '日历读写'),
          permRow('exactAlarm', '精确闹钟'),
          permRow('usageStats', '使用情况访问'),
          permRow('shizuku', 'Shizuku'),
          h(Row, { label: '设备桥', value: st.bridgeAvailable ? '可用' : '不可用', ok: st.bridgeAvailable }),
        ),

        // 设备
        st.device ? h(Section, { title: '设备' },
          h(Row, { label: '型号', value: String(st.device.model || '-') }),
          h(Row, { label: '系统', value: 'Android ' + String(st.device.android || '-') }),
          h(Row, { label: '电量', value: String(st.device.battery_percent || '-') + '%' }),
        ) : null,

        h('button', {
          onClick: load,
          style: {
            marginTop: 8, fontSize: 13, padding: '6px 14px', borderRadius: 8, cursor: 'pointer',
            border: '.5px solid var(--dsw-alias-border-l3)',
            background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
          },
        }, '刷新状态'),
      )
    }

    // 注册必须放 apply：实测 dsh-get-it-for-free 就是在 apply 里注册 settings.section，
    // 放 inject 里不会被调用（这是设置页一直不显示的根因）。
    function apply(ctx) {

      // 挂到官方设置页的 section slot（与 settings-account 同一契约）
      // 注册写法对齐 dsh-get-it-for-free（实测能显示的那个）：
      // 不要 inject 字段，组件直接收 props。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'siyi-android',
        order: 90,
        label: () => '安卓能力',
      }, props => h(AndroidSection, { ...props })))
    }

    function inject(ctx) {}
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
