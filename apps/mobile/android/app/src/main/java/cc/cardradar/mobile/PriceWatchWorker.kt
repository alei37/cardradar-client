package cc.cardradar.mobile

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 后台心愿单降价检查（WorkManager，零额外网络库）。
 *
 * 数据流：
 * 1. 从 `SharedPreferences` 读心愿单、ETag、云端地址与当日已通知记录；
 * 2. `GET <cloudUrl>/api/snapshot`（带 `If-None-Match`，15 秒超时），304 直接成功返回；
 * 3. 解析 `games` / `observations`，**严格执行 48 小时报价时效上限**，取各游戏最低有效价；
 * 4. 与心愿单 `targetPrice` 比对，按 `slug + YYYY-MM-DD` 去重后发系统高优先级通知；
 * 5. 可选 Webhook（只允许合法 https 公网地址）推送脱敏 JSON，绝不携带 Cookie / Token。
 */
class PriceWatchWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {

    /** 一次检查的结果，供通知栏与插件回传统一消费。 */
    data class Outcome(val checked: Int, val hits: Int, val message: String)

    /** 心愿单条目（与 `MobileWishlistItem` 对齐的最小子集）。 */
    data class WishItem(val slug: String, val targetPrice: Double, val titleZh: String?)

    /** 一条命中记录（脱敏后只含价格与标题）。 */
    data class Hit(
        val slug: String,
        val titleZh: String,
        val price: Double,
        val targetPrice: Double,
        val date: String,
        val hitAt: String,
    )

    companion object {
        const val PREFS_NAME = "cardradar_price_watch"

        const val KEY_ENABLED = "enabled"
        const val KEY_INTERVAL_MINUTES = "intervalMinutes"
        const val KEY_WEBHOOK_FORMAT = "webhookFormat"
        const val KEY_WEBHOOK_URL = "webhookUrl"
        const val KEY_CLOUD_URL = "cloudUrl"
        const val KEY_WISHLIST = "wishlist"
        const val KEY_ETAG = "snapshotEtag"
        const val KEY_LAST_RUN_AT = "lastRunAt"
        const val KEY_LAST_HITS = "lastHits"
        const val KEY_LAST_MESSAGE = "lastMessage"
        const val KEY_NOTIFIED_DATE = "notifiedDate"
        const val KEY_NOTIFIED_SLUGS = "notifiedSlugs"

        const val UNIQUE_WORK_NAME = "cardradar_price_watch"
        const val WORK_TAG = "cardradar_price_watch"

        const val CHANNEL_ID = "cardradar_price_alerts"
        const val CHANNEL_NAME = "心愿单降价提醒"

        /** 报价时效上限：超过 48 小时的观测不再参与比价。 */
        const val FRESH_WINDOW_MS = 48L * 3600L * 1000L

        const val MIN_INTERVAL_MINUTES = 15
        const val MAX_INTERVAL_MINUTES = 1440
        const val DEFAULT_INTERVAL_MINUTES = 180

        /** 默认云端快照地址；`KEY_CLOUD_URL` 为空时回退到它（与 JS 侧 `DEFAULT_CLOUD_URL` 一致）。 */
        const val DEFAULT_CLOUD_URL = "https://cardradar.cc"

        private const val HTTP_TIMEOUT_MS = 15_000
        private const val SNAPSHOT_PATH = "/api/snapshot"
        private const val MAX_REDIRECTS = 3

        private val SUPPORTED_WEBHOOK_FORMATS = setOf("generic", "bark", "feishu", "dingtalk")

        private val REDIRECT_STATUSES = setOf(301, 302, 303, 307, 308)

        fun prefs(context: Context): SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        fun clampInterval(minutes: Int): Int = minutes.coerceIn(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)

        /** 拼接快照地址：cloudUrl 已以 /api/snapshot 结尾时直接复用，避免重复拼接。 */
        fun snapshotEndpoint(cloudUrl: String): String {
            val trimmed = cloudUrl.trim().trimEnd('/')
            return if (trimmed.endsWith(SNAPSHOT_PATH)) trimmed else "$trimmed$SNAPSHOT_PATH"
        }

        /** 创建高优先级通知渠道（Android 8+），重复调用无副作用。 */
        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH).apply {
                description = "心愿单关注的卡带跌破目标价时提醒；只提醒，不代下单、不代支付。"
                enableVibration(true)
                setShowBadge(true)
            }
            manager.createNotificationChannel(channel)
        }

        /** 通知是否被用户允许（含 Android 13+ 的运行时权限）。 */
        fun notificationsEnabled(context: Context): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) return false
            }
            return NotificationManagerCompat.from(context).areNotificationsEnabled()
        }

        /**
         * Webhook / 云端快照地址安全校验（防 SSRF）：
         * 只允许 https、不允许 URL 内嵌账号、不允许 localhost / 私网 / 链路本地 / CGNAT 等地址。
         */
        fun isSafeWebhookUrl(raw: String?): Boolean {
            val value = raw?.trim().orEmpty()
            if (value.isEmpty()) return false
            val uri = try {
                URI(value)
            } catch (error: Exception) {
                return false
            }
            if (!"https".equals(uri.scheme, ignoreCase = true)) return false
            if (!uri.userInfo.isNullOrEmpty()) return false
            val host = uri.host?.lowercase(Locale.US).orEmpty()
            if (host.isEmpty()) return false
            if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
                return false
            }
            val addresses = try {
                InetAddress.getAllByName(host)
            } catch (error: Exception) {
                return false
            }
            if (addresses.isEmpty()) return false
            return addresses.none { isPrivateAddress(it) }
        }

        private fun isPrivateAddress(address: InetAddress): Boolean {
            if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress) return true
            if (address.isSiteLocalAddress || address.isMulticastAddress) return true
            val bytes = address.address ?: return true
            if (bytes.size == 4) {
                val first = bytes[0].toInt() and 0xFF
                val second = bytes[1].toInt() and 0xFF
                if (first == 0 || first == 10 || first == 127) return true
                if (first == 169 && second == 254) return true
                if (first == 172 && second in 16..31) return true
                if (first == 192 && second == 168) return true
                // 100.64.0.0/10 运营商级 NAT、198.18.0.0/15 基准测试段、224+ 组播/保留段
                if (first == 100 && second in 64..127) return true
                if (first == 198 && (second == 18 || second == 19)) return true
                if (first >= 224) return true
            } else if (bytes.size == 16) {
                if ((bytes[0].toInt() and 0xFE) == 0xFC) return true // fc00::/7
                if ((bytes[0].toInt() and 0xFF) == 0xFE && (bytes[1].toInt() and 0xC0) == 0x80) return true // fe80::/10
            }
            return false
        }

        fun isoNow(): String = formatIso(Date())

        private fun formatIso(date: Date): String {
            val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            format.timeZone = TimeZone.getTimeZone("UTC")
            return format.format(date)
        }

        fun isoFromEpochMillis(millis: Long): String = formatIso(Date(millis))

        fun todayKey(): String {
            val format = SimpleDateFormat("yyyy-MM-dd", Locale.US)
            return format.format(Date())
        }

        private fun parseIsoToMillis(text: String?): Long? {
            if (text.isNullOrEmpty()) return null
            val patterns = arrayOf(
                "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                "yyyy-MM-dd'T'HH:mm:ss'Z'",
                "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
                "yyyy-MM-dd'T'HH:mm:ssXXX",
            )
            for (pattern in patterns) {
                try {
                    val format = SimpleDateFormat(pattern, Locale.US)
                    if (pattern.endsWith("'Z'")) format.timeZone = TimeZone.getTimeZone("UTC")
                    val parsed = format.parse(text) ?: continue
                    return parsed.time
                } catch (error: Exception) {
                    // 尝试下一种格式
                }
            }
            return null
        }

        fun readWishlist(prefs: SharedPreferences): List<WishItem> {
            val raw = prefs.getString(KEY_WISHLIST, null) ?: return emptyList()
            val array = try {
                JSONArray(raw)
            } catch (error: Exception) {
                return emptyList()
            }
            val items = ArrayList<WishItem>()
            for (index in 0 until array.length()) {
                val item = array.optJSONObject(index) ?: continue
                val slug = item.optString("slug").trim()
                if (slug.isEmpty()) continue
                val target = item.optDouble("targetPrice", Double.NaN)
                if (target.isNaN() || target <= 0) continue
                val titleZh = item.optString("titleZh").takeIf { it.isNotEmpty() }
                items.add(WishItem(slug, target, titleZh))
            }
            return items
        }

        /**
         * 执行一次完整检查：网络 → 解析 → 比价 → 通知 / Webhook → 回写偏好。
         *
         * 只能在后台线程调用（内部有阻塞 IO）。
         */
        fun runCheck(context: Context, manual: Boolean = false): Outcome {
            val preferences = prefs(context)
            // 手动「立即检查一次」不受周期任务开关限制；只有周期任务才看 KEY_ENABLED。
            if (!manual && !preferences.getBoolean(KEY_ENABLED, false)) {
                return finish(preferences, Outcome(0, 0, "后台降价提醒已关闭"))
            }
            val configuredCloudUrl = preferences.getString(KEY_CLOUD_URL, "")?.trim().orEmpty()
            // 没传云端地址时回退默认地址；无论来自偏好还是默认值，发请求前都必须过 https 公网校验。
            val cloudUrl = configuredCloudUrl.ifEmpty { DEFAULT_CLOUD_URL }
            if (!isSafeWebhookUrl(cloudUrl)) {
                return finish(preferences, Outcome(0, 0, "云端快照地址不是合法的 https 公网地址，本次跳过"))
            }
            val wishlist = readWishlist(preferences)
            if (wishlist.isEmpty()) {
                return finish(preferences, Outcome(0, 0, "心愿单为空，本次未检查"))
            }

            var endpoint = snapshotEndpoint(cloudUrl)
            val etag = preferences.getString(KEY_ETAG, null)
            var redirects = 0
            var activeConnection: HttpURLConnection? = null
            while (true) {
                val candidate = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = HTTP_TIMEOUT_MS
                    readTimeout = HTTP_TIMEOUT_MS
                    instanceFollowRedirects = false
                    setRequestProperty("Accept", "application/json")
                    setRequestProperty("User-Agent", "CardRadar-Android/1.0")
                    if (!etag.isNullOrEmpty()) setRequestProperty("If-None-Match", etag)
                }
                val responseCode = try {
                    candidate.responseCode
                } catch (error: Exception) {
                    candidate.disconnect()
                    return finish(preferences, Outcome(0, 0, "云端请求失败：${error.message ?: error.javaClass.simpleName}"))
                }
                if (responseCode !in REDIRECT_STATUSES) {
                    activeConnection = candidate
                    break
                }
                val location = candidate.getHeaderField("Location")?.trim().orEmpty()
                candidate.disconnect()
                if (redirects >= MAX_REDIRECTS) {
                    return finish(preferences, Outcome(0, 0, "云端重定向次数过多（最多 $MAX_REDIRECTS 跳），本次跳过"))
                }
                if (location.isEmpty()) {
                    return finish(preferences, Outcome(0, 0, "云端返回 HTTP $responseCode 但缺少重定向地址，本次跳过"))
                }
                // 相对 Location 先按当前地址解析，随后每一跳都必须重新过 https 公网安全校验（防 SSRF）。
                val nextUrl = try {
                    URI(endpoint).resolve(location).toString()
                } catch (error: Exception) {
                    location
                }
                if (!isSafeWebhookUrl(nextUrl)) {
                    return finish(preferences, Outcome(0, 0, "云端重定向地址不是合法的 https 公网地址，已拒绝"))
                }
                endpoint = nextUrl
                redirects += 1
            }
            val connection = activeConnection
                ?: return finish(preferences, Outcome(0, 0, "云端未返回有效响应，本次跳过"))

            try {
                val status = connection.responseCode
                if (status == HttpURLConnection.HTTP_NOT_MODIFIED) {
                    return finish(preferences, Outcome(wishlist.size, 0, "快照未变化（304），无需比价"))
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    return finish(preferences, Outcome(0, 0, "云端返回 HTTP $status，本次跳过"))
                }
                val body = connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val responseEtag = connection.getHeaderField("ETag")

                val snapshot = try {
                    JSONObject(body)
                } catch (error: Exception) {
                    return finish(preferences, Outcome(0, 0, "云端快照不是合法 JSON，本次跳过"))
                }

                val games = snapshot.optJSONArray("games") ?: JSONArray()
                val observations = snapshot.optJSONArray("observations") ?: JSONArray()

                val gameIdBySlug = HashMap<String, String>()
                val titleBySlug = HashMap<String, String>()
                for (index in 0 until games.length()) {
                    val game = games.optJSONObject(index) ?: continue
                    val slug = game.optString("slug").trim()
                    if (slug.isEmpty()) continue
                    gameIdBySlug[slug] = game.optString("id")
                    val title = game.optString("titleZh").ifEmpty { game.optString("titleOriginal") }
                    titleBySlug[slug] = title
                }

                // 48 小时时效过滤后，按游戏取最低有效价。
                val now = System.currentTimeMillis()
                val bestPriceByGameId = HashMap<String, Double>()
                for (index in 0 until observations.length()) {
                    val observation = observations.optJSONObject(index) ?: continue
                    val gameId = observation.optString("gameId").trim()
                    if (gameId.isEmpty()) continue
                    val price = observation.optDouble("finalPrice", Double.NaN)
                    if (price.isNaN() || price <= 0.0) continue
                    val observedAt = parseIsoToMillis(observation.optString("observedAt")) ?: continue
                    if (now - observedAt > FRESH_WINDOW_MS) continue
                    val current = bestPriceByGameId[gameId]
                    if (current == null || price < current) bestPriceByGameId[gameId] = price
                }

                val notifiedDate = preferences.getString(KEY_NOTIFIED_DATE, null)
                val today = todayKey()
                val notifiedSlugs = LinkedHashSet<String>()
                if (notifiedDate == today) {
                    val stored = prefs(context).getString(KEY_NOTIFIED_SLUGS, null)
                    if (!stored.isNullOrEmpty()) {
                        try {
                            val array = JSONArray(stored)
                            for (index in 0 until array.length()) notifiedSlugs.add(array.optString(index))
                        } catch (error: Exception) {
                            notifiedSlugs.clear()
                        }
                    }
                }

                var checked = 0
                val hits = ArrayList<Hit>()
                val newHits = ArrayList<Hit>()
                for (item in wishlist) {
                    val gameId = gameIdBySlug[item.slug]
                    if (gameId.isNullOrEmpty()) continue
                    checked += 1
                    val price = bestPriceByGameId[gameId] ?: continue
                    if (price > item.targetPrice) continue
                    val title = titleBySlug[item.slug].orEmpty().ifEmpty { item.titleZh ?: item.slug }
                    val hit = Hit(item.slug, title, price, item.targetPrice, today, isoNow())
                    hits.add(hit)
                    if (notifiedSlugs.add(item.slug)) newHits.add(hit)
                }

                for (hit in newHits) {
                    notifyHit(context, hit)
                }

                var webhookSent = false
                if (newHits.isNotEmpty()) {
                    val format = preferences.getString(KEY_WEBHOOK_FORMAT, "generic")?.lowercase(Locale.US).orEmpty()
                    val webhookUrl = preferences.getString(KEY_WEBHOOK_URL, "")?.trim().orEmpty()
                    if (webhookUrl.isNotEmpty() &&
                        format in SUPPORTED_WEBHOOK_FORMATS &&
                        isSafeWebhookUrl(webhookUrl)
                    ) {
                        webhookSent = postWebhook(format, webhookUrl, newHits)
                    }
                }

                val edit = preferences.edit()
                edit.putString(KEY_LAST_RUN_AT, isoNow())
                if (!responseEtag.isNullOrEmpty()) edit.putString(KEY_ETAG, responseEtag)
                edit.putString(KEY_LAST_HITS, toJson(hits).toString())
                edit.putString(KEY_NOTIFIED_DATE, today)
                edit.putString(KEY_NOTIFIED_SLUGS, JSONArray(notifiedSlugs.toList()).toString())
                edit.apply()

                val message = buildString {
                    append("检查 ")
                    append(checked)
                    append(" 款心愿单，命中 ")
                    append(hits.size)
                    append(" 款，新增提醒 ")
                    append(newHits.size)
                    append(" 条")
                    if (webhookSent) append("，已推送 Webhook")
                }
                edit.putString(KEY_LAST_MESSAGE, message).apply()
                return Outcome(checked, hits.size, message)
            } finally {
                connection.disconnect()
            }
        }

        private fun finish(preferences: SharedPreferences, outcome: Outcome): Outcome {
            preferences.edit()
                .putString(KEY_LAST_RUN_AT, isoNow())
                .putString(KEY_LAST_MESSAGE, outcome.message)
                .apply()
            return outcome
        }

        private fun toJson(hits: List<Hit>): JSONArray {
            val array = JSONArray()
            for (hit in hits) array.put(hitJson(hit))
            return array
        }

        private fun hitJson(hit: Hit): JSONObject = JSONObject().apply {
            put("slug", hit.slug)
            put("titleZh", hit.titleZh)
            put("price", hit.price)
            put("targetPrice", hit.targetPrice)
            put("date", hit.date)
            put("hitAt", hit.hitAt)
        }

        private fun notifyHit(context: Context, hit: Hit) {
            if (!notificationsEnabled(context)) return
            ensureNotificationChannel(context)
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("cardradar_alert_slug", hit.slug)
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                hit.slug.hashCode(),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_price_alert)
                .setContentTitle("「${hit.titleZh}」降到目标价以下")
                .setContentText("现价 ¥%.2f，低于你的目标价 ¥%.2f".format(Locale.US, hit.price, hit.targetPrice))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()
            try {
                NotificationManagerCompat.from(context).notify(hit.slug.hashCode() and 0x7FFFFFFF, notification)
            } catch (error: SecurityException) {
                // 用户撤销通知权限时静默失败，不影响检查结果
            }
        }

        /** 发送脱敏 Webhook；只含游戏标题 / 价格 / 目标价 / 时间，不含任何 Cookie 或 Token。 */
        private fun postWebhook(format: String, url: String, hits: List<Hit>): Boolean {
            val plainText = hits.joinToString(separator = "\n") { hit ->
                "「${hit.titleZh}」现价 ¥%.2f（目标 ¥%.2f）".format(Locale.US, hit.price, hit.targetPrice)
            }
            val payload = when (format) {
                "bark" -> JSONObject().apply {
                    put("title", "CardRadar 心愿单降价")
                    put("body", plainText)
                    put("group", "CardRadar")
                    put("level", "timeSensitive")
                }

                "feishu" -> JSONObject().apply {
                    put("msg_type", "text")
                    put("content", JSONObject().put("text", "CardRadar 心愿单降价\n$plainText"))
                }

                "dingtalk" -> JSONObject().apply {
                    put("msgtype", "text")
                    put("text", JSONObject().put("content", "CardRadar 心愿单降价\n$plainText"))
                }

                else -> JSONObject().apply {
                    put("source", "cardradar")
                    put("title", "心愿单降价提醒")
                    put("body", plainText)
                    put("hits", JSONArray().apply { hits.forEach { put(hitJson(it)) } })
                }
            }
            val connection = try {
                (URL(url).openConnection() as HttpURLConnection)
            } catch (error: Exception) {
                return false
            }
            return try {
                connection.requestMethod = "POST"
                connection.connectTimeout = HTTP_TIMEOUT_MS
                connection.readTimeout = HTTP_TIMEOUT_MS
                connection.instanceFollowRedirects = false
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.setRequestProperty("User-Agent", "CardRadar-Android/1.0")
                val bytes = payload.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
                connection.responseCode in 200..299
            } catch (error: IOException) {
                false
            } catch (error: Exception) {
                false
            } finally {
                connection.disconnect()
            }
        }

        /**
         * 发送一条测试 Webhook（供原生插件在后台线程直接调用，绕开 WebView CORS）。
         *
         * 复用 [isSafeWebhookUrl] 与 [postWebhook]，载荷只含一条脱敏测试命中，不含任何凭证。
         */
        @Suppress("UNUSED_PARAMETER")
        fun sendTestWebhook(context: Context, format: String, url: String): Pair<Boolean, String> {
            val trimmed = url.trim()
            if (trimmed.isEmpty()) return Pair(false, "请先填写 Webhook 地址")
            if (!isSafeWebhookUrl(trimmed)) {
                return Pair(false, "Webhook 地址不是合法的 https 公网地址")
            }
            val normalized = format.trim().lowercase(Locale.US).let { value ->
                if (value in SUPPORTED_WEBHOOK_FORMATS) value else "generic"
            }
            val hit = Hit(
                slug = "cardradar-test",
                titleZh = "测试推送",
                price = 99.0,
                targetPrice = 100.0,
                date = todayKey(),
                hitAt = isoNow(),
            )
            val sent = postWebhook(normalized, trimmed, listOf(hit))
            return if (sent) {
                Pair(true, "测试推送已发送")
            } else {
                Pair(false, "测试推送失败：Webhook 返回非 2xx 或网络异常")
            }
        }
    }

    override fun doWork(): Result {
        return try {
            runCheck(applicationContext)
            Result.success()
        } catch (error: IOException) {
            Result.retry()
        } catch (error: Exception) {
            Result.success()
        }
    }
}
