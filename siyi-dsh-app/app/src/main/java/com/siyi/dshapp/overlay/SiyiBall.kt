package com.siyi.dshapp.overlay

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewConfiguration
import android.widget.ImageView
import android.widget.LinearLayout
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

/**
 * 思忆集悬浮球（SIYI-CAPSULE-20261207）
 * FloatingX 3.0（MIT）+ 官方 DSH 交互与外观（Apache-2.0, jackwener/DSH-Android）
 *
 * 手势（对齐官方 FloatingBallService）：
 *   单击 → 快捷面板；双击 → 截屏OCR发会话；长按 → 语音任务
 * 半隐（用户定制）：
 *   贴边藏 40%；任何触摸立即全显；5 秒无动作再缩回（FloatingX update{} 官方扩展点，issue #72）
 * 状态胶囊（对齐官方 AgentStatus）：
 *   球旁显示 思考中/需要你/完成，数据来自 /siyi-vault/agent-status（JS 判定，薄壳）
 * 前台隐藏：App 在前台时整个浮窗 hide()（官方行为）
 */
object SiyiBall {

    private const val TAG = "siyi-ball"
    private const val PREFS = "siyi_ball_pos"
    private const val IDLE_HIDE_MS = 5000L
    private const val POLL_MS = 3000L

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var capsuleView: TextView? = null
    private var ballView: ImageView? = null
    private var hidden = false          // 当前是否处于半隐态
    private var appInFront = false
    private var lastState = ""

    private val hideRunnable = Runnable { setHalfHide(true) }
    private val pollRunnable = object : Runnable {
        override fun run() {
            pollStatus()
            main.postDelayed(this, POLL_MS)
        }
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
            view { c -> buildContent(c) }
            anchor(FxGravity.CENTER_END, 8f, 0f)
            margin(left = 4f, right = 4f, top = 60f, bottom = 60f)
            adsorb(FxAdsorb.horizontal(FxHalfHide(0.4f), true))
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
                    lastClick = 0
                    dismissPanel()
                    VaultApi.sendScreenToChat(app)
                } else {
                    lastClick = now
                    view.postDelayed({
                        if (lastClick != 0L) { lastClick = 0; togglePanel(app, view) }
                    }, window)
                }
            }
            override fun onLongClick(control: FxControl, view: View) {
                reveal()
                lastClick = 0
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                dismissPanel()
                openMain(app, voice = true)
            }
            override fun onDragStart(control: FxControl) { reveal() }
            override fun onDragEnd(control: FxControl, x: Float, y: Float) { scheduleHide() }
        })
        control.show()
        hidden = true
        scheduleHide()
        main.post(pollRunnable)
        // 前台隐藏（官方行为）：App 可见时收起浮窗
        runCatching {
            androidx.lifecycle.ProcessLifecycleOwner.get().lifecycle.addObserver(
                object : androidx.lifecycle.DefaultLifecycleObserver {
                    override fun onStart(owner: androidx.lifecycle.LifecycleOwner) {
                        appInFront = true
                        runCatching { FloatingX.controlOrNull(TAG)?.hide() }
                    }
                    override fun onStop(owner: androidx.lifecycle.LifecycleOwner) {
                        appInFront = false
                        runCatching { FloatingX.controlOrNull(TAG)?.show() }
                    }
                })
        }
    }

    fun hide() {
        main.removeCallbacks(hideRunnable)
        main.removeCallbacks(pollRunnable)
        dismissPanel()
        runCatching { FloatingX.uninstall(TAG) }
        capsuleView = null; ballView = null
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
                adsorb(if (hide) FxAdsorb.horizontal(FxHalfHide(0.4f), true) else FxAdsorb.horizontal(null, true))
            }
        }
    }

    // ── 内容：球 + 状态胶囊（同一容器，尺寸变化由框架重算锚点 #187）──

    private fun buildContent(ctx: Context): View {
        val row = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val capsule = TextView(ctx).apply {
            visibility = View.GONE
            textSize = 12f
            setTextColor(0xFFFFFFFF.toInt())
            setPadding(dp(ctx, 12), 0, dp(ctx, 12), 0)
            maxWidth = dp(ctx, 200)
            ellipsize = android.text.TextUtils.TruncateAt.END
            maxLines = 1
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(ctx, 16).toFloat()
                setColor(0xE60F1115.toInt())
                setStroke(dp(ctx, 1), 0xFF4176E6.toInt())
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(ctx, 32)
            ).apply { marginEnd = dp(ctx, 6) }
        }
        val ball = android.view.LayoutInflater.from(ctx)
            .inflate(com.siyi.dshapp.R.layout.siyi_ball, null, false) as ImageView
        row.addView(capsule)
        row.addView(ball)
        capsuleView = capsule
        ballView = ball
        return row
    }

    // ── 状态轮询（数据在 JS：/siyi-vault/agent-status）──────────

    private fun pollStatus() {
        io.execute {
            val j = runCatching {
                val c = URL("http://127.0.0.1:3180/siyi-vault/agent-status").openConnection() as HttpURLConnection
                c.connectTimeout = 4000; c.readTimeout = 4000
                val t = c.inputStream.bufferedReader().readText()
                c.disconnect()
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
        when (state) {
            "running" -> {
                c.text = if (detail.isNotBlank()) detail else "思考中"
                (c.background as? android.graphics.drawable.GradientDrawable)?.setStroke(dp(c.context, 1), 0xFF4176E6.toInt())
                c.visibility = View.VISIBLE
            }
            "needsYou" -> {
                c.text = "需要你：$detail"
                (c.background as? android.graphics.drawable.GradientDrawable)?.setStroke(dp(c.context, 1), 0xFFF59E0B.toInt())
                c.visibility = View.VISIBLE
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.ic_ball_attention)
            }
            else -> {
                c.visibility = View.GONE
                ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
            }
        }
        if (state != "needsYou") ballView?.setImageResource(com.siyi.dshapp.R.drawable.siyi_ball_bg)
    }

    // ── 快捷面板 ────────────────────────────────────────────────

    private var panelPopup: android.widget.PopupWindow? = null

    private fun dismissPanel() {
        runCatching { panelPopup?.dismiss() }
        panelPopup = null
    }

    private fun togglePanel(ctx: Context, anchor: View) {
        if (panelPopup?.isShowing == true) { dismissPanel(); return }
        val pop = android.widget.PopupWindow(buildPanel(ctx),
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT, true)
        pop.isOutsideTouchable = true
        pop.setOnDismissListener { scheduleHide() }
        // 面板弹在球左侧（球贴右缘）
        val ball = ballView ?: anchor
        pop.showAsDropDown(ball, -dp(ctx, 150), dp(ctx, 4))
        panelPopup = pop
    }

    private fun buildPanel(ctx: Context): View {
        val col = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(ctx, 12).toFloat()
                setColor(0xF2FFFFFF.toInt())
            }
            setPadding(dp(ctx, 6), dp(ctx, 6), dp(ctx, 6), dp(ctx, 6))
        }
        fun item(label: String, onClick: () -> Unit) {
            col.addView(TextView(ctx).apply {
                text = label
                textSize = 14f
                setTextColor(0xFF1A1A1A.toInt())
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
