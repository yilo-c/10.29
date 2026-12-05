package com.siyi.dshapp.overlay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import com.siyi.dshapp.MainActivity
import kotlin.math.abs

/**
 * 悬浮窗服务（SIYI-OVERLAY-20261205）
 *
 * 设计原则：**薄壳**。这里只做「入口 + 展示」，
 * 所有业务逻辑留在 /sdcard/思忆集/plugins 下的 .js，通过 HTTP 调
 * 127.0.0.1:3180/siyi-vault 接口。这样改业务不用重出 APK。
 *
 * 为什么不用 WebView：每个 WebView 一个渲染进程，三个窗约 +300-500MB，
 * 设备可用内存仅 3.3GB，有 OOM 风险。所以用原生轻量 View。
 *
 * 冻结契约：本文件不碰 EngineController / DeviceBridge / 启动参数，
 * 因此不影响 DSH 内核升级。
 */
class OverlayService : Service() {

    private var wm: WindowManager? = null
    private var ball: View? = null
    private var panel: View? = null
    private var lp: WindowManager.LayoutParams? = null

    companion object {
        const val CHANNEL_ID = "siyi_overlay"
        const val NOTIF_ID = 2001
        const val ACTION_SHOW = "com.siyi.dshapp.overlay.SHOW"
        const val ACTION_HIDE = "com.siyi.dshapp.overlay.HIDE"
        private const val PORT = 3180

        fun canDraw(ctx: Context): Boolean =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) Settings.canDrawOverlays(ctx) else true

        fun start(ctx: Context) {
            val i = Intent(ctx, OverlayService::class.java).setAction(ACTION_SHOW)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i)
            else ctx.startService(i)
        }

        fun stop(ctx: Context) {
            ctx.startService(Intent(ctx, OverlayService::class.java).setAction(ACTION_HIDE))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_HIDE -> { removeViews(); stopForeground(true); stopSelf(); return START_NOT_STICKY }
        }
        if (!canDraw(this)) {
            Toast.makeText(this, "请先授予「显示悬浮窗」权限", Toast.LENGTH_LONG).show()
            runCatching {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            stopSelf()
            return START_NOT_STICKY
        }
        startForeground(NOTIF_ID, buildNotification())
        showBall()
        return START_STICKY
    }

    override fun onDestroy() {
        removeViews()
        super.onDestroy()
    }

    // ── 通知（Android 强制前台服务常驻通知）────────────────────────
    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "思忆集速记", NotificationManager.IMPORTANCE_LOW)
                        .apply { description = "悬浮球：剪贴板速记与记忆审核"; setShowBadge(false) }
                )
            }
        }
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val hide = PendingIntent.getService(
            this, 1, Intent(this, OverlayService::class.java).setAction(ACTION_HIDE),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            Notification.Builder(this, CHANNEL_ID) else Notification.Builder(this)
        return b.setContentTitle("思忆集速记已开启")
            .setContentText("点悬浮球存剪贴板 / 审记忆")
            .setSmallIcon(android.R.drawable.ic_menu_edit)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "关闭悬浮球", hide)
            .setOngoing(true)
            .build()
    }

    // ── 悬浮球 ────────────────────────────────────────────────
    private fun showBall() {
        if (ball != null) return
        val ctx = this
        val size = dp(48)
        val tv = TextView(ctx).apply {
            text = "记"
            textSize = 16f
            gravity = Gravity.CENTER
            setTextColor(0xFFFFFFFF.toInt())
            background = android.graphics.drawable.GradientDrawable().apply {
                shape = android.graphics.drawable.GradientDrawable.OVAL
                setColor(0xE62F6FED.toInt())
            }
            alpha = 0.85f
        }
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE

        val p = WindowManager.LayoutParams(
            size, size, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = dp(8); y = dp(220)
        }
        lp = p

        var downX = 0f; var downY = 0f; var startX = 0; var startY = 0; var moved = false
        tv.setOnTouchListener { _, e ->
            when (e.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = p.x; startY = p.y; moved = false; true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX; val dy = e.rawY - downY
                    if (abs(dx) > dp(4) || abs(dy) > dp(4)) moved = true
                    p.x = startX + dx.toInt(); p.y = startY + dy.toInt()
                    runCatching { wm?.updateViewLayout(tv, p) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) togglePanel()
                    true
                }
                else -> false
            }
        }
        runCatching { wm?.addView(tv, p) }.onSuccess { ball = tv }
            .onFailure { Toast.makeText(ctx, "悬浮球创建失败：${it.message}", Toast.LENGTH_SHORT).show() }
    }

    // ── 面板：两个入口，业务全走 HTTP ────────────────────────────
    private fun togglePanel() {
        if (panel != null) { removePanel(); return }
        val ctx = this
        val root = FrameLayout(ctx).apply {
            setBackgroundColor(0xF2FFFFFF.toInt())
            setPadding(dp(14), dp(14), dp(14), dp(14))
        }
        val col = android.widget.LinearLayout(ctx).apply {
            orientation = android.widget.LinearLayout.VERTICAL
        }
        col.addView(makeButton("存剪贴板为笔记") { VaultApi.captureClipboard(ctx) })
        col.addView(makeButton("审记忆候选") { VaultApi.openReview(ctx) })
        col.addView(makeButton("打开思忆集") {
            runCatching {
                startActivity(Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            removePanel()
        })
        col.addView(makeButton("收起") { removePanel() })
        root.addView(col)

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val pp = WindowManager.LayoutParams(
            dp(200), WindowManager.LayoutParams.WRAP_CONTENT, type,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = (lp?.x ?: 0) + dp(56); y = lp?.y ?: dp(220)
        }
        runCatching { wm?.addView(root, pp) }.onSuccess { panel = root }
    }

    private fun makeButton(label: String, onClick: () -> Unit): TextView =
        TextView(this).apply {
            text = label
            textSize = 14f
            setTextColor(0xFF1A1A1A.toInt())
            setPadding(dp(10), dp(12), dp(10), dp(12))
            layoutParams = android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                android.widget.LinearLayout.LayoutParams.WRAP_CONTENT
            )
            setOnClickListener { onClick() }
        }

    private fun removePanel() {
        panel?.let { runCatching { wm?.removeView(it) } }
        panel = null
    }

    private fun removeViews() {
        removePanel()
        ball?.let { runCatching { wm?.removeView(it) } }
        ball = null
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
}
