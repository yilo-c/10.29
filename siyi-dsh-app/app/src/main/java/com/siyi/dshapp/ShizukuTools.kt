package com.siyi.dshapp

import com.siyi.dshapp.screen.SiyiShizukuShell
import org.json.JSONObject

/**
 * SIYI-ADB-20261228：Shizuku（uid 2000）底层能力。
 *
 * 社区 DSH 的 adb_shell 之所以好用，是因为它直接以 Android shell 身份执行命令，
 * 能碰 pm/am/cmd/dumpsys/settings/wm/input/appops/logcat 以及 Android/data、
 * Android/obb 下的文件 —— 这些是普通 App uid 做不到的。
 *
 * 这里不重复实现进程调用：SiyiShizukuShell.exec() 早就用 Shizuku.newProcess
 * 跑通了（screencap 一直在用），本文件只做三件事：
 *   1. 把 exec 包成 device_adb_shell 工具
 *   2. 基于它提供 app_data / setting_put / wifi_toggle / sms_read 四个常用封装
 *   3. 统一返回 JSON（ok / exit / output），超时与错误信息对模型可读
 *
 * 内核解耦：本文件只依赖 App 层的 SiyiShizukuShell，不碰 engine.zip 里的任何包。
 */
object ShizukuTools {

    private const val MAX_OUT = 64_000

    private fun quote(s: String): String = "'" + s.replace("'", "'\\''") + "'"

    private fun notReady(): String = JSONObject()
        .put("ok", false)
        .put("error", "Shizuku 未就绪或未授权")
        .put("needPermission", "shizuku")
        .toString()

    private fun run(cmd: String, timeoutMs: Long): Pair<Int, String> =
        SiyiShizukuShell.exec(cmd, timeoutMs.coerceIn(1_000L, 110_000L))

    // ── device_adb_shell：通用底层原语 ─────────────────────────────
    fun adbShell(args: JSONObject): String {
        val cmd = args.optString("cmd", "").trim()
        if (cmd.isEmpty()) return JSONObject().put("ok", false).put("error", "cmd 不能为空").toString()
        if (!SiyiShizukuShell.ready()) return notReady()
        val timeout = args.optLong("timeoutMs", 30_000L)
        val (code, out) = run(cmd, timeout)
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("output", out.take(MAX_OUT))
            .toString()
    }

    // ── device_app_data：任意应用私有目录读写 ──────────────────────
    private val ALLOWED_PREFIXES = listOf(
        "/sdcard/", "/storage/emulated/", "/data/data/", "/data/user/0/", "/data/local/tmp/"
    )

    fun appData(args: JSONObject): String {
        val path = args.optString("path", "").trim()
        if (path.isEmpty() || !path.startsWith("/")) {
            return JSONObject().put("ok", false).put("error", "path 必须是绝对路径").toString()
        }
        if (path.contains("..")) {
            return JSONObject().put("ok", false).put("error", "path 不允许包含 ..").toString()
        }
        if (ALLOWED_PREFIXES.none { path.startsWith(it) }) {
            return JSONObject().put("ok", false).put("error", "path 不在允许范围（/sdcard、/storage/emulated、/data/data、/data/user/0、/data/local/tmp）").toString()
        }
        if (!SiyiShizukuShell.ready()) return notReady()
        val op = args.optString("op", "read").lowercase()
        val timeout = args.optLong("timeoutMs", 30_000L)
        val q = quote(path)
        val cmd = when (op) {
            "read" -> {
                val max = args.optInt("maxBytes", 256 * 1024).coerceIn(1, 4 * 1024 * 1024)
                "head -c $max $q 2>&1"
            }
            "list" -> "ls -la $q 2>&1"
            "stat" -> "stat -c '%s %a %u %g' $q 2>&1"
            "write" -> {
                val content = args.optString("content", "")
                val b64 = android.util.Base64.encodeToString(
                    content.toByteArray(Charsets.UTF_8), android.util.Base64.NO_WRAP
                )
                "printf '%s' '$b64' | base64 -d > $q 2>&1 && echo ok"
            }
            else -> return JSONObject().put("ok", false).put("error", "op 只支持 read/write/list/stat").toString()
        }
        val (code, out) = run(cmd, timeout)
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("op", op)
            .put("path", path)
            .put("output", out.take(MAX_OUT))
            .toString()
    }

    // ── device_setting_put ─────────────────────────────────────────
    fun settingPut(args: JSONObject): String {
        val ns = args.optString("namespace", "system").ifEmpty { "system" }
        val key = args.optString("key", "")
        val value = args.optString("value", "")
        if (key.isEmpty()) return JSONObject().put("ok", false).put("error", "key 不能为空").toString()
        if (ns !in listOf("system", "secure", "global")) {
            return JSONObject().put("ok", false).put("error", "namespace 只支持 system/secure/global").toString()
        }
        if (!SiyiShizukuShell.ready()) return notReady()
        val (code, out) = run("settings put $ns ${quote(key)} ${quote(value)} 2>&1", 15_000L)
        val (_, check) = run("settings get $ns ${quote(key)} 2>&1", 10_000L)
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("namespace", ns).put("key", key).put("value", value)
            .put("readback", check.trim())
            .put("output", out.take(4000))
            .toString()
    }

    // ── device_wifi_toggle ─────────────────────────────────────────
    fun wifiToggle(args: JSONObject): String {
        val on = args.optBoolean("on", false)
        if (!SiyiShizukuShell.ready()) return notReady()
        val (code, out) = run("svc wifi " + (if (on) "enable" else "disable") + " 2>&1", 15_000L)
        val (_, state) = run("settings get global wifi_on 2>&1", 10_000L)
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("on", on)
            .put("wifi_on", state.trim())
            .put("output", out.take(4000))
            .toString()
    }

    // ── device_sms_read ────────────────────────────────────────────
    fun smsRead(args: JSONObject): String {
        if (!SiyiShizukuShell.ready()) return notReady()
        val limit = args.optInt("limit", 20).coerceIn(1, 200)
        val address = args.optString("address", "")
        val where = if (address.isNotEmpty()) {
            " --where " + quote("address=" + quote(address))
        } else ""
        val (code, out) = run(
            "content query --uri content://sms --projection date,address,body --sort \"date DESC\"$where 2>&1",
            30_000L
        )
        val lines = out.lines()
        val body = if (lines.size > limit + 1) lines.take(limit + 1).joinToString("\n") else out
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("limit", limit)
            .put("output", body.take(MAX_OUT))
            .toString()
    }
}
