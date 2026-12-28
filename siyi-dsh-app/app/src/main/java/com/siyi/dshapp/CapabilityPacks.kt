package com.siyi.dshapp

import android.content.Context
import android.os.Environment
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * SIYI-CAPPACK-20261228：构建级能力包（Build-level capability packs）。
 *
 * 目标：让「加一个设备能力」不必再改 Kotlin 重新出包。
 *
 * 能力包是一个 JSON 文件，声明若干工具：
 *   {
 *     "version": 1,
 *     "tools": [
 *       {
 *         "name": "device_egggame_gallery_read",
 *         "group": "apps",
 *         "description": "读取盖世游戏画廊存档",
 *         "risk": "read",            // read/write/sensitive/dangerous
 *         "timeoutMs": 30000,
 *         "inputSchema": {"type":"object","properties":{"path":{"type":"string"}}},
 *         "command": "cat {{path}}"
 *       }
 *     ]
 *   }
 *
 * 执行方式：command 里的 {{name}} 被替换成 shell 单引号转义后的参数值，
 * 再交给 Shizuku（uid 2000）执行 —— 底层原语就是 device_adb_shell。
 * 因此能力包能做的事 = adb shell 能做的事。
 *
 * 加载位置（后者覆盖/追加）：
 *   1. APK assets/capability-packs.json（随构建固化）
 *   2. /sdcard/思忆集/patches/capabilities 目录下的 json 文件（运行时改，升级不丢）
 *
 * 风险等级沿用 plugin-device 的审批：非 read 的工具在 Agent 调用时仍会弹确认框。
 */
object CapabilityPacks {

    @Volatile private var app: Context? = null
    private const val MAX_TOOLS = 200
    private const val TAG = "capability-packs.log"

    private val NAME_RE = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val RISKS = setOf("read", "write", "sensitive", "dangerous")
    private val PLACEHOLDER = Regex("\\{\\{\\s*([A-Za-z0-9_]+)\\s*\\}\\}")

    /** 解析缓存：避免每次工具调用都读盘。key 由来源文件的名字/大小/时间拼成。 */
    @Volatile private var cacheKey: String = ""
    @Volatile private var cacheTools: List<JSONObject> = emptyList()

    fun install(ctx: Context) {
        app = ctx.applicationContext
        cacheKey = ""
    }

    private fun runtimeDir(): File =
        File(Environment.getExternalStorageDirectory(), "思忆集/patches/capabilities")

    private fun readPacks(): List<JSONObject> {
        val out = ArrayList<JSONObject>()
        runCatching {
            val c = app
            if (c != null) {
                c.assets.open("capability-packs.json").use { s ->
                    out.add(JSONObject(String(s.readBytes(), Charsets.UTF_8)))
                }
            }
        }
        runCatching {
            val files = runtimeDir().listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: emptyArray()
            files.sortedBy { it.name }.forEach { f ->
                runCatching { out.add(JSONObject(f.readText())) }
                    .onFailure { AppLog.write(TAG, "解析失败 ${f.name}: ${it.message}") }
            }
        }
        return out
    }

    private fun currentKey(): String {
        val sb = StringBuilder()
        val files = runtimeDir().listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: emptyArray()
        files.sortedBy { it.name }.forEach { sb.append(it.name).append(':').append(it.length()).append(':').append(it.lastModified()).append(';') }
        return sb.toString()
    }

    private fun allTools(): List<JSONObject> {
        val key = currentKey()
        if (key == cacheKey && cacheTools.isNotEmpty()) return cacheTools
        val seen = HashSet<String>()
        val out = ArrayList<JSONObject>()
        for (pack in readPacks()) {
            val arr = pack.optJSONArray("tools") ?: continue
            for (i in 0 until arr.length()) {
                val t = arr.optJSONObject(i) ?: continue
                val name = t.optString("name", "")
                if (!NAME_RE.matches(name) || !seen.add(name)) continue
                out.add(t)
                if (out.size >= MAX_TOOLS) break
            }
            if (out.size >= MAX_TOOLS) break
        }
        cacheKey = key
        cacheTools = out
        return out
    }

    /** 拼进 Capabilities.descriptorList() 的描述符数组。 */
    fun descriptors(): JSONArray {
        val out = JSONArray()
        for (t in allTools()) {
            val schema = t.optJSONObject("inputSchema")
                ?: JSONObject().put("type", "object").put("properties", JSONObject())
            val risk = t.optString("risk", "write").let { if (it in RISKS) it else "write" }
            out.put(JSONObject()
                .put("name", t.optString("name"))
                .put("group", t.optString("group", "packs"))
                .put("description", t.optString("description", "能力包工具"))
                .put("inputSchema", schema)
                .put("risk", risk)
                .put("needsUnlock", false)
                .put("timeoutMs", t.optInt("timeoutMs", 30_000)))
        }
        return out
    }

    private fun find(name: String): JSONObject? = allTools().firstOrNull { it.optString("name") == name }

    private fun quote(s: String): String = "'" + s.replace("'", "'\\''") + "'"

    private fun render(t: JSONObject, args: JSONObject): String {
        val cmd = t.optString("command", "")
        return PLACEHOLDER.replace(cmd) { m ->
            val key = m.groupValues[1]
            quote(args.optString(key, ""))
        }
    }

    /** 命中能力包工具则执行并返回结果 JSON；未命中返回 null。 */
    fun invoke(name: String, args: JSONObject): String? {
        val t = find(name) ?: return null
        val cmd = render(t, args).trim()
        if (cmd.isEmpty()) return JSONObject().put("ok", false).put("error", "能力包工具缺少 command").toString()
        if (!com.siyi.dshapp.screen.SiyiShizukuShell.ready()) {
            return JSONObject().put("ok", false).put("error", "Shizuku 未就绪或未授权")
                .put("needPermission", "shizuku").toString()
        }
        val timeout = args.optLong("timeoutMs", t.optInt("timeoutMs", 30_000).toLong())
        val (code, out) = com.siyi.dshapp.screen.SiyiShizukuShell.exec(cmd, timeout.coerceIn(1_000L, 110_000L))
        return JSONObject()
            .put("ok", code == 0)
            .put("exit", code)
            .put("tool", name)
            .put("output", out.take(64_000))
            .toString()
    }

    /** 供 device_capability_packs 查询：已加载工具、来源文件、Shizuku 状态。 */
    fun statusJson(): String {
        val arr = JSONArray()
        for (t in allTools()) {
            arr.put(JSONObject()
                .put("name", t.optString("name"))
                .put("group", t.optString("group", "packs"))
                .put("risk", t.optString("risk", "write"))
                .put("timeoutMs", t.optInt("timeoutMs", 30_000))
                .put("hasCommand", t.optString("command", "").isNotBlank()))
        }
        val runtimeFiles = runCatching {
            runtimeDir().listFiles { f -> f.isFile && f.name.endsWith(".json") }
                ?.map { it.name }?.sorted() ?: emptyList<String>()
        }.getOrDefault(emptyList<String>())
        val assetAvailable = runCatching {
            var ok = false
            val c = app
            if (c != null) c.assets.open("capability-packs.json").use { ok = true }
            ok
        }.getOrDefault(false)
        val runtimeArr = JSONArray()
        runtimeFiles.forEach { runtimeArr.put(it) }
        return JSONObject()
            .put("ok", true)
            .put("count", arr.length())
            .put("tools", arr)
            .put("sources", JSONObject()
                .put("assets", assetAvailable)
                .put("runtimeDir", runtimeDir().absolutePath)
                .put("runtimeFiles", runtimeArr))
            .put("shizukuReady", runCatching {
                com.siyi.dshapp.screen.SiyiShizukuShell.ready()
            }.getOrDefault(false))
            .toString()
    }
}
