package com.siyi.dshapp

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.time.Instant

/**
 * SIYI-KEEPALIVE-20261215：无状态引擎保活/精确唤醒。
 *
 * 只读 dsh-home/storages/schedule.json 的最近到期时间 + 15 分钟心跳，设 AlarmManager
 * 精确唤醒；不存规则、不改 schedule、不选会话。真正拉起/复用引擎仍交给
 * EngineService -> EngineController.ensureRunning（唯一启动入口）。
 * Android 12+ 无精确闹钟权限时降级为 setAndAllowWhileIdle。
 */
object EngineKeepAlive {
    const val ACTION_KEEPALIVE = "com.siyi.dshapp.action.KEEPALIVE"
    private const val REQUEST_CODE = 7421
    private const val HEARTBEAT_MS = 15 * 60 * 1000L
    private const val MIN_DELAY_MS = 10 * 1000L
    private const val SCHEDULE_FILE_REL = "dsh-home/storages/schedule.json"

    fun arm(ctx: Context) {
        try {
            val now = System.currentTimeMillis()
            val nextTask = nextScheduledAt(ctx)
            val triggerAt = minOf(nextTask ?: Long.MAX_VALUE, now + HEARTBEAT_MS).coerceAtLeast(now + MIN_DELAY_MS)
            val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val pi = pendingIntent(ctx)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            } else {
                try {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                } catch (e: SecurityException) {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                }
            }
            Log.i("SiyiKeepAlive", "armed at " + Instant.ofEpochMilli(triggerAt))
        } catch (e: Exception) {
            Log.w("SiyiKeepAlive", "arm failed: " + e.message)
        }
    }

    /** 用户显式「停止引擎」时取消保活闹钟，避免心跳把引擎重新拉起。 */
    fun cancel(ctx: Context) {
        try {
            val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.cancel(pendingIntent(ctx))
            Log.i("SiyiKeepAlive", "cancelled by user")
        } catch (e: Exception) {
            Log.w("SiyiKeepAlive", "cancel failed: " + e.message)
        }
    }

    private fun pendingIntent(ctx: Context): PendingIntent {
        val i = Intent(ctx, KeepAliveReceiver::class.java).setAction(ACTION_KEEPALIVE)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(ctx, REQUEST_CODE, i, flags)
    }

    /** 只读 schedule.json，取最近一个 active 且 scheduledAt 在未来的时间。 */
    private fun nextScheduledAt(ctx: Context): Long? {
        try {
            val f = File(ctx.filesDir, SCHEDULE_FILE_REL)
            if (!f.exists()) return null
            val root = JSONObject(f.readText())
            val tasks = root.optJSONObject("tables")?.optJSONObject("tasks") ?: return null
            val now = System.currentTimeMillis()
            var best: Long? = null
            val it = tasks.keys()
            while (it.hasNext()) {
                val task = tasks.optJSONObject(it.next()) ?: continue
                if (task.optString("status", "active") != "active") continue
                val rec = task.optJSONObject("record") ?: continue
                val sa = rec.optString("scheduledAt", "")
                if (sa.isEmpty()) continue
                val ms = try { Instant.parse(sa).toEpochMilli() } catch (e: Exception) { continue }
                if (ms > now && ms < (best ?: Long.MAX_VALUE)) best = ms
            }
            return best
        } catch (e: Exception) {
            Log.w("SiyiKeepAlive", "read schedule failed: " + e.message)
            return null
        }
    }
}
