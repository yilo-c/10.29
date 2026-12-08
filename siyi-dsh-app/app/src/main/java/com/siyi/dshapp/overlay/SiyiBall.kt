package com.siyi.dshapp.overlay

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewConfiguration
import android.widget.ImageView
import android.widget.TextView
import com.petterp.floatingx.core.FloatingX
import com.petterp.floatingx.core.FxControl
import com.petterp.floatingx.core.FxListener
import com.petterp.floatingx.core.gesture.FxDrag
import com.petterp.floatingx.core.layout.FxAdsorb
import com.petterp.floatingx.core.layout.FxAnchor
import com.petterp.floatingx.core.layout.FxGravity
import com.petterp.floatingx.core.layout.FxHalfHide
import com.petterp.floatingx.core.storage.FxStorage
import com.petterp.floatingx.core.update
import com.petterp.floatingx.system.systemHost
import com.siyi.dshapp.MainActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * 思忆集悬浮球（SIYI-CAPSULE-20261208）
 * FloatingX 3.0（MIT）+ 官方 DSH 交互与外观（Apache-2.0, jackwener/DSH-Android）
 *
 * 双浮窗架构（对齐官方 FloatingBallService）：
 *   球窗   tag=siyi-ball   —— 可拖动、吸附、半隐、三手势
 *   胶囊窗 tag=siyi-capsule —— 独立窗，宽度按屏宽算（不受半隐压缩），不可拖动
 *   球拖动时通过 onDrag/onPositionChanged 实时同步胶囊位置。
 *
 * 手势：单击=面板 / 双击=截屏OCR发会话 / 长按=语音任务
 * 半隐：贴边藏25%；触摸全显；5秒无动作缩回
 * 胶囊：/siyi-vault/agent-status 3秒轮询，单行显示当前命令（命令优先）
 */
object SiyiBall {

    private const val TAG = "siyi-ball"
    private const val TAG_CAP = "siyi-capsule"
    private const val PREFS = "siyi_ball_pos"
    private const val IDLE_HIDE_MS = 5000L
    private const val POLL_MS = 3000L

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var capsuleView: TextView? = null
    private var ballView: ImageView? = null
    private var hidden = false
    private var lastState = ""

    private val hideRunnable = Runnable { setHalfHide(true) }
    private val pollRunnable = object : Runnable {
        override fun run() { pollStatus(); main.postDelayed(this, POLL_MS) }
    }

    private class PrefsStorage(ctx: Context) : FxStorage {
        private val sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        override fun save(key: String, anchor: FxAnchor) {
            sp.edit().putString(key + ".g", anchor.gravity.name)
                .putFloat(key + ".dx", anchor.dx).putFloat(key + ".dy", anchor.dy).apply()
        }
        override fun load(key: String): FxAnchor? {
            val g = sp.getString(key + ".g", null) ?: return null
            return runCatching {
                FxAnchor(FxGravity.valueOf(g), sp.getFloat(key + ".dx", 0f), sp.getFloat(key + ".dy", 0f))
            }.getOrNull()
        }
        override fun clear(key: String) {
            sp.edit().remove(key + ".g").remove(key + ".dx").remove(key + ".dy").apply()
        }
    }

    fun isShown(): Boolean = runCatching { FloatingX.controlOrNull(TAG)?.isShowing == true }.getOrDefault(false)

    fun show(ctx: Context) {
        if (FloatingX.isInstalled(TAG)) return
        val app = ctx.applicationContext
        val control = FloatingX.install(TAG) {
            view { c -> buildBall(c) }
            anchor(FxGravity.CENTER_END, 8f, 0f)
            margin(left = 4f, right = 4f, top = 60f, bottom = 60f)
            adsorb(FxAdsorb.horizontal(FxHalfHide(0.25f), true))
            persist(PrefsStorage(app))
            gesture { click = true; longPress = true }
            systemHost(app)
            enableLog("SiyiBall")
        }
        control.addListener(object : FxListener {
            private var lastClick = 0L
            override fun onClick(control: FxControl, view: View) {
                reveal()
                val now = android.os.SystemClock.elapsedRealtime()
                val window = ViewConfiguration.getDoubleTapTimeout().toLong()
                if (now - lastClick < window) {
                    lastClick = 0; dismissPanel(); VaultApi.sendScreenToChat(app)
                } else {
                    lastClick = now
                    view.postDelayed({ if (lastClick != 0L) { lastClick = 0; togglePanel(app, view) } }, window)
                }
            }
            override fun onLongClick(control: FxControl, view: View) {
                reveal(); lastClick = 0
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                dismissPanel(); openMain(app, voice = true)
            }
            override fun onDragStart(control: FxControl) { reveal() }
            override fun onDrag(control: FxControl, x: Float, y: Float) { syncCapsule(control) }
            override fun onDragEnd(control: FxControl, x: Float, y: Float) { syncCapsule(control); scheduleHide() }
            override fun onPositionChanged(control: FxControl, anchor: FxAnchor) { syncCapsule(control) }
        })
        control.show()
        installCapsule(app)
        hidden = true
        scheduleHide()
        main.post(pollRunnable)
    }

    fun hide() {
        main.removeCallbacks(hideRunnable)
        main.removeCallbacks(pollRunnable)
        dismissPanel()
        runCatching { FloatingX.uninstall(TAG) }
        runCatching { FloatingX.uninstall(TAG_CAP) }
        capsuleView = null; ballView = null
    }

    // ── 独立胶囊窗（宽度按屏宽，不受半隐压缩）────────────────────

    private fun installCapsule(app: Context) {
        if (FloatingX.isInstalled(TAG_CAP)) return
        FloatingX.install(TAG_CAP) {
            view { c -> buildCapsule(c) }
            anchor(FxGravity.CENTER_END, 0f, 0f)
            margin(left = 4f, right = 4f, top = 60f, bottom = 60f)
            adsorb(FxAdsorb.none())
            gesture { click = false; longPress = false; drag = FxDrag.DISABLED; touchable = false }
            systemHost(app)
        }.hide()   // 初始隐藏，有状态才显示
    }

    /** 把胶囊定位到球左侧，宽度按屏幕算（官方同款 min(240dp, 屏宽-球宽-32dp)）。 */
    private fun syncCapsule(ballControl: FxControl) {
        val cap = FloatingX.controlOrNull(TAG_CAP) ?: return
        val c = capsuleView ?: return
        val app = ballControl.host.context
        val wm = app.getSystemService(Context.WINDOW_SERVICE) as android.view.WindowManager
        val sw = if (android.os.Build.VERSION.SDK_INT >= 30)
            wm.currentWindowMetrics.bounds.width()
        else @Suppress("DEPRECATION") android.util.DisplayMetrics().also { wm.defaultDisplay.getRealMetrics(it) }.widthPixels
        val ballW = dp(app, 60)
        val maxW = minOf(dp(app, 300), sw - ballW - dp(app, 40))
        c.maxWidth = maxW
        val p = ballControl.position     // 球左上角屏幕坐标
        // 胶囊放在球左边：x = 球x - 胶囊宽 - gap；胶囊宽未知时用 maxWidth 估
        val capW = if (c.width > 0) c.width.coerceAtMost(maxW) else maxW
        if (capW > 0) {
            val gap = dp(app, 6)
            val targetX = (p.x - capW.toFloat() - gap.toFloat()).coerceAtLeast(dp(app, 4).toFloat())
            val targetY = p.y + (ballW - c.height).toFloat() / 2f
            cap.moveTo(targetX.toFloat(), targetY.toFloat(), false)
        }
    }

    // ── 内容 ────────────────────────────────────────────────────

    private fun buildBall(ctx: Context): View {
        val ball = android.view.LayoutInflater.from(ctx)
            .inflate(com.siyi.dshapp.R.layout.siyi_ball, null, false) as ImageView
        ballView = ball
        return ball
    }

    private fun buildCapsule(ctx: Context): View {
        val c = TextView(ctx).apply {
            // 关键：必须 VISIBLE + 有文本 + 固定最小宽度，否则窗口初次 measure 成 0x0 后锁死。
            // 对齐官方 addCapsule()：创建时就是有尺寸的 TextView，隐藏靠 cap.hide() 管理。
            text = "🔧 准备中"
            visibility = View.VISIBLE
            textSize = 13f
            setTextColor(0xFFFFFFFF.toInt())
            setPadding(dp(ctx, 20), dp(ctx, 10), dp(ctx, 20), dp(ctx, 10))
            minWidth = dp(ctx, 120)
            maxWidth = dp(ctx, 300)
            ellipsize = android.text.TextUtils.TruncateAt.END
            maxLines = 1
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(ctx, 18).toFloat()
                setColor(0xE60F1115.toInt())
                setStroke(dp(ctx, 1), 0xFF4176E6.toInt())
            }
        }
        capsuleView = c
        return c
    }

    // ── 动态半隐：触摸全显，5 秒无动作缩回 ─────────────────────

    private fun reveal() {
        main.removeCallbacks(hideRunnable)
        if (hidden) setHalfHide(false)
        scheduleHide()
    }

    private fun scheduleHide() {
        main.removeCallbacks(hideRunnable)
        main.postDelayed(hideRunnable, IDLE_HIDE_MS)
    }

    private fun setHalfHide(hide: Boolean) {
        if (hidden == hide) return
        hidden = hide
        runCatching {
            FloatingX.controlOrNull(TAG)?.update {
                adsorb(if (hide) FxAdsorb.horizontal(FxHalfHide(0.25f), true) else FxAdsorb.horizontal(null, true))
            }
        }
    }

    // ── 状态轮询 ────────────────────────────────────────────────

    private fun pollStatus() {
        io.execute {
            val j = runCatching {
                val c = URL("http://127.0.0.1:3180/siyi-vault/agent-status").openConnection() as HttpURLConnection
                c.connectTimeout = 4000; c.readTimeout = 4000
                val t = c.inputStream.bufferedReader().readText(); c.disconnect()
                JSONObject(t)
            }.getOrNull() ?: return@execute
            if (!j.optBoolean("ok")) return@execute
            val state = j.optString("state", "idle")
            val detail = j.optString("detail", "")
            val key = state + "|" + detail
            if (key == lastState) return@execute
            lastState = key
            main.post { renderCapsule(state, detail) }
        }
    }

    private fun renderCapsule(state: String, detail: String) {
        val c = capsuleView ?: return
        val cap = FloatingX.controlOrNull(TAG_CAP) ?: return
        val show = state == "running" || state == "needsYou"
        if (!show) {
            cap.hide()
            ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
            return
        }
        when (state) {
            "running" -> {
                c.text = "🔧 " + detail.ifBlank { "思考中" }
                (c.background as? android.graphics.drawable.GradientDrawable)?.setStroke(dp(c.context, 1), 0xFF4176E6.toInt())
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
            }
            "needsYou" -> {
                c.text = "⚠ " + detail.ifBlank { "需要你处理" }
                (c.background as? android.graphics.drawable.GradientDrawable)?.setStroke(dp(c.context, 1), 0xFFF59E0B.toInt())
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.ic_ball_attention)
            }
        }
        // 宽度按当前文本动态设置（WRAP_CONTENT + maxWidth），再通知窗口重新测量。
        c.measure(
            android.view.View.MeasureSpec.makeMeasureSpec(c.maxWidth, android.view.View.MeasureSpec.AT_MOST),
            android.view.View.MeasureSpec.makeMeasureSpec(0, android.view.View.MeasureSpec.UNSPECIFIED)
        )
        cap.show()
        cap.updateContent { }
        c.post { FloatingX.controlOrNull(TAG)?.let { syncCapsule(it) } }
        FloatingX.controlOrNull(TAG)?.let { syncCapsule(it) }
    }

    // ── 快捷面板 ────────────────────────────────────────────────

    private var panelPopup: android.widget.PopupWindow? = null

    private fun dismissPanel() { runCatching { panelPopup?.dismiss() }; panelPopup = null }

    private fun togglePanel(ctx: Context, anchor: View) {
        if (panelPopup?.isShowing == true) { dismissPanel(); return }
        val pop = android.widget.PopupWindow(buildPanel(ctx),
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT, true)
        pop.isOutsideTouchable = true
        pop.setOnDismissListener { scheduleHide() }
        pop.showAsDropDown(anchor, -dp(ctx, 150), dp(ctx, 4))
        panelPopup = pop
    }

    private fun buildPanel(ctx: Context): View {
        val col = android.widget.LinearLayout(ctx).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(ctx, 12).toFloat(); setColor(0xF2FFFFFF.toInt())
            }
            setPadding(dp(ctx, 6), dp(ctx, 6), dp(ctx, 6), dp(ctx, 6))
        }
        fun item(label: String, onClick: () -> Unit) {
            col.addView(TextView(ctx).apply {
                text = label; textSize = 14f; setTextColor(0xFF1A1A1A.toInt())
                setPadding(dp(ctx, 14), dp(ctx, 11), dp(ctx, 14), dp(ctx, 11))
                setOnClickListener { dismissPanel(); onClick() }
            })
        }
        item("💬 打开对话") { openMain(ctx) }
        item("🎤 语音任务") { openMain(ctx, voice = true) }
        item("📸 截屏识屏发会话") { VaultApi.sendScreenToChat(ctx) }
        item("📋 存剪贴板") { VaultApi.captureClipboard(ctx) }
        item("📥 审记忆候选") { VaultApi.openReview(ctx) }
        item("👁 读当前屏幕") { VaultApi.readScreen(ctx) }
        return col
    }

    private fun openMain(ctx: Context, voice: Boolean = false) {
        runCatching {
            ctx.startActivity(
                android.content.Intent(ctx, MainActivity::class.java)
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra("siyi_voice", voice)
            )
        }
    }

    private fun dp(ctx: Context, v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()
}
