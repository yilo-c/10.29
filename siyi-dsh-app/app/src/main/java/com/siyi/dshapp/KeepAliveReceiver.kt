package com.siyi.dshapp

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log

/**
 * SIYI-KEEPALIVE-20261215：AlarmManager 唤醒接收器。
 * 仅持有短暂 WakeLock、拉起 EngineService（内部走 EngineController.ensureRunning），
 * 再排下一次闹钟；不携带规则、不改 schedule、不碰会话。
 */
class KeepAliveReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != EngineKeepAlive.ACTION_KEEPALIVE) return
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "siyi:keepalive")
        try {
            wl.setReferenceCounted(false)
            wl.acquire(2 * 60 * 1000L)
        } catch (_: Exception) {}
        try {
            val i = Intent(ctx, EngineService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
            Log.i("SiyiKeepAlive", "wake -> EngineService")
        } catch (e: Exception) {
            Log.w("SiyiKeepAlive", "start service failed: " + e.message)
            try { Thread { EngineController.ensureRunning(ctx) }.start() } catch (_: Exception) {}
        }
        runCatching { EngineKeepAlive.arm(ctx) }
        Handler(Looper.getMainLooper()).postDelayed({
            runCatching { if (wl.isHeld) wl.release() }
        }, 60_000L)
    }
}
