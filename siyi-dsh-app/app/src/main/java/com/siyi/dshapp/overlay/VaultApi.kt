package com.siyi.dshapp.overlay

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast
import com.siyi.dshapp.MainActivity
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * 悬浮窗的 HTTP 薄层（SIYI-OVERLAY-20261205）
 *
 * **这里不写业务逻辑**。所有规则（去重、分类、审核链路）都在
 * /sdcard/思忆集/plugins/siyi-vault.js 里，改那边不用重出 APK。
 *
 * 只调既有接口，不新增服务端契约：
 *   POST /siyi-vault/save        新建笔记（id 服务端生成）
 *   GET  /siyi-vault/inbox-list  候选列表
 */
object VaultApi {
    private const val BASE = "http://127.0.0.1:3180/siyi-vault"
    private val io = Executors.newSingleThreadExecutor()

    /** A1：剪贴板 → source 笔记。Android 15 后台读剪贴板受限，必须由用户点球触发。 */
    fun captureClipboard(ctx: Context) {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = cm.primaryClip?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)?.coerceToText(ctx)?.toString()?.trim().orEmpty()
        if (text.isEmpty()) { toast(ctx, "剪贴板是空的"); return }
        if (text.length < 2) { toast(ctx, "内容太短"); return }

        val title = text.lineSequence().firstOrNull { it.isNotBlank() }
            ?.trim()?.take(40) ?: "速记"
        io.execute {
            val body = JSONObject().apply {
                put("kind", "source")
                put("title", title)
                put("tags", org.json.JSONArray().put("速记").put("悬浮窗"))
                put("folder", "速记")
                put("body", text)
            }
            val r = post("$BASE/save", body)
            toast(ctx, if (r?.optBoolean("ok") == true) "已存为笔记：$title"
                       else "保存失败：${r?.optString("error") ?: "引擎未运行"}")
        }
    }

    /** C3：打开审核。浮层里只做跳转，审核逻辑在 App 内（复用已有 UI 与 S5e 链路）。 */
    fun openReview(ctx: Context) {
        io.execute {
            val n = runCatching {
                get("$BASE/inbox-list")?.optJSONArray("items")?.length() ?: 0
            }.getOrDefault(0)
            toast(ctx, if (n > 0) "有 $n 条待审，正在打开" else "暂无待审候选")
            runCatching {
                ctx.startActivity(
                    Intent(ctx, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        .putExtra("siyi_route", "inbox")
                )
            }
        }
    }

    /**
     * 双击球：截屏+OCR → 存为笔记 → 打开 App 让 AI 分析。
     * 对应官方 DSH 的 sendScreen()（截图进会话输入框）。
     * 我们的会话在 WebView 里，无法直接注入输入框，所以走「笔记 + 打开App」路径：
     * OCR 文本存成 source 笔记，用户在会话里说「分析最新截屏」即可（AI 能读到）。
     */
    fun sendScreenToChat(ctx: Context) {
        toast(ctx, "正在截屏识别…")
        io.execute {
            val r = get("$BASE/screen-capture")
            if (r == null || !r.optBoolean("ok")) {
                toast(ctx, "截屏失败：" + (r?.optString("error") ?: "引擎未运行"))
                return@execute
            }
            val text = r.optString("text", "")
            if (text.isBlank()) { toast(ctx, "屏幕上没识别到文字"); return@execute }
            val body = JSONObject().apply {
                put("kind", "source")
                put("title", "截屏识屏 " + java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.CHINA).format(java.util.Date()))
                put("tags", org.json.JSONArray().put("截屏").put("悬浮窗"))
                put("folder", "速记")
                put("body", "屏幕 OCR 文本（双击悬浮球采集）：\n\n" + text)
            }
            val saved = post("$BASE/save", body)
            if (saved?.optBoolean("ok") == true) {
                toast(ctx, "已存截屏笔记，打开App说「分析最新截屏」")
                runCatching {
                    ctx.startActivity(
                        android.content.Intent(ctx, MainActivity::class.java)
                            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
                            .putExtra("siyi_prompt", "分析我刚存的最新截屏笔记")
                    )
                }
            } else {
                toast(ctx, "保存失败：" + (saved?.optString("error") ?: "未知"))
            }
        }
    }

    /** 读当前屏幕：走后端桥调 device_screen_read（无障碍树）。 */
    fun readScreen(ctx: Context) {
        io.execute {
            val j = get("$BASE/android-status")
            val screen = j?.optJSONObject("permissions")?.optJSONObject("screen")
            if (screen == null) { toast(ctx, "读屏失败：后端无响应"); return@execute }
            if (!screen.optBoolean("accessibilityEnabled", false)) {
                toast(ctx, "需先开启无障碍：设置 → 无障碍 → 思忆集")
                runCatching {
                    ctx.startActivity(
                        android.content.Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)
                            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                }
                return@execute
            }
            toast(ctx, "无障碍已启用，请在会话里说「看看当前屏幕」")
            runCatching {
                ctx.startActivity(
                    android.content.Intent(ctx, MainActivity::class.java)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }
    }

    // ── HTTP（回环，无需鉴权；服务端已有 Host/Origin 闸门）──────────
    private fun post(url: String, json: JSONObject): JSONObject? = runCatching {
        val c = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 8000; readTimeout = 20000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
        }
        OutputStreamWriter(c.outputStream, Charsets.UTF_8).use { it.write(json.toString()) }
        val code = c.responseCode
        val stream = if (code in 200..299) c.inputStream else c.errorStream
        val txt = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: return null
        JSONObject(txt)
    }.getOrNull()

    private fun get(url: String): JSONObject? = runCatching {
        val c = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"; connectTimeout = 5000; readTimeout = 10000
        }
        val code = c.responseCode
        val stream = if (code in 200..299) c.inputStream else c.errorStream
        val txt = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: return null
        JSONObject(txt)
    }.getOrNull()

    private fun toast(ctx: Context, msg: String) {
        android.os.Handler(ctx.mainLooper).post {
            Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()
        }
    }
}
