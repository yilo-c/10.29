package com.siyi.dshapp.screen

import rikka.shizuku.Shizuku

/**
 * Shizuku shell 执行器（SIYI-SCREEN-OCR-20261206）
 *
 * 为什么需要它：普通 App 身份跑 screencap 拿不到画面（实测 bytes=0）。
 * Shizuku 以 shell(uid 2000) 身份执行，screencap 才有权限。
 *
 * Shizuku.newProcess 在 13.1.5 里是 private，公开 API 无等价入口，
 * 只能反射调用（与 ShizukuInstaller 同一做法，签名已在 Sources jar 核实）。
 */
object SiyiShizukuShell {

    /** Shizuku 是否就绪且已授权。 */
    fun ready(): Boolean = try {
        Shizuku.pingBinder() &&
            Shizuku.checkSelfPermission() == android.content.pm.PackageManager.PERMISSION_GRANTED
    } catch (e: Throwable) {
        false
    }

    /** 执行 shell 命令，返回 (exitCode, stdout+stderr)。 */
    fun exec(cmd: String, timeoutMs: Long = 30000): Pair<Int, String> {
        if (!ready()) return -1 to "Shizuku 未就绪或未授权"
        return try {
            val m = Shizuku::class.java.getDeclaredMethod(
                "newProcess",
                Array<String>::class.java, Array<String>::class.java, String::class.java
            )
            m.isAccessible = true
            val argv = arrayOf("sh", "-c", cmd)
            val env = arrayOf("PATH=/sbin:/system/sbin:/system/bin:/system/xbin")
            val proc = m.invoke(null, argv, env, "/") as? Process
                ?: return -1 to "newProcess 返回 null"
            val out = StringBuilder()
            val t = Thread {
                runCatching {
                    out.append(proc.inputStream.bufferedReader().readText())
                    out.append(proc.errorStream.bufferedReader().readText())
                }
            }
            t.start()
            val done = proc.waitFor(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
            if (!done) { proc.destroy(); t.join(500); return -1 to "超时" }
            runCatching { proc.waitFor() }  // SIYI-FIX-20261207：确保退出态
            t.join(2000)
            runCatching { proc.exitValue() }.getOrDefault(0) to out.toString()  // 容错：ShizukuRemoteProcess 可能报未退出
        } catch (e: Throwable) {
            -1 to (e.message ?: e.javaClass.simpleName)
        }
    }

    /**
     * 截屏到指定路径（PNG）。
     * 用 screencap -p 直接写文件，避免通过管道传大字节流。
     */
    fun screencap(destPath: String): Pair<Boolean, String> {
        val f = java.io.File(destPath)
        runCatching { if (f.exists()) f.delete() }
        val (code, out) = exec("screencap -p " + quote(destPath), 20000)
        // SIYI-FIX2-20261207：ShizukuRemoteProcess 的 waitFor 可能提前返回，
        // 必须轮询等文件写完且大小稳定。
        var last = 0L
        var stable = 0
        repeat(40) {
            val now = if (f.exists()) f.length() else 0L
            if (now > 1000 && now == last) stable++ else stable = 0
            last = now
            if (stable >= 3) return true to "ok " + now + "B"
            Thread.sleep(150)
        }
        return false to ("exit=$code size=$last " + out).take(200)
    }

    private fun quote(s: String): String = "'" + s.replace("'", "'\\''") + "'"
}
