package com.siyi.dshapp

import android.content.Context
import org.json.JSONObject
import java.io.File

/**
 * 升级后自动恢复（SIYI-RESTORE-20261205）
 *
 * 背景：App 更新时 EngineInstaller 用 APK 里的 engine.zip / web-profile.zip
 * 整体重写 node_modules，导致四类定制被覆盖：
 *   1. purge 的 52 处行为补丁（引擎侧 .dshpurge.bak 从 54 变 0）
 *   2. 模型偏好 channel-pack/state.json（disabledModels / providerOrder 被清空）
 *   3. 只装在 node_modules 而没进 patches 的第三方插件
 *   4. 版本豁免记录
 *
 * PatchOverlay 已能重放 patches/{engine,profile}，所以 2/3 只要把文件放进
 * 持久化源就自动解决。本模块补上 PatchOverlay 管不到的部分：
 *   - purge 需要「执行 apply」而不是拷文件 → 这里检测并调 CLI
 *   - 用户偏好备份/恢复 → 走 /sdcard 的持久化副本
 *
 * 设计原则：只做恢复，不改业务逻辑；失败不阻塞启动。
 */
object PostInstallRestore {

    private val SDCARD = File("/sdcard/思忆集")
    private val RESTORE_DIR = File(SDCARD, "restore")
    private val PURGE_STATE = File("/data/data/com.siyi.dshapp/files/dsh-home/dsh-purge/applied.json")

    /** 在 PatchOverlay.apply 之后调用。返回给 boot.log 的摘要。 */
    fun run(ctx: Context): String {
        val sb = StringBuilder()
        runCatching { restoreUserPrefs(ctx, sb) }
            .onFailure { sb.append("偏好恢复异常:${it.message}; ") }
        runCatching { checkPurge(ctx, sb) }
            .onFailure { sb.append("purge检查异常:${it.message}; ") }
        return sb.toString().ifEmpty { "无需恢复" }
    }

    /**
     * 用户偏好（模型禁用列表 / 渠道排序 / 版本豁免）备份与恢复。
     *
     * 策略：/sdcard/思忆集/restore/ 下的副本是「用户意图」的真源。
     *   - 若 live 文件有内容而副本为空/更旧 → 备份（保住用户新配置）
     *   - 若 live 被清空而副本有内容 → 恢复（升级覆盖后的自愈）
     */
    private fun restoreUserPrefs(ctx: Context, sb: StringBuilder) {
        val home = File(ctx.filesDir, "dsh-home")
        val pairs = listOf(
            File(home, "channel-pack/state.json") to File(RESTORE_DIR, "channel-state.json"),
            File(home, "channel-pack/permanent-locks.json") to File(RESTORE_DIR, "permanent-locks.json"),
        )
        if (!RESTORE_DIR.isDirectory) RESTORE_DIR.mkdirs()
        for ((live, backup) in pairs) {
            if (!live.exists()) continue
            val liveTxt = runCatching { live.readText() }.getOrDefault("")
            val bakTxt = if (backup.exists()) runCatching { backup.readText() }.getOrDefault("") else ""
            val liveRich = richness(liveTxt)
            val bakRich = richness(bakTxt)
            when {
                // live 被清空、备份有内容 → 恢复
                liveRich == 0 && bakRich > 0 -> {
                    runCatching {
                        live.writeText(bakTxt)
                        sb.append("已恢复${live.name}($bakRich 项); ")
                    }.onFailure { sb.append("恢复${live.name}失败; ") }
                }
                // live 更丰富 → 更新备份
                liveRich > bakRich -> {
                    runCatching {
                        backup.writeText(liveTxt)
                        sb.append("已备份${live.name}($liveRich 项); ")
                    }
                }
            }
        }
    }

    /**  richness：禁用模型数 + 排序数 + 锁数，用来判断哪份更"有内容"。 */
    private fun richness(txt: String): Int {
        if (txt.isBlank()) return 0
        return runCatching {
            val j = JSONObject(txt)
            var n = 0
            j.optJSONObject("disabledModels")?.let { n += it.length() }
            j.optJSONArray("disabledModels")?.let { n += it.length() }
            j.optJSONArray("providerOrder")?.let { n += it.length() }
            j.optJSONObject("locks")?.let { n += it.length() }
            n
        }.getOrDefault(0)
    }

    /**
     * purge 检测：applied.json 声称已应用，但引擎侧 .dshpurge.bak 为 0
     * → 说明引擎被换过，52 处定制已失效。
     *
     * 这里只检测并记录 + 发通知，不自动执行 apply：
     * purge 会改 52 处引擎源码，属于重操作，应由用户确认（设置页有一键入口）。
     */
    private fun checkPurge(ctx: Context, sb: StringBuilder) {
        val core = PatchOverlay.coreVersion(ctx)
        if (!core.startsWith("0.2.")) {
            sb.append("purge自动恢复跳过(内核" + core + "非0.2.x); ")
            AppLog.write("boot.log", "purge 自动恢复跳过：内核 " + core + " 不在 dsh-purge-community@1.7.26 兼容范围(<0.3.0)")
            return
        }
        val state = File(ctx.filesDir, "dsh-home/dsh-purge/applied.json")
        if (!state.exists()) return
        val claimed = runCatching { JSONObject(state.readText()) }.getOrNull() ?: return
        val engineNm = File(EnginePaths.engineRoot(ctx), "node_modules/@deepseek-ai")
        if (!engineNm.isDirectory) return
        var baks = 0
        engineNm.walkTopDown().forEach { if (it.isFile && it.name.contains(".dshpurge.bak")) baks++ }
        if (baks == 0) {
            // SIYI-AUTO-PURGE-20261208：升级覆盖后自动恢复（用户已授权）。失败才通知降级。
            sb.append("purge被覆盖，自动恢复中; ")
            val ok = runCatching { autoApplyPurge(ctx) }.getOrDefault(false)
            if (ok) {
                var n2 = 0
                engineNm.walkTopDown().forEach { if (it.isFile && it.name.contains(".dshpurge.bak")) n2++ }
                sb.append("purge已自动恢复(" + n2 + " 处); ")
                AppLog.write("boot.log", "purge 定制已自动恢复 (" + n2 + " 处)")
            } else {
                sb.append("purge自动恢复失败; ")
                AppLog.write("boot.log", "purge 自动恢复失败，需手动重新应用")
                runCatching { notifyPurgeLost(ctx) }
            }
        } else {
            sb.append("purge正常(" + baks + " 处); ")
        }
    }

    /** 自动执行 dsh-purge --apply。node=APK native lib，CLI 在 web profile。超时60s，失败不阻塞。 */
    private fun autoApplyPurge(ctx: Context): Boolean {
        val node = File(ctx.applicationInfo.nativeLibraryDir, "libdshnode.so")
        val cli = File(EnginePaths.webProfile(ctx), "node_modules/dsh-purge-community/bin/dsh-purge.js")
        val base = File(EnginePaths.engineRoot(ctx), "node_modules/@deepseek-ai")
        if (!node.exists() || !cli.exists() || !base.isDirectory) return false
        return try {
            val pb = ProcessBuilder(node.absolutePath, cli.absolutePath, "--apply")
            pb.environment()["DSH_BASE"] = base.absolutePath
            pb.directory(EnginePaths.dshHome(ctx))
            pb.redirectErrorStream(true)
            val proc = pb.start()
            val out = StringBuilder()
            val t = Thread { runCatching { out.append(proc.inputStream.bufferedReader().readText()) } }
            t.start()
            val done = proc.waitFor(60, java.util.concurrent.TimeUnit.SECONDS)
            if (!done) { proc.destroyForcibly(); t.join(500); return false }
            t.join(2000)
            AppLog.write("boot.log", "purge apply exit=" + proc.exitValue() + " " + out.toString().takeLast(200))
            proc.exitValue() == 0
        } catch (e: Throwable) {
            AppLog.write("boot.log", "purge apply 异常: " + e.message)
            false
        }
    }

    private fun notifyPurgeLost(ctx: Context) {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
        val chId = "siyi_restore"
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            if (nm.getNotificationChannel(chId) == null) {
                nm.createNotificationChannel(
                    android.app.NotificationChannel(chId, "升级恢复提醒", android.app.NotificationManager.IMPORTANCE_DEFAULT)
                )
            }
        }
        val open = android.app.PendingIntent.getActivity(
            ctx, 90,
            android.content.Intent(ctx, MainActivity::class.java).putExtra("siyi_route", "android-settings"),
            android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
        )
        val b = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O)
            android.app.Notification.Builder(ctx, chId) else android.app.Notification.Builder(ctx)
        nm.notify(9001, b.setContentTitle("AI 定制已失效")
            .setContentText("升级覆盖了 purge 补丁，点这里去设置重新应用")
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build())
    }
}
