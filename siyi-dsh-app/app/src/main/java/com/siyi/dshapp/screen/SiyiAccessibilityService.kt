package com.siyi.dshapp.screen

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Path
import android.graphics.Rect
import android.hardware.HardwareBuffer
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import kotlin.math.abs

/**
 * 无障碍服务（SIYI-SCREEN-20261206）
 *
 * 基于官方 DSH（jackwener/DSH-Android, Apache-2.0）的 DshAccessibilityService.kt 移植，
 * 实现为本项目自写。原设计保留：读文本树、编号 e<n>、模拟手势、无障碍截图。
 *
 * 它只做"取屏幕内容"和"执行手势"两件事——
 * AI 分析与工具编排仍在 /sdcard/思忆集/plugins 下的 JS 文件（薄壳原则）。
 */
class SiyiAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: SiyiAccessibilityService? = null
        private var seq = 0

        fun isRunning(): Boolean = instance != null
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onInterrupt() {}

    // ── 读屏 ────────────────────────────────────────────────────

    /** 当前前台包名。 */
    fun packageOn(): String? {
        val windows = try { windows } catch (e: Throwable) { null }
        windows?.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }?.let { w ->
            rootInActiveWindow?.let { r ->
                if (r.packageName == w.root?.packageName) return r.packageName
            }
        }
        return rootInActiveWindow?.packageName
    }

    /**
     * 读当前屏幕的元素树。
     * 返回 Frame：元素 + 与元素平行的编号数组（e1, e2, ...）。
     */
    fun snapshot(): Frame {
        val root = try { rootInActiveWindow } catch (e: Throwable) { null }
        val nodes = ArrayList<AccessibilityNodeInfo>()
        val elements = ArrayList<UiElement>()
        if (root != null) {
            walk(root, 0, false, nodes, elements)
        }
        val ids = elements.indices.map { "e" + (it + 1) }
        return Frame(seq++, root?.packageName, elements, ids)
    }

    private fun walk(
        n: AccessibilityNodeInfo,
        depth: Int,
        system: Boolean,
        out: MutableList<AccessibilityNodeInfo>,
        els: MutableList<UiElement>,
    ) {
        if (depth > 24) return
        val r = try { n.getBoundsInScreen(Rect()) } catch (e: Throwable) { null }
        if (r != null) {
            val text = n.text?.toString()
            val desc = n.contentDescription?.toString()
            val cls = n.className?.toString()?.substringAfterLast('.') ?: "View"
            val resId = n.viewIdResourceName?.substringAfter(":id/")?.takeIf { it.isNotBlank() }
            val flags = ArrayList<String>()
            if (n.isClickable) flags.add("clickable")
            if (n.isEditable) flags.add("editable")
            if (n.isScrollable) flags.add("scrollable")
            if (n.isEnabled) flags.add("enabled") else flags.add("disabled")
            if (n.isCheckable) flags.add("checkable")
            els += UiElement(
                cls, text, desc, resId,
                r.centerX(), r.centerY(), depth, flags, n.isEditable, system
            )
            out += n
        }
        for (i in 0 until n.childCount) {
            n.getChild(i)?.let { walk(it, depth + 1, system, out, els) }
        }
    }

    // ── 手势 ────────────────────────────────────────────────────

    /** 点击坐标。 */
    fun tap(x: Float, y: Float, durationMs: Long = 6): Boolean {
        val path = Path().apply { moveTo(x, y) }
        return dispatch(GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build())
    }

    /** 滑动。 */
    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 300): Boolean {
        val path = Path().apply {
            moveTo(x1, y1); lineTo(x2, y2)
        }
        return dispatch(GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build())
    }

    /** 按住拖动（滑块、拖拽排序）。 */
    fun drag(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 600): Boolean {
        val path = Path().apply {
            moveTo(x1, y1); lineTo(x2, y2)
        }
        return dispatch(GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build())
    }

    private fun dispatch(g: GestureDescription): Boolean = try {
        dispatchGesture(g, object : GestureResultCallback() {
            override fun onCompleted(d: GestureDescription?) {}
            override fun onCancelled(d: GestureDescription?) {}
        }, null)
        true
    } catch (e: Throwable) {
        false
    }

    // ── 输入文本 ────────────────────────────────────────────────

    /** 通过无障碍提交文本（比逐字输入快得多）。 */
    fun commitText(text: String, replace: Boolean): Boolean {
        val node = currentFocus ?: rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false
        if (replace) {
            // 全选后替换
            // 全选：ACTION_SELECT_ALL 不是公开 API，改用设置文本时整体替换
            @Suppress("DEPRECATION")
            runCatching { node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_FOCUS) }
        }
        val args = android.os.Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private val currentFocus: AccessibilityNodeInfo?
        get() = try { rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } catch (e: Throwable) { null }

    // ── 工具方法 ────────────────────────────────────────────────

    /** 无障碍截图（部分 ROM 不支持）。 */
    fun screenshot(): android.graphics.Bitmap? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        val bmp = android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
        return try {
            takeScreenshot(android.view.Display.DEFAULT_DISPLAY, java.util.concurrent.Executor { it.run() }, object : TakeScreenshotCallback {
                override fun onSuccess(s: ScreenshotResult) {
                    try {
                        val hw = HardwareBuffer.create(s.hardwareBuffer.width, s.hardwareBuffer.height, HardwareBuffer.RGBA_8888)
                        s.hardwareBuffer.copyTo(hw)
                        hw.lock { bmp.copyPixelsFromBuffer(it) }
                        hw.close()
                        s.hardwareBuffer.close()
                    } catch (_: Throwable) {}
                }
                override fun onFailure(errorCode: Int) {}
            })
            bmp
        } catch (e: Throwable) {
            null
        }
    }

    /** 键盘是否显示中。 */
    fun imeShown(): Boolean {
        val wm = getSystemService(Context.WINDOW_SERVICE) as? android.view.WindowManager
        return try {
            val insets = wm?.currentWindowMetrics?.windowInsets
            insets?.isVisible(android.view.WindowInsets.Type.ime()) == true
        } catch (e: Throwable) {
            false
        }
    }

}
