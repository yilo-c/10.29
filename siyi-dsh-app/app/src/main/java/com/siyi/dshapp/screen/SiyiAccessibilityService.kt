package com.siyi.dshapp.screen

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Path
import android.graphics.Rect
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/**
 * 无障碍服务（SIYI-SCREEN-20261206）
 *
 * 基于官方 DSH（jackwener/DSH-Android, Apache-2.0）的 DshAccessibilityService.kt 移植，
 * 实现为本项目自写。原设计保留：读文本树、编号 e<n>、模拟手势。
 *
 * 只做「取屏幕内容」和「执行手势」两件事——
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

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    // ── 读屏 ────────────────────────────────────────────────────

    /** 当前前台包名。 */
    fun packageOn(): String? {
        return try {
            val pkg = rootInActiveWindow?.packageName
            pkg?.toString()
        } catch (e: Throwable) {
            null
        }
    }

    /**
     * 读当前屏幕的元素树。
     * 返回 Frame：元素 + 与元素平行的编号数组（e1, e2, ...）。
     */
    fun snapshot(): Frame {
        val root = try { rootInActiveWindow } catch (e: Throwable) { null }
        val elements = ArrayList<UiElement>()
        if (root != null) walk(root, 0, elements)
        val ids = elements.indices.map { "e" + (it + 1) }
        return Frame(seq++, root?.packageName?.toString(), elements, ids)
    }

    private fun walk(n: AccessibilityNodeInfo, depth: Int, els: MutableList<UiElement>) {
        if (depth > 24) return
        try {
            val r = Rect()
            n.getBoundsInScreen(r)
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
                r.left + r.width() / 2, r.top + r.height() / 2,
                depth, flags, n.isEditable, false
            )
        } catch (e: Throwable) {
            // 单个节点读失败不影响整体
        }
        for (i in 0 until n.childCount) {
            n.getChild(i)?.let { walk(it, depth + 1, els) }
        }
    }

    // ── 手势 ────────────────────────────────────────────────────

    /** 点击坐标。 */
    fun tap(x: Float, y: Float, durationMs: Long = 6): Boolean {
        val path = Path()
        path.moveTo(x, y)
        return dispatch(GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build())
    }

    /** 滑动。 */
    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 300): Boolean {
        val path = Path()
        path.moveTo(x1, y1)
        path.lineTo(x2, y2)
        return dispatch(GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build())
    }

    /** 按住拖动（滑块、拖拽排序）。 */
    fun drag(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 600): Boolean {
        val path = Path()
        path.moveTo(x1, y1)
        path.lineTo(x2, y2)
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
        val node = try {
            rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        } catch (e: Throwable) {
            null
        } ?: return false
        val args = android.os.Bundle()
        args.putCharSequence(
            AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
            if (replace) text else (node.text?.toString() ?: "") + text
        )
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    // ── 其他 ────────────────────────────────────────────────────

    /** 键盘是否显示中。 */
    fun imeShown(): Boolean = try {
        val wm = getSystemService(Context.WINDOW_SERVICE) as? android.view.WindowManager
        wm?.currentWindowMetrics?.windowInsets
            ?.isVisible(android.view.WindowInsets.Type.ime()) == true
    } catch (e: Throwable) {
        false
    }

    /** 当前窗口列表（用于多任务判断）。 */
    fun windowList(): List<AccessibilityWindowInfo> = try {
        windows
    } catch (e: Throwable) {
        emptyList()
    }
}
