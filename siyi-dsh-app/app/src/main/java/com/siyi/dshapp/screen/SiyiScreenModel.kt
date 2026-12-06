package com.siyi.dshapp.screen

import kotlin.math.abs

/**
 * 屏幕数据模型（SIYI-SCREEN-20261206）
 *
 * 基于官方 DSH（jackwener/DSH-Android, Apache-2.0）的 ScreenModel.kt 移植：
 * 把无障碍节点从 AccessibilityNodeInfo 中"摘出来"，使 id、diff、指纹都是纯数据。
 * 原设计思路保留（编号 e<n>/t<n>、坐标、指纹、readableCount），实现为本项目自写。
 */

// ── 一个界面元素 ──────────────────────────────────────────────
data class UiElement(
    val cls: String,
    val text: String?,
    val desc: String?,
    val resId: String?,
    val x: Int,
    val y: Int,
    val depth: Int = 0,
    val flags: List<String> = emptyList(),
    val editable: Boolean = false,
    /** 状态栏/通知栏（单独归类，不参与 diff 与指纹） */
    val system: Boolean = false,
) {
    /** 两个读数里"同一元素"的判定依据：编辑框文本会变，但身份不变。 */
    val identity: String
        get() = if (editable) "$cls|$desc|$resId" else "$cls|$text|$desc|$resId"

    val label: String?
        get() = text?.takeIf { it.isNotBlank() } ?: desc?.takeIf { it.isNotBlank() }

    /** 有可读文字（无障碍树里能读到的内容）。 */
    val readable: Boolean
        get() = !text.isNullOrBlank() || !desc.isNullOrBlank()

    /** 官方格式：[e3] Button "OK" desc="..." #res {flags} @x,y */
    fun line(id: String): String = buildString {
        append('[').append(id).append("] ").append(cls)
        if (!text.isNullOrBlank()) append(" \"").append(text.replace('\n', ' ')).append('"')
        if (!desc.isNullOrBlank() && desc != text) append(" desc=\"").append(desc.replace('\n', ' ')).append('"')
        resId?.let { append(" #").append(it) }
        if (flags.isNotEmpty()) append(" {").append(flags.joinToString(",")).append('}')
        append(" @").append(x).append(',').append(y)
    }

    /** 不含位置的内容：只漂移几像素不算"变了"。 */
    fun content(): String = line("").substringBeforeLast(" @")
}

// ── 一次屏幕读取 ───────────────────────────────────────────────
class Frame(
    val seq: Int,
    val packageName: String?,
    val elements: List<UiElement>,
    val ids: List<String>,
) {
    private val index by lazy { ids.withIndex().associate { it.value to it.index } }
    fun indexOf(id: String): Int? = index[id]

    /** 界面上显示什么的哈希：相等说明前后两次读什么都没变。 */
    val fingerprint: Int by lazy {
        elements.filterNot { it.system }.map { it.content() }.hashCode() * 31 + (packageName?.hashCode() ?: 0)
    }

    /** 有可读文字的元素数（太少 = 自绘界面，该走 OCR）。 */
    val readableCount: Int get() = elements.count { !it.system && it.readable }

    private val systemCount: Int get() = elements.count { it.system }

    /** 系统 UI 形状变了（通知栏展开/收起），不是时钟或图标变化。 */
    fun systemUiChanged(other: Frame): Boolean = abs(systemCount - other.systemCount) > SHADE_DELTA

    /** 渲染成给模型看的文本。 */
    fun render(): String = buildString {
        var systemHeader = false
        elements.forEachIndexed { i, e ->
            if (e.system && !systemHeader) {
                append("-- system UI (status bar / notification shade) --\n")
                systemHeader = true
            }
            append("  ".repeat(minOf(e.depth, 12))).append(e.line(ids[i])).append('\n')
        }
    }

    private companion object {
        const val SHADE_DELTA = 3
    }
}

/** OCR 识别出的一行文字（带中心坐标，可点击定位）。 */
data class OcrLine(val text: String, val x: Int, val y: Int)

/** 官方 ScreenOcr 的输出格式：[t1] "文本" @x,y，模型可直接说"点 t3"。 */
fun renderOcrLines(lines: List<OcrLine>): String =
    lines.withIndex().joinToString("") { (i, l) ->
        "[t${i + 1}] \"" + l.text + "\" @" + l.x + "," + l.y + "\n"
    }

/** 官方阈值：可读元素少于这个数，说明无障碍树不够用，该走 OCR。 */
const val OCR_SPARSE_THRESHOLD = 4
