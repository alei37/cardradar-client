package cc.cardradar.mobile

import android.Manifest
import android.content.Context
import android.os.Build
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkRequest
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 后台心愿单降价提醒桥（JS 侧名称：`PriceWatchBridge`）。
 *
 * 契约与 `apps/mobile/src/bridge/native.ts` 逐字对齐：
 * - `syncWatchConfig({ enabled, intervalMinutes, webhookFormat, webhookUrl, cloudUrl, wishlist, etag })`
 *   → `{ scheduled, intervalMinutes }`
 * - `requestNotificationPermission()` → `{ granted, message }`
 * - `runCheckNow({ cloudUrl, wishlist })` → `{ checked, hits, message }`
 * - `testWebhook({ webhookFormat, webhookUrl })` → `{ ok, message }`（原生直接发包，零 CORS）
 * - `getStatus()` → `{ scheduled, lastRunAt, nextRunAt, notificationsEnabled }`
 *
 * JS 层会把云端快照地址、精简心愿单与 ETag 一并注入 WorkManager 的 SharedPreferences，
 * 保证后台周期检查与前台工作台看到的是同一份数据。
 */
@CapacitorPlugin(
    name = "PriceWatchBridge",
    permissions = [
        Permission(
            alias = "notifications",
            strings = [Manifest.permission.POST_NOTIFICATIONS],
        ),
    ],
)
class PriceWatchPlugin : Plugin() {

    private val workerExecutor = Executors.newSingleThreadExecutor()

    override fun load() {
        PriceWatchWorker.ensureNotificationChannel(context)
    }

    override fun handleOnDestroy() {
        workerExecutor.shutdown()
    }

    /** 同步提醒配置并重新排期 WorkManager 周期任务。 */
    @PluginMethod
    fun syncWatchConfig(call: PluginCall) {
        // 默认不静默开启后台任务：只有 JS 明确传 enabled=true 才排期。
        val enabled = call.getBoolean("enabled", false) ?: false
        val requestedInterval = call.getInt("intervalMinutes", PriceWatchWorker.DEFAULT_INTERVAL_MINUTES)
            ?: PriceWatchWorker.DEFAULT_INTERVAL_MINUTES
        val intervalMinutes = PriceWatchWorker.clampInterval(requestedInterval)
        val webhookFormat = normalizeWebhookFormat(call.getString("webhookFormat"))
        val webhookUrl = call.getString("webhookUrl")?.trim().orEmpty()
        val cloudUrl = (call.getString("cloudUrl") ?: call.getString("snapshotUrl"))?.trim().orEmpty()
        val wishlistArray = call.getArray("wishlist")
        val wishlistString = call.getString("wishlist")
        val etag = call.getString("etag")
        val appContext = context

        // 地址校验会触发 DNS 解析，SharedPreferences 写入与 WorkManager 调度也统一放到后台线程，
        // 避免主线程阻塞导致 ANR；结果再切回 UI 线程回传。
        workerExecutor.execute {
            try {
                val preferences = PriceWatchWorker.prefs(appContext)
                val edit = preferences.edit()
                    .putBoolean(PriceWatchWorker.KEY_ENABLED, enabled)
                    .putInt(PriceWatchWorker.KEY_INTERVAL_MINUTES, intervalMinutes)
                    .putString(PriceWatchWorker.KEY_WEBHOOK_FORMAT, webhookFormat)

                var message: String?
                if (webhookUrl.isEmpty()) {
                    edit.putString(PriceWatchWorker.KEY_WEBHOOK_URL, "")
                    message = if (enabled) "后台检查已排期，未配置 Webhook" else "后台检查已关闭"
                } else if (PriceWatchWorker.isSafeWebhookUrl(webhookUrl)) {
                    edit.putString(PriceWatchWorker.KEY_WEBHOOK_URL, webhookUrl)
                    message = null
                } else {
                    // 不安全地址一律不落盘：只允许 https 公网地址，绝不向私网 / 明文地址推送。
                    edit.putString(PriceWatchWorker.KEY_WEBHOOK_URL, "")
                    message = "Webhook 地址不是合法的 https 公网地址，已忽略"
                }

                if (cloudUrl.isNotEmpty()) {
                    // 与 Webhook 同口径：非法 / 明文 / 内网地址一律不落盘，Worker 会回退到默认云端地址。
                    if (PriceWatchWorker.isSafeWebhookUrl(cloudUrl)) {
                        edit.putString(PriceWatchWorker.KEY_CLOUD_URL, cloudUrl)
                    } else {
                        edit.remove(PriceWatchWorker.KEY_CLOUD_URL)
                        message = message?.let { "$it；云端快照地址不是合法的 https 公网地址，已忽略" }
                            ?: "云端快照地址不是合法的 https 公网地址，已忽略"
                    }
                }
                if (wishlistArray != null) {
                    edit.putString(PriceWatchWorker.KEY_WISHLIST, wishlistArray.toString())
                } else {
                    wishlistString?.trim()?.takeIf { it.startsWith("[") }?.let {
                        edit.putString(PriceWatchWorker.KEY_WISHLIST, it)
                    }
                }
                etag?.trim()?.takeIf { it.isNotEmpty() }?.let {
                    edit.putString(PriceWatchWorker.KEY_ETAG, it)
                }
                edit.apply()

                if (enabled) {
                    schedulePeriodicWork(intervalMinutes, appContext)
                } else {
                    WorkManager.getInstance(appContext).cancelUniqueWork(PriceWatchWorker.UNIQUE_WORK_NAME)
                }

                val payload = JSObject()
                payload.put("scheduled", enabled)
                payload.put("intervalMinutes", intervalMinutes)
                if (message != null) payload.put("message", message)
                resolveOnUiThread(call, payload)
            } catch (error: Exception) {
                rejectOnUiThread(call, "同步后台提醒失败：${error.message}", error)
            }
        }
    }

    /** Android 13+ 运行时通知权限；低版本直接返回系统通知开关状态。 */
    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            val granted = PriceWatchWorker.notificationsEnabled(context)
            val payload = JSObject()
            payload.put("granted", granted)
            payload.put(
                "message",
                if (granted) "通知已开启，降价命中时会收到系统提醒" else "系统通知被关闭，请在系统设置里允许 CardRadar 通知",
            )
            return call.resolve(payload)
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            PriceWatchWorker.ensureNotificationChannel(context)
            val payload = JSObject()
            payload.put("granted", true)
            payload.put("message", "通知权限已授予")
            return call.resolve(payload)
        }
        requestPermissionForAlias("notifications", call, "notificationsCallback")
    }

    @PermissionCallback
    fun notificationsCallback(call: PluginCall) {
        val granted = getPermissionState("notifications") == PermissionState.GRANTED
        if (granted) PriceWatchWorker.ensureNotificationChannel(context)
        val payload = JSObject()
        payload.put("granted", granted)
        payload.put(
            "message",
            if (granted) "通知权限已授予，降价命中时会收到系统提醒" else "未授予通知权限，后台命中只记录不弹窗",
        )
        call.resolve(payload)
    }

    /** 立即执行一次检查（前台手动触发），结果直接回传给 JS。 */
    @PluginMethod
    fun runCheckNow(call: PluginCall) {
        val cloudUrl = (call.getString("cloudUrl") ?: call.getString("snapshotUrl"))?.trim().orEmpty()
        val wishlistArray = call.getArray("wishlist")
        val appContext = context
        workerExecutor.execute {
            try {
                // 地址校验会触发 DNS 解析，必须留在后台线程。
                if (cloudUrl.isNotEmpty() && PriceWatchWorker.isSafeWebhookUrl(cloudUrl)) {
                    PriceWatchWorker.prefs(appContext).edit()
                        .putString(PriceWatchWorker.KEY_CLOUD_URL, cloudUrl)
                        .apply()
                }
                if (wishlistArray != null) {
                    PriceWatchWorker.prefs(appContext).edit()
                        .putString(PriceWatchWorker.KEY_WISHLIST, wishlistArray.toString())
                        .apply()
                }
                // 手动检查必须绕过 KEY_ENABLED：即使未开启周期任务，用户点「立即检查」也要真实查价。
                val outcome = PriceWatchWorker.runCheck(appContext, manual = true)
                val payload = JSObject()
                payload.put("checked", outcome.checked)
                payload.put("hits", outcome.hits)
                payload.put("message", outcome.message)
                resolveOnUiThread(call, payload)
            } catch (error: Exception) {
                val payload = JSObject()
                payload.put("checked", 0)
                payload.put("hits", 0)
                payload.put("message", "立即检查失败：${error.message ?: error.javaClass.simpleName}")
                resolveOnUiThread(call, payload)
            }
        }
    }

    /**
     * 测试 Webhook：把发包动作放到原生后台线程，彻底绕开 WebView 的 CORS 限制。
     * 仅允许合法 https 公网地址，复用 Worker 的脱敏载荷。
     */
    @PluginMethod
    fun testWebhook(call: PluginCall) {
        val format = normalizeWebhookFormat(call.getString("webhookFormat"))
        val url = call.getString("webhookUrl")?.trim().orEmpty()
        val appContext = context
        workerExecutor.execute {
            val result = try {
                PriceWatchWorker.sendTestWebhook(appContext, format, url)
            } catch (error: Exception) {
                Pair(false, "测试推送失败：${error.message ?: error.javaClass.simpleName}")
            }
            val payload = JSObject()
            payload.put("ok", result.first)
            payload.put("message", result.second)
            resolveOnUiThread(call, payload)
        }
    }

    /** 读取排期状态：是否在排队、上次 / 下次检查时间、通知开关。 */
    @PluginMethod
    fun getStatus(call: PluginCall) {
        val appContext = context
        workerExecutor.execute {
            var scheduled = false
            var nextRunAt: String? = null
            try {
                val infos: List<WorkInfo> = WorkManager.getInstance(appContext)
                    .getWorkInfosForUniqueWork(PriceWatchWorker.UNIQUE_WORK_NAME)
                    .get(10, TimeUnit.SECONDS)
                for (info in infos) {
                    if (info.state == WorkInfo.State.ENQUEUED || info.state == WorkInfo.State.RUNNING) {
                        scheduled = true
                        val next = info.nextScheduleTimeMillis
                        // WorkManager 用 Long.MAX_VALUE 表示「没有下一次排期」，必须过滤掉。
                        if (next in 1L until Long.MAX_VALUE) {
                            val formatted = PriceWatchWorker.isoFromEpochMillis(next)
                            if (nextRunAt == null || formatted < nextRunAt!!) nextRunAt = formatted
                        }
                    }
                }
            } catch (error: Exception) {
                scheduled = false
            }
            val preferences = PriceWatchWorker.prefs(appContext)
            val lastRunAt = preferences.getString(PriceWatchWorker.KEY_LAST_RUN_AT, null)
            val lastMessage = preferences.getString(PriceWatchWorker.KEY_LAST_MESSAGE, null)
            val payload = JSObject()
            payload.put("scheduled", scheduled)
            payload.put("lastRunAt", lastRunAt ?: JSONObject.NULL)
            payload.put("nextRunAt", nextRunAt ?: JSONObject.NULL)
            payload.put("notificationsEnabled", PriceWatchWorker.notificationsEnabled(appContext))
            if (!lastMessage.isNullOrEmpty()) payload.put("message", lastMessage)
            resolveOnUiThread(call, payload)
        }
    }

    private fun normalizeWebhookFormat(raw: String?): String {
        val value = raw?.trim()?.lowercase().orEmpty()
        return when (value) {
            "bark", "feishu", "dingtalk" -> value
            else -> "generic"
        }
    }

    private fun schedulePeriodicWork(intervalMinutes: Int, appContext: Context) {
        val request = PeriodicWorkRequestBuilder<PriceWatchWorker>(intervalMinutes.toLong(), TimeUnit.MINUTES)
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build(),
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, WorkRequest.MIN_BACKOFF_MILLIS, TimeUnit.MILLISECONDS)
            .addTag(PriceWatchWorker.WORK_TAG)
            .build()
        WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
            PriceWatchWorker.UNIQUE_WORK_NAME,
            ExistingPeriodicWorkPolicy.UPDATE,
            request,
        )
    }

    private fun resolveOnUiThread(call: PluginCall, payload: JSObject) {
        val activity = activity
        if (activity != null) {
            activity.runOnUiThread { call.resolve(payload) }
        } else {
            call.resolve(payload)
        }
    }

    private fun rejectOnUiThread(call: PluginCall, message: String, error: Exception) {
        val activity = activity
        if (activity != null) {
            activity.runOnUiThread { call.reject(message, error) }
        } else {
            call.reject(message, error)
        }
    }
}
