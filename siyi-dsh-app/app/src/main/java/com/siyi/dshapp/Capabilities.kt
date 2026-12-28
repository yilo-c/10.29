package com.siyi.dshapp

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.StatFs
import android.location.LocationManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.speech.tts.TextToSpeech
import androidx.core.app.NotificationCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 通用设备能力。DeviceBridge 只做分派，具体实现放这里。
 * 每个方法 fun(ctx, args): String；异常由 DeviceBridge 统一包成 invoke_failed。
 *
 * 纯能力直接用系统 API；需要系统界面的能力通过 InteractionHub 发 Intent，
 * 用 CountDownLatch 在后台线程同步等待结果（invoke 仍保持同步返回语义）。
 */
object Capabilities {

    private const val PREF = "siyi_capabilities"

    /**
     * 由 MainActivity 注册：需要在 Activity 上发起的运行时权限申请。
     *
     * 为什么不能直接在工具里申请：READ_CALENDAR / WRITE_CALENDAR 这类
     * 运行时权限必须由 Activity 调 requestPermissions 才会弹系统框，
     * 用 Application context 调不会弹。这里做成回调，
     * 工具线程 post 到主线程，由 Activity 执行真正的申请。
     */
    @Volatile var permissionLauncher: ((String) -> Unit)? = null
    @Volatile private var ttsEngine: TextToSpeech? = null

    /** 工具清单。引擎会把每一项注册成真正的 dsh tool。 */
    @Volatile private var overlayRunning: Boolean = false

    fun descriptorList(): JSONArray {
        val list = JSONArray()
        fun schema(vararg pairs: Pair<String, String>): JSONObject {
            val props = JSONObject()
            for ((k, t) in pairs) props.put(k, JSONObject().put("type", t).put("description", k))
            return JSONObject().put("type", "object").put("properties", props)
        }
        fun add(name: String, group: String, desc: String, s: JSONObject, risk: String = "read", timeoutMs: Int = 30_000) {
            list.put(JSONObject()
                .put("name", name).put("group", group).put("description", desc)
                .put("inputSchema", s).put("risk", risk)
                .put("needsUnlock", false).put("timeoutMs", timeoutMs))
        }
        val empty = JSONObject().put("type", "object").put("properties", JSONObject())

        // 原有 4 个
        add("device_status", "system", "设备状态：电量、充电、内存、型号、系统版本、运行时长。", empty)
        add("device_storage", "files", "共享存储用量。", empty)
        add("device_app_info", "apps", "本应用信息：版本、数据目录、引擎是否运行。", empty)
        add("device_bridge_status", "system", "能力桥状态。", empty)
        // 悬浮窗（SIYI-ANDROID-SETTINGS-20261205）：让设置页能查状态与开关
        add("device_overlay_status", "system", "悬浮窗权限与运行状态。", empty)
        add("device_overlay_start", "system", "开启悬浮球（需已授予显示悬浮窗权限）。", empty, "write")
        add("device_overlay_stop", "system", "关闭悬浮球。", empty, "write")
        add("device_overlay_permission", "system", "拉起系统「显示悬浮窗」授权页。", empty, "write")
        // 屏幕读取与操作（2026-12-06）：读屏 + 模拟手势
        add("device_screen_read", "screen", "读取当前屏幕内容（无障碍文本树，可选 OCR）。", schema("ocr" to "boolean"), "read")
        add("device_screen_tap", "screen", "点击屏幕坐标或节点编号。", schema("x" to "number", "y" to "number", "node" to "string"), "write")
        add("device_screen_swipe", "screen", "滑动屏幕。", schema("x1" to "number", "y1" to "number", "x2" to "number", "y2" to "number", "duration" to "number"), "write")
        add("device_screen_text", "screen", "在当前输入框写入文本。", schema("text" to "string", "replace" to "boolean"), "write")
        add("device_screen_status", "screen", "屏幕能力状态：无障碍服务是否启用、前台包名。", empty)
        add("device_screen_ocr", "screen", "截屏并本地 OCR 识别文字（带坐标，可用 node 编号点击）。需 Shizuku。", empty)
        add("device_gateway_status", "system", "本机网关与各模型渠道的可用性（余额不足/未登录/限流会被分类出来）。", empty)
        // 剪贴板
        add("device_clipboard_get", "clipboard", "读取系统剪贴板文本。", empty)
        add("device_clipboard_set", "clipboard", "写文本到系统剪贴板。", schema("text" to "string"), "write")
        // 通知与反馈
        add("device_notify", "notification", "发本地通知。", schema("title" to "string", "text" to "string", "id" to "number"), "write")
        add("device_vibrate", "feedback", "振动反馈。", schema("ms" to "number"), "write")
        add("device_tts", "feedback", "系统 TTS 朗读。", schema("text" to "string"), "write")
        // 定位
        add("device_location", "sensor", "最近一次已知位置。", empty)
        // 应用与系统
        add("device_app_list", "apps", "已装应用列表，可按 keyword 过滤。", schema("keyword" to "string"))
        add("device_app_launch", "apps", "按包名启动应用。", schema("package" to "string"), "write")
        add("device_installed_check", "apps", "判断包是否安装。", schema("package" to "string"))
        add("device_network", "system", "网络状态：WiFi/蜂窝/飞行模式。", empty)
        add("device_screen_state", "system", "屏幕与锁屏状态。", empty)
        add("device_volume", "system", "读写音量；不传 percent 为读。", schema("stream" to "string", "percent" to "number"))
        add("device_brightness", "system", "读写屏幕亮度；不传 value 为读。", schema("value" to "number"))
        add("device_dnd", "system", "勿扰状态。", empty)
        add("device_flashlight", "system", "手电筒开关。", schema("on" to "boolean"), "write")
        // 配置持久化
        add("device_config_get", "config", "读用户配置；不传 key 返回全部。", schema("key" to "string"))
        add("device_config_set", "config", "写用户配置。", schema("key" to "string", "value" to "string"), "write")
        add("device_config_delete", "config", "删用户配置。", schema("key" to "string"), "write")
        // 文件与插件目录（免 CI 扩展的入口）
        add("device_user_plugins_dir", "config", "返回用户插件目录路径。", empty)
        add("device_read_file", "files", "读 /sdcard/思忆集 下的文本文件。", schema("path" to "string"))
        add("device_write_file", "files", "写文本文件到 /sdcard/思忆集 下。", schema("path" to "string", "text" to "string"), "write")
        add("device_list_files", "files", "列 /sdcard/思忆集 下的文件。", schema("subdir" to "string"))
        // 交互（走 ActivityResult）
        add("device_pick_image", "interaction", "系统相册选图，返回可访问路径。", empty, "sensitive")
        add("device_take_photo", "interaction", "相机拍照，返回路径。", empty, "sensitive")
        add("device_pick_file", "interaction", "系统文件选择器。", schema("mime" to "string"), "sensitive")
        add("device_share_text", "interaction", "分享文本到其他应用。", schema("text" to "string", "title" to "string"), "write")
        add("device_voice_input", "interaction", "系统语音识别，返回文本。", empty, "sensitive")
        // 元能力
        // ── B2 日历（2026-11-17）──────────────────────────────────────
        // 权限是运行时的 READ/WRITE_CALENDAR，设计上不在启动路径申请，
        // 由设置页手动触发，所以这些工具在没授权时会明确回报缺权限。
        // ── B2/B3/B4 授权入口（2026-11-17 补）──────────────────────
        // 这些能力本身实现完整，但用户没法在 App 里点一下授权，
        // 必须自己去系统设置翻。加这个工具让 AI 能主动拉起授权流程。
        add("device_request_permission", "calendar",
            "拉起系统授权界面：calendar（日历运行时权限）/ exact_alarm（精确闹钟）/ usage_stats（使用情况访问）/ shizuku。",
            schema("kind" to "string"), "write")
        add("device_calendar_status", "calendar", "日历读写权限状态。", empty)
        add("device_calendar_list", "calendar", "列出设备上的日历账户，写入事件时需要 calendarId。", empty)
        add("device_calendar_events", "calendar", "查某段时间的系统日历事件。", schema("beginMs" to "number", "endMs" to "number", "limit" to "number"))
        add("device_calendar_add", "calendar", "在系统日历里新建事件。", schema("title" to "string", "beginMs" to "number", "endMs" to "number", "allDay" to "boolean", "location" to "string", "description" to "string", "calendarId" to "number"), "write")
        add("device_calendar_update", "calendar", "修改系统日历事件。", schema("eventId" to "number", "title" to "string", "beginMs" to "number", "endMs" to "number", "location" to "string", "description" to "string"), "write")
        add("device_calendar_delete", "calendar", "删除系统日历事件。", schema("eventId" to "number"), "write")
        // E3 第一档：零权限，发 Intent 让系统日历自己预填，用户点保存
        add("device_calendar_open", "calendar", "打开系统日历新建界面并预填（零权限路径）。", schema("title" to "string", "beginMs" to "number", "endMs" to "number", "allDay" to "boolean", "location" to "string", "description" to "string"), "write")
        // ── B3 精确闹钟 ───────────────────────────────────────────────
        add("device_alarm_status", "alarm", "精确闹钟权限与已登记闹钟状态。", empty)
        add("device_alarm_set", "alarm", "设一个精确闹钟，到点发通知。", schema("triggerAtMs" to "number", "title" to "string", "text" to "string"), "write")
        add("device_alarm_cancel", "alarm", "取消一个已设置的闹钟。", schema("requestCode" to "number"), "write")
        add("device_alarm_list", "alarm", "列出本进程登记的闹钟。", empty)
        // ── B4 使用时长（特殊权限，未授权时降级为只统计本应用）──────
        add("device_usage_status", "usage", "使用情况访问权限状态。", empty)
        add("device_usage_summary", "usage", "统计区间内各应用使用时长，按总时长降序。", schema("beginMs" to "number", "endMs" to "number", "limit" to "number"))
        // ── B5 Shizuku 静默安装 ──────────────────────────────────────
        add("device_shizuku_status", "install", "Shizuku 状态：未安装/未运行/未授权/可用。", empty)
        add("device_install_apk", "install", "用 Shizuku 免点击安装 APK。", schema("path" to "string"), "dangerous")
        // ⚠ extras 必须放进 schema（2026-11-17 实测发现）：
        // intent() 早就支持 extras 了（B1 还专门补了 Long / Double 分支），
        // 但 schema 里只暴露了 action/data/type/package 四个参数，
        // 模型根本没有途径传 extras —— 那段 Long/Double 修复等于死代码。
        // 系统日历预填（beginTime/endTime）就是靠 extras 传毫秒时间戳的，
        // 不暴露这个参数，device_intent 就永远只能「打开日历但什么都不预填」。
        add("device_intent", "meta",
            "发起任意 Intent。extras 用于携带 Intent 附加数据，例如系统日历预填 beginTime/endTime 毫秒时间戳。",
            schema(
                "action" to "string", "data" to "string", "type" to "string",
                "package" to "string", "extras" to "object"
            ).apply {
                getJSONObject("properties").getJSONObject("extras").put(
                    "description",
                    "Intent extras 的 JSON 对象。类型按值自动映射：整数→Int/Long，小数→Double，布尔→Boolean，字符串→String，嵌套对象或数组→JSON 字符串。"
                )
            }, "dangerous")
        add("device_shell", "meta", "执行 shell 命令（白名单前缀）。", schema("cmd" to "string"), "dangerous")
        // SIYI-ADB-20261228：Shizuku shell（uid 2000），等价 adb shell。
        add("device_adb_shell", "meta",
            "用 Shizuku 以 Android shell 用户(uid 2000)执行命令，等价 adb shell。只用于普通 App 做不到的：pm、am、cmd、dumpsys、settings、wm、input、appops、logcat -d，以及 Android/data、Android/obb 下的文件。优先用专用工具（file_*、setting_put、wifi_toggle、app_*）。从 / 用 /system/bin/sh 执行，无 root、无终端；不会结束的命令在超时后终止。返回退出码与 stdout+stderr（最多 64000 字符）。",
            schema("cmd" to "string", "timeoutMs" to "number"), "dangerous", 120_000)
        add("device_app_data", "files",
            "读/写任意应用私有数据目录（Android/data、Android/obb 或 /data/data/<pkg>）。需 Shizuku。",
            schema("path" to "string", "op" to "string", "content" to "string", "maxBytes" to "number"), "dangerous", 60_000)
        add("device_setting_put", "system",
            "改系统设置：settings put <namespace> <key> <value>。需 Shizuku。",
            schema("namespace" to "string", "key" to "string", "value" to "string"), "write", 30_000)
        add("device_wifi_toggle", "system", "开关 Wi-Fi。需 Shizuku。", schema("on" to "boolean"), "write", 30_000)
        add("device_sms_read", "comms", "读短信（最近 N 条，可按地址过滤）。需 Shizuku 读 content provider。",
            schema("limit" to "number", "address" to "string"), "sensitive", 30_000)
        add("device_screenshot", "meta", "截屏保存到 /sdcard/思忆集/app/。", empty, "dangerous")
        add("device_capability_packs", "meta", "列出已加载的构建级能力包工具及其来源。", empty)
        // SIYI-CAPPACK-20261228：构建级能力包（assets + /sdcard/思忆集/patches/capabilities/*.json）
        val packs = CapabilityPacks.descriptors()
        for (i in 0 until packs.length()) list.put(packs.get(i))
        return list
    }

    /** 返回 null 表示这个工具由 DeviceBridge 自己处理（原有 4 个）。 */
    fun invoke(ctx: Context, tool: String, args: JSONObject): String? = when (tool) {
        "device_clipboard_get" -> clipboardGet(ctx)
        "device_clipboard_set" -> clipboardSet(ctx, args.optString("text"))
        "device_notify" -> notify(ctx, args.optString("title"), args.optString("text"), args.optInt("id", 1))
        "device_vibrate" -> vibrate(ctx, args.optInt("ms", 200))
        "device_tts" -> tts(ctx, args.optString("text"))
        "device_location" -> location(ctx)
        "device_app_list" -> appList(ctx, args.optString("keyword"))
        "device_app_launch" -> appLaunch(ctx, args.optString("package"))
        "device_installed_check" -> installedCheck(ctx, args.optString("package"))
        "device_network" -> network(ctx)
        "device_screen_state" -> screenState(ctx)
        "device_volume" -> volume(ctx, args.optString("stream", "music"), args.optInt("percent", -1))
        "device_brightness" -> brightness(ctx, args.optInt("value", -1))
        "device_dnd" -> dnd(ctx)
        "device_flashlight" -> flashlight(ctx, args.optBoolean("on", false))
        "device_config_get" -> configGet(ctx, args.optString("key", ""))
        "device_config_set" -> configSet(ctx, args.optString("key"), args.optString("value"))
        "device_config_delete" -> configDelete(ctx, args.optString("key"))
        "device_user_plugins_dir" -> userPluginsDir(ctx)
        "device_read_file" -> readFile(ctx, args.optString("path"))
        "device_write_file" -> writeFile(ctx, args.optString("path"), args.optString("text"))
        "device_list_files" -> listFiles(ctx, args.optString("subdir", ""))
        // ── B2 日历 ──────────────────────────────────────────────────
        "device_request_permission" -> requestPermission(ctx, args.optString("kind"))
        "device_calendar_status" -> CalendarCapability.status(ctx)
        "device_calendar_list" -> CalendarCapability.listCalendars(ctx)
        "device_calendar_events" -> CalendarCapability.listEvents(
            ctx,
            args.optLong("beginMs", 0L),
            args.optLong("endMs", 0L),
            args.optInt("limit", 100))
        "device_calendar_add" -> CalendarCapability.insertEvent(
            ctx,
            args.optString("title"),
            args.optLong("beginMs", 0L),
            args.optLong("endMs", 0L),
            args.optBoolean("allDay", false),
            args.optString("location"),
            args.optString("description"),
            args.optLong("calendarId", 0L))
        "device_calendar_update" -> CalendarCapability.updateEvent(
            ctx,
            args.optLong("eventId", 0L),
            args.optString("title"),
            args.optLong("beginMs", 0L),
            args.optLong("endMs", 0L),
            args.optString("location"),
            args.optString("description"))
        "device_calendar_delete" -> CalendarCapability.deleteEvent(ctx, args.optLong("eventId", 0L))
        "device_calendar_open" -> CalendarCapability.openEventEditor(
            ctx,
            args.optString("title"),
            args.optLong("beginMs", 0L),
            args.optLong("endMs", 0L),
            args.optBoolean("allDay", false),
            args.optString("location"),
            args.optString("description"))
        // ── B3 精确闹钟 ──────────────────────────────────────────────
        "device_alarm_status" -> AlarmCapability.status(ctx)
        "device_alarm_set" -> AlarmCapability.set(
            ctx,
            args.optLong("triggerAtMs", 0L),
            args.optString("title"),
            args.optString("text"))
        "device_alarm_cancel" -> AlarmCapability.cancel(ctx, args.optInt("requestCode", 0))
        "device_alarm_list" -> AlarmCapability.list()
        // ── B4 使用时长 ──────────────────────────────────────────────
        "device_usage_status" -> UsageCapability.status(ctx)
        "device_usage_summary" -> UsageCapability.summary(
            ctx,
            args.optLong("beginMs", 0L),
            args.optLong("endMs", 0L),
            args.optInt("limit", 30))
        // ── B5 Shizuku 安装 ──────────────────────────────────────────
        "device_shizuku_status" -> ShizukuInstaller.status(ctx)
        "device_install_apk" -> ShizukuInstaller.install(ctx, args.optString("path"))
        "device_intent" -> intent(ctx, args)
        "device_shell" -> shell(ctx, args.optString("cmd"))
        // SIYI-ADB-20261228：Shizuku shell 及配套能力（实现在 ShizukuTools.kt）
        "device_adb_shell" -> ShizukuTools.adbShell(args)
        "device_app_data" -> ShizukuTools.appData(args)
        "device_setting_put" -> ShizukuTools.settingPut(args)
        "device_wifi_toggle" -> ShizukuTools.wifiToggle(args)
        "device_sms_read" -> ShizukuTools.smsRead(args)
        "device_screenshot" -> screenshot(ctx)
        "device_pick_image" -> pickOrCapture(ctx, "image/*", false)
        "device_pick_file" -> pickOrCapture(ctx, args.optString("mime", "*/*"), false)
        "device_take_photo" -> pickOrCapture(ctx, "image/*", true)
        "device_share_text" -> shareText(ctx, args.optString("text"), args.optString("title"))
        "device_voice_input" -> voiceInput(ctx)
        // 这 4 个原本实现在 DeviceBridge 里，清单却在 Capabilities 里 ——
        // 同一份能力分裂在两个文件里维护。现在统一到 Capabilities。
        "device_status" -> deviceStatus(ctx)
        "device_storage" -> storageStatus(ctx)
        "device_app_info" -> appInfo(ctx)
        "device_bridge_status" -> bridgeStatus(ctx)
        "device_overlay_status" -> overlayStatus(ctx)
        "device_overlay_start" -> overlayStart(ctx)
        "device_overlay_stop" -> overlayStop(ctx)
        "device_overlay_permission" -> overlayPermission(ctx)
        "device_screen_read" -> screenRead(ctx, args)
        "device_screen_tap" -> screenTap(ctx, args)
        "device_screen_swipe" -> screenSwipe(ctx, args)
        "device_screen_text" -> screenText(ctx, args)
        "device_screen_status" -> screenStatus(ctx)
        "device_screen_ocr" -> screenOcr(ctx)
        "device_gateway_status" -> gatewayStatus()
        "device_capability_packs" -> CapabilityPacks.statusJson()
        else -> CapabilityPacks.invoke(tool, args)
    }

    // ── 剪贴板 ──
    private fun clipboardGet(ctx: Context): String {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = cm.primaryClip
        val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).text?.toString() ?: "" else ""
        return JSONObject().put("text", text).toString(2)
    }
    private fun clipboardSet(ctx: Context, text: String): String {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("siyi", text))
        return JSONObject().put("ok", true).put("length", text.length).toString(2)
    }

    // ── 通知 ──
    private fun notify(ctx: Context, title: String, text: String, id: Int): String {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(NotificationChannel("siyi_cap", "思忆集能力", NotificationManager.IMPORTANCE_DEFAULT))
        }
        val pi = PendingIntent.getActivity(ctx, id,
            Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0))
        nm.notify(id, NotificationCompat.Builder(ctx, "siyi_cap")
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title.ifEmpty { "思忆集" }).setContentText(text)
            .setContentIntent(pi).setAutoCancel(true).build())
        return JSONObject().put("ok", true).put("id", id).toString(2)
    }

    // ── 振动 ──
    private fun vibrate(ctx: Context, ms: Int): String {
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
        } else {
            @Suppress("DEPRECATION") ctx.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            v.vibrate(VibrationEffect.createOneShot(ms.toLong(), VibrationEffect.DEFAULT_AMPLITUDE))
        } else { @Suppress("DEPRECATION") v.vibrate(ms.toLong()) }
        return JSONObject().put("ok", true).put("ms", ms).toString(2)
    }

    // ── TTS ──
    private fun tts(ctx: Context, text: String): String {
        var e = ttsEngine
        if (e == null) { e = TextToSpeech(ctx) { }; ttsEngine = e }
        e.language = Locale.getDefault()
        @Suppress("DEPRECATION") e.speak(text, TextToSpeech.QUEUE_FLUSH, null)
        return JSONObject().put("ok", true).put("chars", text.length).toString(2)
    }

    // ── 定位 ──
    private fun location(ctx: Context): String {
        val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val out = JSONObject().put("available", false)
        for (p in listOf("gps", "network", "passive")) {
            runCatching {
                @Suppress("MissingPermission") val l = lm.getLastKnownLocation(p)
                if (l != null) {
                    out.put("available", true).put("provider", p).put("lat", l.latitude)
                        .put("lng", l.longitude).put("accuracy", l.accuracy).put("time", l.time)
                    return out.toString(2)
                }
            }
        }
        return out.toString(2)
    }

    // ── 应用 ──
    private fun appList(ctx: Context, keyword: String): String {
        val pm = ctx.packageManager
        val arr = JSONArray()
        @Suppress("DEPRECATION")
        for (pi in pm.getInstalledPackages(PackageManager.GET_META_DATA)) {
            val label = pi.applicationInfo?.loadLabel(pm)?.toString() ?: pi.packageName
            if (keyword.isNotEmpty() && !label.contains(keyword, true) && !pi.packageName.contains(keyword, true)) continue
            arr.put(JSONObject().put("package", pi.packageName).put("label", label).put("version", pi.versionName ?: "?"))
        }
        return JSONObject().put("count", arr.length()).put("apps", arr).toString(2)
    }
    private fun appLaunch(ctx: Context, pkg: String): String {
        val i = ctx.packageManager.getLaunchIntentForPackage(pkg)
            ?: throw IllegalArgumentException("找不到可启动 Activity: $pkg")
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(i)
        return JSONObject().put("ok", true).put("package", pkg).toString(2)
    }
    private fun installedCheck(ctx: Context, pkg: String): String {
        val ok = runCatching { ctx.packageManager.getPackageInfo(pkg, 0) }.isSuccess
        return JSONObject().put("package", pkg).put("installed", ok).toString(2)
    }

    // ── 系统状态 ──
    private fun network(ctx: Context): String {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
        val caps = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            cm.getNetworkCapabilities(cm.activeNetwork) } else null
        val wifi = caps?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) == true
        val cell = caps?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) == true
        val airplane = Settings.Global.getInt(ctx.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) == 1
        return JSONObject().put("wifi", wifi).put("cellular", cell).put("airplane", airplane).toString(2)
    }
    private fun screenState(ctx: Context): String {
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        val km = ctx.getSystemService(Context.KEYGUARD_SERVICE) as android.app.KeyguardManager
        return JSONObject().put("interactive", pm.isInteractive).put("locked", km.isKeyguardLocked).toString(2)
    }
    private fun volume(ctx: Context, stream: String, percent: Int): String {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val st = when (stream) {
            "ring" -> AudioManager.STREAM_RING; "alarm" -> AudioManager.STREAM_ALARM
            "notification" -> AudioManager.STREAM_NOTIFICATION; "call" -> AudioManager.STREAM_VOICE_CALL
            else -> AudioManager.STREAM_MUSIC }
        if (percent in 0..100) am.setStreamVolume(st, am.getStreamMaxVolume(st) * percent / 100, 0)
        val cur = am.getStreamVolume(st); val max = am.getStreamMaxVolume(st)
        return JSONObject().put("stream", stream).put("current", cur).put("max", max)
            .put("percent", if (max > 0) cur * 100 / max else 0).toString(2)
    }
    private fun brightness(ctx: Context, value: Int): String {
        if (value in 0..255) {
            if (!Settings.System.canWrite(ctx)) return JSONObject().put("ok", false)
                .put("error", "无 WRITE_SETTINGS 权限").toString(2)
            Settings.System.putInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS, value)
        }
        val cur = runCatching { Settings.System.getInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS) }.getOrDefault(-1)
        return JSONObject().put("value", cur).toString(2)
    }
    private fun dnd(ctx: Context): String {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return JSONObject().put("filter", nm.currentInterruptionFilter).toString(2)
    }
    private fun flashlight(ctx: Context, on: Boolean): String {
        return JSONObject().put("ok", false)
            .put("error", "手电筒需 CameraManager.setTorchMode，请用 device_intent 打开相机应用")
            .put("requested", on).toString(2)
    }

    // ── 配置持久化 ──
    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
    private fun configGet(ctx: Context, key: String): String {
        val p = prefs(ctx)
        if (key.isEmpty()) {
            val o = JSONObject()
            for ((k, v) in p.all) o.put(k, v?.toString() ?: "")
            return o.toString(2)
        }
        return JSONObject().put("key", key).put("value", p.getString(key, null) ?: JSONObject.NULL).toString(2)
    }
    private fun configSet(ctx: Context, key: String, value: String): String {
        if (key.isEmpty()) throw IllegalArgumentException("key 不能为空")
        prefs(ctx).edit().putString(key, value).apply()
        return JSONObject().put("ok", true).put("key", key).toString(2)
    }
    private fun configDelete(ctx: Context, key: String): String {
        prefs(ctx).edit().remove(key).apply()
        return JSONObject().put("ok", true).toString(2)
    }

    // ── 用户插件目录与文件（路径限定在 /sdcard/思忆集）──
    fun pluginsDir(): File = File(Environment.getExternalStorageDirectory(), "思忆集/plugins")
    private fun userPluginsDir(ctx: Context): String {
        val d = pluginsDir()
        if (!d.exists()) d.mkdirs()
        return JSONObject().put("dir", d.absolutePath).put("exists", d.isDirectory)
            .put("files", d.list()?.size ?: 0).toString(2)
    }
    private fun safeBase(): File = File(Environment.getExternalStorageDirectory(), "思忆集")
    private fun resolvePath(path: String): File {
        val base = safeBase().canonicalPath
        val f = File(path).canonicalFile
        if (!f.path.startsWith(base)) throw SecurityException("路径必须在 /sdcard/思忆集 下: $path")
        return f
    }
    private fun readFile(ctx: Context, path: String): String {
        val f = resolvePath(path)
        if (!f.isFile) throw IllegalArgumentException("不是文件: $path")
        return JSONObject().put("path", f.path).put("text", f.readText()).put("bytes", f.length()).toString(2)
    }
    private fun writeFile(ctx: Context, path: String, text: String): String {
        val f = resolvePath(path)
        f.parentFile?.mkdirs(); f.writeText(text)
        return JSONObject().put("ok", true).put("path", f.path).put("bytes", f.length()).toString(2)
    }
    private fun listFiles(ctx: Context, subdir: String): String {
        val base = if (subdir.isEmpty()) safeBase() else resolvePath(safeBase().path + "/" + subdir)
        val arr = JSONArray()
        base.listFiles()?.forEach { f ->
            arr.put(JSONObject().put("name", f.name).put("dir", f.isDirectory).put("bytes", f.length()))
        }
        return JSONObject().put("dir", base.path).put("items", arr).toString(2)
    }

    // ── 元能力 ──
    /**
     * B2/B3/B4 的授权入口。
     *
     * 这四个能力的实现本身都在（CalendarCapability / AlarmCapability /
     * UsageCapability / ShizukuInstaller），缺的只是「用户能在 App 里点一下」。
     * 之前的状况：AI 只能回一句「请去系统设置里打开」，用户要自己翻三层菜单，
     * 很多人找不到就以为功能坏了。
     *
     * 各种权限的申请方式不同，这里按类型分流：
     *   calendar    运行时权限，必须由 Activity 弹框 → 走 permissionLauncher
     *   exact_alarm 特殊权限，只能跳系统设置页 → ACTION_REQUEST_SCHEDULE_EXACT_ALARM
     *   usage_stats 特殊权限，只能跳系统设置页 → ACTION_USAGE_ACCESS_SETTINGS
     *   shizuku     走 Shizuku 自己的授权流程 → ShizukuInstaller.requestPermission
     */
    private fun requestPermission(ctx: Context, kind: String): String {
        val k = kind.lowercase().trim()
        val out = JSONObject().put("ok", true).put("kind", k.ifEmpty { "all" })
        when (k) {
            "calendar" -> {
                val l = permissionLauncher
                    ?: return out.put("ok", false)
                        .put("error", "界面未就绪：App 还没完成初始化").toString(2)
                // 必须主线程，requestPermissions 只能在主线程调
                android.os.Handler(android.os.Looper.getMainLooper()).post { runCatching { l("calendar") } }
                out.put("action", "已弹出日历权限申请")
                    .put("then", "在系统弹框里点「允许」，之后 device_calendar_* 就能用了")
            }
            "exact_alarm" -> {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                    out.put("action", "系统版本低于 Android 12，精确闹钟不需要单独授权")
                } else {
                    val can = runCatching { AlarmCapability.canExact(ctx) }.getOrDefault(true)
                    if (can) {
                        out.put("action", "已具备精确闹钟权限，无需授权")
                    } else {
                        val i = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                            .setData(Uri.parse("package:" + ctx.packageName))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        val r = runCatching { ctx.startActivity(i) }
                        if (r.isSuccess) out.put("action", "已打开系统设置，请允许本应用设置闹钟")
                        else return out.put("ok", false).put("error", "打开设置失败: " + (r.exceptionOrNull()?.message ?: "")).toString(2)
                    }
                }
            }
            "usage_stats" -> {
                val i = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                val r = runCatching { ctx.startActivity(i) }
                if (r.isSuccess) out.put("action", "已打开「使用情况访问」设置，请找到本应用并开启")
                else return out.put("ok", false).put("error", "打开设置失败: " + (r.exceptionOrNull()?.message ?: "")).toString(2)
            }
            "shizuku" -> {
                val detail = ShizukuInstaller.requestPermission(ctx)
                out.put("detail", detail)
            }
            else -> {
                out.put("hint", "kind 取值：calendar / exact_alarm / usage_stats / shizuku")
                    .put("calendar", JSONObject(CalendarCapability.status(ctx)))
                    .put("exactAlarm", JSONObject(AlarmCapability.status(ctx)))
                    .put("usageStats", JSONObject(UsageCapability.status(ctx)))
                    .put("shizuku", JSONObject(ShizukuInstaller.status(ctx)))
            }
        }
        return out.toString(2)
    }
    private fun intent(ctx: Context, args: JSONObject): String {
        val action = args.optString("action")
        if (action.isEmpty()) throw IllegalArgumentException("action 不能为空")
        val i = Intent(action)
        args.optString("data").takeIf { it.isNotEmpty() }?.let { i.data = Uri.parse(it) }
        args.optString("type").takeIf { it.isNotEmpty() }?.let { i.type = it }
        args.optString("package").takeIf { it.isNotEmpty() }?.let { i.setPackage(it) }
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ex = args.optJSONObject("extras")
        if (ex != null) {
            val it = ex.keys()
            while (it.hasNext()) {
                val k = it.next()
                when (val v = ex.get(k)) {
                    is String -> i.putExtra(k, v)
                    is Int -> i.putExtra(k, v)
                    is Boolean -> i.putExtra(k, v)
                    // ── B1：补 Long 与 Double（2026-11-17）──
                    // 系统日历要的 beginTime / endTime 是毫秒时间戳，
                    // CalendarContract.EXTRA_EVENT_BEGIN_TIME 是 Long，
                    // 只支持 String/Int/Boolean 时这类 extras 会被静默丢弃 ——
                    // Intent 照发，但系统日历拿不到时间，表现为「打开了日历却没预填」。
                    // 注意 org.json 的数字类型判断顺序：先 Long 再 Double，
                    // 因为 getLong 对整数值和浮点值都能成功，getDouble 同理，
                    // 但只有 getLong 在值带小数时会抛，所以用 optLong 之外的方式
                    // 通过类型判断更稳妥：JSON 里整数解析成 Integer 或 Long，
                    // 带小数解析成 Double，这里靠 is Long / is Double 分支区分。
                    is Long -> i.putExtra(k, v)
                    is Double -> i.putExtra(k, v)
                    is JSONObject -> i.putExtra(k, v.toString())
                    is JSONArray -> i.putExtra(k, v.toString())
                }
            }
        }
        ctx.startActivity(i)
        return JSONObject().put("ok", true).put("action", action).toString(2)
    }
    private fun shell(ctx: Context, cmd: String): String {
        if (cmd.isBlank()) throw IllegalArgumentException("cmd 不能为空")
        // 白名单前缀：保持沙箱边界，避免任意命令执行
        val allowed = listOf("ls ", "cat ", "echo ", "pwd", "date", "uptime", "uname", "getprop ",
            "dumpsys ", "pm ", "am ", "wm ", "settings ", "screencap ", "input ")
        if (!allowed.any { cmd.startsWith(it) || cmd == it.trim() }) {
            return JSONObject().put("ok", false).put("error", "命令不在白名单: " + cmd.take(40)).toString(2)
        }
        val p = Runtime.getRuntime().exec(arrayOf("/system/bin/sh", "-c", cmd))
        val out = p.inputStream.bufferedReader().readText()
        val err = p.errorStream.bufferedReader().readText()
        val code = runCatching { p.waitFor() }.getOrDefault(-1)
        return JSONObject().put("exit", code).put("stdout", out.take(20000)).put("stderr", err.take(4000)).toString(2)
    }
    private fun screenshot(ctx: Context): String {
        val dir = File(safeBase(), "app"); if (!dir.exists()) dir.mkdirs()
        val f = File(dir, "screenshot-" + System.currentTimeMillis() + ".png")
        val p = Runtime.getRuntime().exec(arrayOf("/system/bin/sh", "-c", "screencap -p " + f.absolutePath))
        val code = runCatching { p.waitFor() }.getOrDefault(-1)
        return JSONObject().put("exit", code).put("path", f.absolutePath)
            .put("bytes", if (f.exists()) f.length() else 0).toString(2)
    }

    // ── 交互类：通过 InteractionHub 发 Intent，同步等待结果 ──
    private fun awaitInteraction(ctx: Context, kind: String, arg: String): String {
        val latch = CountDownLatch(1)
        val holder = arrayOf<String?>(null)
        InteractionHub.request(kind, arg) { result ->
            holder[0] = result
            latch.countDown()
        }
        if (!latch.await(120, TimeUnit.SECONDS)) {
            InteractionHub.cancel()
            throw IllegalStateException("交互超时（120s），用户未完成选择")
        }
        return holder[0] ?: JSONObject().put("ok", false).put("error", "用户取消").toString(2)
    }
    private fun pickOrCapture(ctx: Context, mime: String, capture: Boolean): String =
        awaitInteraction(ctx, if (capture) "take_photo" else "pick", mime)
    private fun shareText(ctx: Context, text: String, title: String): String {
        val i = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, text)
            .putExtra(Intent.EXTRA_SUBJECT, title).setType("text/plain")
        val chooser = Intent.createChooser(i, title.ifEmpty { "分享" }).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(chooser)
        return JSONObject().put("ok", true).put("chars", text.length).toString(2)
    }
    private fun voiceInput(ctx: Context): String = awaitInteraction(ctx, "voice", "")

    // ── 系统概览（原本实现在 DeviceBridge，这里统一收口）────────────────────
    // ── 悬浮窗控制（SIYI-ANDROID-SETTINGS-20261205）─────────────────
    // 只提供开关与状态，业务逻辑仍在 plugins 下的 JS，改逻辑不用重出 APK。
    private fun overlayStatus(ctx: Context): String {
        val granted = com.siyi.dshapp.overlay.OverlayService.canDraw(ctx)
        return JSONObject()
            .put("ok", true)
            .put("granted", granted)
            .put("running", overlayRunning)
            .put("hint", if (!granted) "需在 设置 → 应用 → 思忆集 → 显示悬浮窗 中开启（HyperOS 另有独立开关）" else null)
            .toString()
    }

    private fun overlayStart(ctx: Context): String {
        if (!com.siyi.dshapp.overlay.OverlayService.canDraw(ctx)) {
            return JSONObject().put("ok", false).put("granted", false)
                .put("error", "未授予显示悬浮窗权限").toString()
        }
        com.siyi.dshapp.overlay.OverlayService.start(ctx)
        overlayRunning = true
        return JSONObject().put("ok", true).put("running", true).toString()
    }

    private fun overlayStop(ctx: Context): String {
        com.siyi.dshapp.overlay.OverlayService.stop(ctx)
        overlayRunning = false
        return JSONObject().put("ok", true).put("running", false).toString()
    }

    private fun overlayPermission(ctx: Context): String = try {
        ctx.startActivity(
            android.content.Intent(
                android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                android.net.Uri.parse("package:" + ctx.packageName)
            ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        JSONObject().put("ok", true).put("opened", true).toString()
    } catch (t: Throwable) {
        JSONObject().put("ok", false).put("error", t.message ?: "无法打开授权页").toString()
    }
    // ── 屏幕读取与操作（SIYI-SCREEN-20261206）─────────────────
    // 只做「取内容」与「执行手势」，AI 分析在 plugins 侧的 JS 里做。
    /**
     * 截屏 + 本地 OCR（SIYI-SCREEN-OCR-20261206）
     * 普通 App 身份 screencap 拿不到画面（实测 bytes=0），必须走 Shizuku。
     * ML Kit 中文模型本地跑，不花 token。输出 [t1] 文本 @x,y，可喂给 screen_tap。
     */
    private fun screenOcr(ctx: Context): String {
        if (!com.siyi.dshapp.screen.SiyiShizukuShell.ready()) {
            return JSONObject().put("ok", false)
                .put("error", "Shizuku 未就绪或未授权，无法截屏")
                .put("needPermission", "shizuku").toString()
        }
        val dir = File(safeBase(), "app"); if (!dir.exists()) dir.mkdirs()
        val png = File(dir, "ocr-" + System.currentTimeMillis() + ".png")
        val shot = com.siyi.dshapp.screen.SiyiShizukuShell.screencap(png.absolutePath)
        if (!shot.first) {
            return JSONObject().put("ok", false).put("error", "截屏失败: " + shot.second).toString()
        }
        return try {
            val bmp = android.graphics.BitmapFactory.decodeFile(png.absolutePath)
            if (bmp == null) {
                JSONObject().put("ok", false).put("error", "解码截图失败").toString()
            } else {
                val lines = kotlinx.coroutines.runBlocking { com.siyi.dshapp.screen.SiyiOcr.read(bmp) }
                bmp.recycle()
                JSONObject()
                    .put("ok", true)
                    .put("lines", lines.size)
                    .put("text", com.siyi.dshapp.screen.renderOcrLines(lines))
                    .put("hint", "用 device_screen_tap 的 node=t<n> 点击对应文字")
                    .toString()
            }
        } catch (e: Throwable) {
            JSONObject().put("ok", false)
                .put("error", "OCR 失败: " + (e.message ?: e.javaClass.simpleName)).toString()
        } finally {
            runCatching { png.delete() }
        }
    }
    private fun screenStatus(ctx: Context): String {
        val svc = com.siyi.dshapp.screen.SiyiAccessibilityService.instance
        return JSONObject()
            .put("ok", true)
            .put("accessibilityEnabled", svc != null)
            .put("package", svc?.packageOn())
            .put("hint", if (svc == null) "需在 设置 → 无障碍 → 已安装的应用 → 思忆集 中开启" else null)
            .toString()
    }

    private fun screenRead(ctx: Context, args: JSONObject): String {
        val svc = com.siyi.dshapp.screen.SiyiAccessibilityService.instance
            ?: return JSONObject().put("ok", false)
                .put("error", "无障碍服务未启用，请到 设置 → 无障碍 → 思忆集 开启")
                .put("needPermission", "accessibility").toString()
        val frame = svc.snapshot()
        val wantOcr = args.optBoolean("ocr", false) ||
            frame.readableCount < com.siyi.dshapp.screen.OCR_SPARSE_THRESHOLD
        val out = JSONObject()
            .put("ok", true)
            .put("package", frame.packageName)
            .put("readableCount", frame.readableCount)
            .put("elements", frame.elements.size)
            .put("text", frame.render())
        if (wantOcr) {
            // OCR 走独立的异步接口 device_screen_ocr（内部用 Shizuku 截图 + ML Kit）。
            // 这里只标注需要，不阻塞读屏。
            out.put("ocrHint", "需要 OCR 时调用 device_screen_ocr")
            if (frame.readableCount < com.siyi.dshapp.screen.OCR_SPARSE_THRESHOLD) {
                out.put("sparse", true)
            }
        }
        return out.toString()
    }

    private fun screenTap(ctx: Context, args: JSONObject): String {
        val svc = com.siyi.dshapp.screen.SiyiAccessibilityService.instance
            ?: return JSONObject().put("ok", false).put("error", "无障碍服务未启用").toString()
        val nodeId = args.optString("node", "")
        if (nodeId.isNotBlank()) {
            val frame = svc.snapshot()
            val idx = frame.indexOf(nodeId)
            if (idx == null) return JSONObject().put("ok", false)
                .put("error", "节点不存在: " + nodeId)
                .put("hint", "编号会随界面变化失效，请重新读屏").toString()
            val el = frame.elements[idx]
            val ok = svc.tap(el.x.toFloat(), el.y.toFloat())
            return JSONObject().put("ok", ok).put("node", nodeId).toString()
        }
        val x = args.optDouble("x", -1.0)
        val y = args.optDouble("y", -1.0)
        if (x < 0 || y < 0) return JSONObject().put("ok", false)
            .put("error", "需要 x/y 坐标或 node 编号").toString()
        val ok = svc.tap(x.toFloat(), y.toFloat())
        return JSONObject().put("ok", ok).put("x", x).put("y", y).toString()
    }

    private fun screenSwipe(ctx: Context, args: JSONObject): String {
        val svc = com.siyi.dshapp.screen.SiyiAccessibilityService.instance
            ?: return JSONObject().put("ok", false).put("error", "无障碍服务未启用").toString()
        val x1 = args.optDouble("x1", 0.0); val y1 = args.optDouble("y1", 0.0)
        val x2 = args.optDouble("x2", 0.0); val y2 = args.optDouble("y2", 0.0)
        val dur = args.optLong("duration", 300L)
        val ok = svc.swipe(x1.toFloat(), y1.toFloat(), x2.toFloat(), y2.toFloat(), dur)
        return JSONObject().put("ok", ok).toString()
    }

    private fun screenText(ctx: Context, args: JSONObject): String {
        val svc = com.siyi.dshapp.screen.SiyiAccessibilityService.instance
            ?: return JSONObject().put("ok", false).put("error", "无障碍服务未启用").toString()
        val text = args.optString("text", "")
        if (text.isEmpty()) return JSONObject().put("ok", false).put("error", "缺 text").toString()
        val ok = svc.commitText(text, args.optBoolean("replace", false))
        return JSONObject().put("ok", ok).toString()
    }
    private fun deviceStatus(ctx: Context): String {
        val bm = ctx.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val level = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        val charging = bm?.isCharging ?: false
        val act = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val mem = ActivityManager.MemoryInfo().also { act?.getMemoryInfo(it) }
        return JSONObject()
            .put("battery_percent", level)
            .put("charging", charging)
            .put("model", Build.MODEL)
            .put("manufacturer", Build.MANUFACTURER)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("uptime_ms", android.os.SystemClock.uptimeMillis())
            .put("avail_mem_mb", mem.availMem / 1048576)
            .put("low_memory", mem.lowMemory)
            .toString(2)
    }

    private fun storageStatus(ctx: Context): String {
        val dir = android.os.Environment.getExternalStorageDirectory()
        val st = StatFs(dir.path)
        val total = st.totalBytes
        val free = st.availableBytes
        return JSONObject()
            .put("path", dir.path)
            .put("total_mb", total / 1048576)
            .put("free_mb", free / 1048576)
            .put("used_percent", if (total > 0) ((total - free) * 100 / total) else 0)
            .toString(2)
    }

    private fun appInfo(ctx: Context): String {
        val pm = ctx.packageManager
        val pi = pm.getPackageInfo(ctx.packageName, 0)
        return JSONObject()
            .put("package", ctx.packageName)
            .put("version", pi.versionName ?: "?")
            .put("data_dir", ctx.filesDir.path)
            .put("engine_running", EngineController.isRunning())
            .toString(2)
    }

    /**
     * 本机网关与渠道状态。
     *
     * 之前网关欠费、掉登录，App 完全不知道，用户只能看到「模型报错」。
     * 这个工具把真实状态分类出来，AI 能自己判断该换哪个模型、还是告诉用户去充值。
     */
    private fun gatewayStatus(): String {
        val r = GatewayStatus.probe()
        return JSONObject()
            .put("gateway_up", r.gatewayUp)
            .put("gateway_port", GatewayStatus.GATEWAY_PORT)
            .put("usable_models", org.json.JSONArray(r.usable))
            .put("channels", org.json.JSONArray().apply {
                for (c in r.channels) {
                    put(JSONObject()
                        .put("model", c.model)
                        .put("ok", c.ok)
                        .put("reason", c.reason)
                        .put("detail", c.detail))
                }
            })
            .toString(2)
    }

    /** 桥接状态由 DeviceBridge 提供（它才知道 socket 的情况）。 */
    private fun bridgeStatus(ctx: Context): String = DeviceBridge.statusJson()
}
