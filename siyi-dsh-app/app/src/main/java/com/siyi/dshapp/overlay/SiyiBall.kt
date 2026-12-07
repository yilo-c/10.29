package com.siyi.dshapp.overlay

import android.content.Context
import android.view.View
import android.view.ViewConfiguration
import android.widget.LinearLayout
import android.widget.TextView
import com.petterp.floatingx.core.FloatingX
import com.petterp.floatingx.core.FxControl
import com.petterp.floatingx.core.FxListener
import com.petterp.floatingx.core.layout.FxAnchor
import com.petterp.floatingx.core.layout.FxGravity
import com.petterp.floatingx.core.layout.FxHalfHide
import com.petterp.floatingx.core.storage.FxStorage
import com.petterp.floatingx.system.systemHost

/**
 * 思忆集悬浮球（SIYI-FX-20261207）——FloatingX 3.0（MIT）+ 官方 DSH 交互（Apache-2.0）
 *
 * 外观与手势对齐官方 jackwener/DSH-Android 的 FloatingBallService：
 *   48dp 深色圆底鲸鱼 logo，alpha 0.85
 *   单击   → 快捷面板（存剪贴板/审候选/读屏/语音/打开App）
 *   双击   → 截屏+OCR 并把结果送进会话（对应官方 sendScreen）
 *   长按   → 打开 App 并唤起语音输入（对应官方 openVoice）
 *   拖动   → 边缘吸附 + 40% 半隐 + 位置记忆（FloatingX 提供）
 *
 * 薄壳原则：球只管交互入口，业务在 /sdcard/思忆集/plugins 的 JS。
 */
object SiyiBall {

    private const val TAG = "siyi-ball"
    private const val PREFS = "siyi_ball_pos"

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
        if (isShown()) return
        val app = ctx.applicationContext
        val control = FloatingX.install(TAG) {
            view { c -> buildBall(c) }
            anchor(FxGravity.CENTER_END, 8f, 0f)
            margin(left = 4f, right = 4f, top = 60f, bottom = 60f)
            adsorb(com.petterp.floatingx.core.layout.FxAdsorb.horizontal(FxHalfHide(0.4f), true))
            persist(PrefsStorage(app))
            gesture { click = true; longPress = true }
            systemHost(app)
            enableLog("SiyiBall")
        }
        // 手势走 FxListener（框架已做单击/长按区分），双击自己按时间窗判定
        control.addListener(object : FxListener {
            private var lastClick = 0L
            override fun onClick(control: FxControl, view: View) {
                val now = android.os.SystemClock.elapsedRealtime()
                val window = ViewConfiguration.getDoubleTapTimeout().toLong()
                if (now - lastClick < window) {
                    lastClick = 0
                    dismissPanel()
                    VaultApi.sendScreenToChat(app)   // 双击：截屏+OCR → 会话
                } else {
                    lastClick = now
                    view.postDelayed({
                        if (lastClick != 0L) { lastClick = 0; togglePanel(app, view) }
                    }, window)
                }
            }
            override fun onLongClick(control: FxControl, view: View) {
                lastClick = 0
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                dismissPanel()
                openMain(app, voice = true)          // 长按：语音任务
            }
        })
        control.show()
    }

    fun hide() {
        dismissPanel()
        runCatching { FloatingX.uninstall(TAG) }
    }

    private fun buildBall(ctx: Context): View =
        android.view.LayoutInflater.from(ctx)
            .inflate(com.siyi.dshapp.R.layout.siyi_ball, null, false)

    // ── 快捷面板（PopupWindow，不参与浮窗测量）──────────────────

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
        pop.showAsDropDown(anchor, 0, dp(ctx, 6))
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
