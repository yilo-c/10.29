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
    private var pulse: android.animation.ObjectAnimator? = null
    private var hidden = false
    private var lastState = ""

    // 原生 WM 胶囊（照抄官方）
    private var wm: WindowManager? = null
    private var capsule: TextView? = null
    private var capsuleAdded = false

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
            WindowManager.LayoutParams.WRAP_CONTENT, dp(ctx, 32),
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE,
            // SIYI-SCREENCOORD-20261209：placeCapsule 用 getLocationOnScreen() 的屏幕坐标定位，
            // 但窗口坐标系缺 FLAG_LAYOUT_IN_SCREEN 时原点在状态栏下方，必然整体下移一个状态栏高。
            // FloatingX 宿主默认带此 flag（fx-SystemHost defaultLayoutParams），胶囊必须对齐同一坐标系。
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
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
        // SIYI-ALIGN-20261208：用球View真实尺寸（不再硬编码），inflate丢params问题导致的尺寸偏差得到修正。
        val bv = ballCtl.contentView
        val ballW = (bv?.width?.takeIf { it > 0 } ?: dp(c.context, 48))
        val ballH = (bv?.height?.takeIf { it > 0 } ?: ballW)
        val gap = dp(c.context, 6)
        val lp = c.layoutParams as? WindowManager.LayoutParams ?: return
        // SIYI-FIX2-20261208：全程绝对坐标（TOP|START），不再混用 END gravity —— 之前 END 下 lp.x 是「距右边缘偏移」，与绝对X叠加导致胶囊错位/下移。
        lp.gravity = Gravity.TOP or Gravity.START
        val maxW = minOf(dp(c.context, 300), sw - ballW - dp(c.context, 40))
        c.maxWidth = maxW
        // 用 WM 已测量好的实际宽度（setText 后 WRAP_CONTENT 窗口会自动重测），不主动 measure 以免干扰窗口布局。
        val capW = if (c.width > 0) c.width.coerceAtMost(maxW) else maxW
        // SIYI-CAPHEIGHT-20261209：之前高度写死 36dp 且 placeCapsule 从不改 lp.height，
        // 任意调 lp.y 都不可能让胶囊变大（球 48dp 时官方比例 32/48=2/3）。按球高 2/3 推导
        // 并真正写 lp.height，用算出值定位 y（不再依赖 c.height 时序）。
        val capH = (ballH * 2f / 3f).toInt().coerceAtLeast(dp(c.context, 32))
        if (lp.height != capH) {
            lp.height = capH
            (c.background as? android.graphics.drawable.GradientDrawable)?.cornerRadius = capH / 2f
        }
        // SIYI-REALLOC-20261208：用球View的真实屏幕坐标定位（不是FloatingX逻辑坐标）。
        // 诊断实证：半隐动画期间 fxPos 领先 realLoc 达16px，胶囊跟 fxPos 会跑到球前面，
        // 表现为"胶囊在屏幕中间不跟球"。realLoc 是球真实渲染位置，跟它才对齐。
        val loc = IntArray(2)
        bv?.getLocationOnScreen(loc)
        val realX = if (loc[0] != 0 || loc[1] != 0) loc[0].toFloat() else p.x
        val realY = if (loc[0] != 0 || loc[1] != 0) loc[1].toFloat() else p.y
        // 球在屏幕右侧 → 胶囊放球左边；球在左侧 → 胶囊放球右边。
        val onRight = realX + ballW / 2f >= sw / 2f
        lp.x = if (onRight) (realX - capW - gap).toInt().coerceAtLeast(0)
               else (realX + ballW + gap).toInt().coerceAtMost(sw - capW)
        // 垂直居中对齐（用真实球高）
        lp.y = (realY + (ballH - capH) / 2f).toInt().coerceAtLeast(0)
        android.util.Log.i("SiyiCap", "fxPos=(" + p.x + "," + p.y + ") realLoc=(" + realX + "," + realY + ") ballWH=(" + ballW + "," + ballH + ") capLP=(" + lp.x + "," + lp.y + ") capWH=(" + capW + "," + capH + ")")
        runCatching { w.updateViewLayout(c, lp) }
    }

    private fun screenWidth(w: WindowManager): Int =
        if (Build.VERSION.SDK_INT >= 30) w.currentWindowMetrics.bounds.width()
        else @Suppress("DEPRECATION") android.util.DisplayMetrics().also { w.defaultDisplay.getRealMetrics(it) }.widthPixels

    // ── 球内容 ──────────────────────────────────────────────────

    private fun buildBall(ctx: Context): View {
        val ball = android.view.LayoutInflater.from(ctx)
            .inflate(com.siyi.dshapp.R.layout.siyi_ball, null, false) as ImageView
        // SIYI-SIZE-20261208：inflate(parent=null) 会丢弃 XML 的 layoutParams，
        // 导致 ImageView 退化成 drawable 固有尺寸(44dp)。必须显式设尺寸。
        // SIYI-BALL48-20261209：对齐官方 48dp(原 72dp 显得过大)；XML 里是 72dp
        // 但 inflate(parent=null) 丢弃，运行时只认这里的 px，故只改此一处。
        val px = dp(ctx, 48)
        ball.layoutParams = android.view.ViewGroup.LayoutParams(px, px)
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
        // SIYI-SYNC-20261208：吸附动画期间每帧同步胶囊（FloatingX update 带动画，
        // 只靠 onPositionChanged 不够——动画中间帧胶囊会脱离球）。持续600ms覆盖动画。
        syncCapsuleFrames(0)
    }

    private val syncRunnable = object : Runnable {
        override fun run() {
            placeCapsule()
            syncFramesLeft -= 1
            if (syncFramesLeft > 0) main.postDelayed(this, 16)
        }
    }
    private var syncFramesLeft = 0

    private fun syncCapsuleFrames(frames: Int) {
        main.removeCallbacks(syncRunnable)
        syncFramesLeft = if (frames > 0) frames else 38 // 38帧 ≈ 600ms
        main.post(syncRunnable)
    }


    // ── 球自身光晕呼吸动画（官方 show() 同款）────────────────────

    private fun startPulse() {
        val v = ballView ?: return
        if (pulse != null) return
        pulse = android.animation.ObjectAnimator.ofFloat(v, View.ALPHA, 0.85f, 0.45f).apply {
            duration = 900
            repeatMode = android.animation.ValueAnimator.REVERSE
            repeatCount = android.animation.ValueAnimator.INFINITE
            start()
        }
    }

    private fun stopPulse() {
        pulse?.cancel()
        pulse = null
        ballView?.alpha = 0.85f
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
        // SIYI-ENDSTATE-20261208：完整五态（官方 CapsuleStatus 同款）
        // running=蓝 needsYou=橙 done=绿 stopped=灰 failed=红 idle=隐藏
        if (state == "idle") {
            c.visibility = View.GONE
            stopPulse()
            ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
            ballView?.alpha = 0.85f
            return
        }
        val strokeColor: Int
        when (state) {
            "running" -> {
                c.text = detail.ifBlank { "思考中" }
                strokeColor = 0xFF4176E6.toInt()
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.ic_ball_working)
                startPulse()
            }
            "needsYou" -> {
                c.text = detail.ifBlank { "需要你处理" }
                strokeColor = 0xFFF59E0B.toInt()
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.ic_ball_attention)
                stopPulse()
            }
            "done" -> {
                c.text = detail.ifBlank { "完成" }
                strokeColor = 0xFF22C55E.toInt()
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
                stopPulse()
            }
            "stopped" -> {
                c.text = detail.ifBlank { "已停止" }
                strokeColor = 0xFF9CA3AF.toInt()
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
                stopPulse()
            }
            "failed" -> {
                c.text = detail.ifBlank { "失败" }
                strokeColor = 0xFFEF4444.toInt()
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
                stopPulse()
            }
            else -> {
                c.text = detail
                strokeColor = 0xFF4176E6.toInt()
                stopPulse()
            }
        }
        (c.background as? android.graphics.drawable.GradientDrawable)?.setStroke(dp(c.context, 1), strokeColor)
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
