package com.siyi.dshapp.overlay

import android.content.Context
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.TextView
import com.petterp.floatingx.core.FloatingX
import com.petterp.floatingx.core.FxControl
import com.petterp.floatingx.core.FxListener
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
import kotlin.math.abs

/**
 * 思忆集悬浮球（SIYI-NATIVE-CAPSULE-20261208）
 *
 * 分层移植官方 DSH FloatingBallService（Apache-2.0, jackwener/DSH-Android）：
 *   球   = FloatingX（吸附/半隐/位置记忆/手势回调，比手写好）
 *   胶囊 = 原生 WindowManager（照抄官方 addCapsule/placeCapsule，WRAP_CONTENT 自动随内容重 measure）
 *
 * 为什么胶囊不用 FloatingX：FloatingX 容器对 GONE view 初次 measure 成 0x0 后锁死，
 * 宽度永远不变。原生 WM 的 WRAP_CONTENT 窗口在 setText 后系统自动重测量——官方就是这么做的。
 *
 * 数据源：/siyi-vault/agent-status（JS 判定 running/needsYou/idle + 命令摘要），薄壳不碰内核。
 */
object SiyiBall {

    private const val TAG = "siyi-ball"
    private const val PREFS = "siyi_ball_pos"
    private const val IDLE_HIDE_MS = 5000L
    private const val POLL_MS = 3000L

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var ballView: ImageView? = null
    private var hidden = false
    private var lastState = ""

    // 原生 WM 胶囊（照抄官方）
    private var wm: WindowManager? = null
    private var capsule: TextView? = null
    private var capsuleAdded = false
    private var border: android.view.View? = null
    private var borderAdded = false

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
        wm = app.getSystemService(Context.WINDOW_SERVICE) as WindowManager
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
                val window = android.view.ViewConfiguration.getDoubleTapTimeout().toLong()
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
            override fun onDrag(control: FxControl, x: Float, y: Float) { placeCapsule() }
            override fun onDragEnd(control: FxControl, x: Float, y: Float) { placeCapsule(); scheduleHide() }
            override fun onPositionChanged(control: FxControl, anchor: FxAnchor) { placeCapsule() }
        })
        control.show()
        addCapsule(app)
        hidden = true
        scheduleHide()
        main.post(pollRunnable)
    }

    fun hide() {
        main.removeCallbacks(hideRunnable)
        main.removeCallbacks(pollRunnable)
        dismissPanel()
        removeCapsule()
        hideBorder()
        runCatching { FloatingX.uninstall(TAG) }
        ballView = null
    }

    // ── 原生 WM 胶囊（照抄官方 addCapsule / placeCapsule）────────

    private fun addCapsule(ctx: Context) {
        if (capsuleAdded) return
        val c = TextView(ctx).apply {
            setTextColor(0xFFFFFFFF.toInt())
            textSize = 13f
            setSingleLine(); ellipsize = android.text.TextUtils.TruncateAt.END
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(ctx, 16), 0, dp(ctx, 16), 0)
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(ctx, 16).toFloat()
                setColor(0xE60F1115.toInt())
                setStroke(dp(ctx, 1), 0xFF4176E6.toInt())
            }
            visibility = View.GONE
        }
        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, dp(ctx, 36),
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply { gravity = Gravity.TOP or Gravity.START }
        runCatching { wm?.addView(c, lp); capsuleAdded = true }
        capsule = c
    }

    private fun removeCapsule() {
        val c = capsule ?: return
        runCatching { if (capsuleAdded) wm?.removeView(c) }
        capsuleAdded = false; capsule = null
    }

    /** 照抄官方 placeCapsule：胶囊在球旁边有空间的一侧，宽度按屏宽算。 */
    private fun placeCapsule() {
        val c = capsule ?: return
        val w = wm ?: return
        if (!capsuleAdded || c.visibility != View.VISIBLE) return
        val ballCtl = FloatingX.controlOrNull(TAG) ?: return
        val p = ballCtl.position
        val sw = screenWidth(w)
        val ballW = dp(c.context, 60)
        val gap = dp(c.context, 6)
        val lp = c.layoutParams as? WindowManager.LayoutParams ?: return
        val onRight = p.x + ballW / 2 >= sw / 2
        lp.gravity = Gravity.TOP or if (onRight) Gravity.END else Gravity.START
        lp.x = if (onRight) (sw - p.x.toInt() + gap) else (p.x.toInt() + ballW + gap)
        // SIYI-FIX-20261208：用固定胶囊高度算 Y（lp.height 刚 VISIBLE 时可能为0导致偏下）
        val capH = dp(c.context, 36)
        lp.y = p.y.toInt() + (ballW - capH) / 2
        c.maxWidth = minOf(dp(c.context, 300), sw - ballW - dp(c.context, 40))
        runCatching { w.updateViewLayout(c, lp) }
    }

    // ── 控制边框（照抄官方 ControlBorder，纯 Canvas，零内核耦合）──

    private fun showBorder(ctx: Context) {
        if (borderAdded) return
        val w = wm ?: return
        val b = ControlBorder(ctx)
        val sw = screenWidth(w)
        val sh = if (Build.VERSION.SDK_INT >= 30) w.currentWindowMetrics.bounds.height()
            else @Suppress("DEPRECATION") android.util.DisplayMetrics().also { w.defaultDisplay.getRealMetrics(it) }.heightPixels
        val lp = WindowManager.LayoutParams(sw, sh,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.START }
        runCatching { w.addView(b, lp); borderAdded = true }
        border = b
    }

    private fun hideBorder() {
        val b = border ?: return
        runCatching { if (borderAdded) wm?.removeView(b) }
        borderAdded = false; border = null
    }

    private class ControlBorder(context: Context) : View(context) {
        private val density = resources.displayMetrics.density
        private val glow = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.STROKE; strokeWidth = 10 * density
            color = 0xFF4176E6.toInt(); alpha = 120
            maskFilter = android.graphics.BlurMaskFilter(6 * density, android.graphics.BlurMaskFilter.Blur.NORMAL)
        }
        private val line = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.STROKE; strokeWidth = 3 * density; color = 0xFF4176E6.toInt()
        }
        init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS }
        override fun onDraw(canvas: android.graphics.Canvas) {
            val r = (if (Build.VERSION.SDK_INT >= 31) rootWindowInsets?.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_LEFT)?.radius?.toFloat() else null) ?: (16 * density)
            val i = line.strokeWidth / 2
            canvas.drawRoundRect(i, i, width - i, height - i, r, r, glow)
            canvas.drawRoundRect(i, i, width - i, height - i, r, r, line)
        }
    }

    private fun screenWidth(w: WindowManager): Int =
        if (Build.VERSION.SDK_INT >= 30) w.currentWindowMetrics.bounds.width()
        else @Suppress("DEPRECATION") android.util.DisplayMetrics().also { w.defaultDisplay.getRealMetrics(it) }.widthPixels

    // ── 球内容 ──────────────────────────────────────────────────

    private fun buildBall(ctx: Context): View {
        val ball = android.view.LayoutInflater.from(ctx)
            .inflate(com.siyi.dshapp.R.layout.siyi_ball, null, false) as ImageView
        ballView = ball
        return ball
    }

    // ── 动态半隐 ────────────────────────────────────────────────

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
        val c = capsule ?: return
        val show = state == "running" || state == "needsYou"
        if (!show) {
            c.visibility = View.GONE
            hideBorder()
            ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
            return
        }
        showBorder(c.context)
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
        c.visibility = View.VISIBLE
        placeCapsule()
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
