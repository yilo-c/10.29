package com.siyi.dshapp.overlay

import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import com.petterp.floatingx.core.FloatingX
import com.petterp.floatingx.core.layout.FxAnchor
import com.petterp.floatingx.core.layout.FxGravity
import com.petterp.floatingx.core.layout.FxHalfHide
import com.petterp.floatingx.core.storage.FxStorage
import com.petterp.floatingx.system.systemHost

/**
 * 思忆集悬浮球（SIYI-FX-20261206）——基于 FloatingX 3.0（MIT）
 *
 * 为什么换掉自写实现：原来那个只是"能飘的按钮"，没有边缘吸附、位置记忆、
 * 动画、半隐藏。FloatingX 把这些都做好了，且社区维护。
 *
 * 薄壳原则不变：这里只负责「球怎么飘」与「点了调什么」，
 * 业务逻辑仍在 /sdcard/思忆集/plugins 下的 JS，通过 HTTP 调 siyi-vault。
 */
object SiyiBall {

    private const val TAG = "siyi-ball"
    private const val PREFS = "siyi_ball_pos"

    /** 位置持久化：横竖屏分别记忆（key 由框架给，形如 "tag:orientation"）。 */
    private class PrefsStorage(ctx: Context) : FxStorage {
        private val sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        override fun save(key: String, anchor: FxAnchor) {
            sp.edit()
                .putString(key + ".g", anchor.gravity.name)
                .putFloat(key + ".dx", anchor.dx)
                .putFloat(key + ".dy", anchor.dy)
                .apply()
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

    fun isShown(): Boolean = runCatching { FloatingX.isInstalled(TAG) }.getOrDefault(false)

    /** 显示悬浮球。已授权才调用。 */
    fun show(ctx: Context) {
        if (isShown()) return
        val app = ctx.applicationContext
        FloatingX.install(TAG) {
            // 内容：一个圆球 + 展开面板（都用原生 View，不用 WebView 省内存）
            view { c -> buildBall(c) }
            // 固定容器尺寸，避免面板 GONE 时测量成 0
            // 初始位置：右侧偏上
            anchor(FxGravity.CENTER_END, 8f, 0f)
            margin(left = 4f, right = 4f, top = 60f, bottom = 60f)
            // 边缘吸附 + 半隐藏（贴边收起 40%）+ 越界回弹
            adsorb(com.petterp.floatingx.core.layout.FxAdsorb.horizontal(FxHalfHide(0.4f), true))
            // 位置记忆
            persist(PrefsStorage(app))
            // 系统级浮窗（需 SYSTEM_ALERT_WINDOW）
            systemHost(app)
            enableLog("SiyiBall")
        }
    }

    fun hide() {
        runCatching { FloatingX.uninstall(TAG) }
    }

    /** 球本体：点击展开面板。 */
    private fun buildBall(ctx: Context): View {
        val ball = TextView(ctx).apply {
            text = "记"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(0xFFFFFFFF.toInt())
            val px = dp(ctx, 48)
            layoutParams = android.view.ViewGroup.LayoutParams(px, px)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(0xE62F6FED.toInt())
            }
            alpha = 0.92f
        }
        ball.setOnClickListener { togglePanel(ctx, ball) }
        return ball
    }

    /** 点球时用 Android 原生 PopupWindow 显示面板，不嵌进球容器。 */
    private fun togglePanel(ctx: Context, anchor: View) {
        if (panelPopup?.isShowing == true) { panelPopup?.dismiss(); panelPopup = null; return }
        val col = buildPanel(ctx)
        val pop = android.widget.PopupWindow(col, android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT, true)
        pop.isOutsideTouchable = true
        pop.showAsDropDown(anchor, 0, dp(ctx, 6))
        panelPopup = pop
    }

    private var panelPopup: android.widget.PopupWindow? = null
    /** 展开面板：业务全部走 VaultApi（HTTP → JS 插件）。 */
    private fun buildPanel(ctx: Context): View {
        val col = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xF2FFFFFF.toInt())
            setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 10), dp(ctx, 8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(ctx, 6) }
        }
        fun item(label: String, onClick: () -> Unit) {
            col.addView(TextView(ctx).apply {
                text = label
                textSize = 13f
                setTextColor(0xFF1A1A1A.toInt())
                setPadding(dp(ctx, 8), dp(ctx, 9), dp(ctx, 8), dp(ctx, 9))
                setOnClickListener { onClick() }
            })
        }
        item("存剪贴板") { VaultApi.captureClipboard(ctx) }
        item("审记忆候选") { VaultApi.openReview(ctx) }
        item("读当前屏幕") { VaultApi.readScreen(ctx) }
        item("打开思忆集") {
            runCatching {
                ctx.startActivity(
                    android.content.Intent(ctx, com.siyi.dshapp.MainActivity::class.java)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }
        return col
    }

    private fun dp(ctx: Context, v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()
}
