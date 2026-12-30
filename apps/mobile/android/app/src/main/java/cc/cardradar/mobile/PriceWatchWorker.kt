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
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 后台心愿单降价检查（WorkManager，零额外网络库）。
 *
 * 数据流：
 * 1. 从 `SharedPreferences` 读心愿单、ETag、云端地址、`gameId -> { slug, titleZh }` 轻索引与当日已通知记录；
 * 2. `GET <cloudUrl>/api/snapshot/prices`（v2 低带宽价格快照，约 38KB；带 `If-None-Match`，15 秒超时），304 直接成功返回；
 * 3. 只有目录指纹 `catalogVersion` 变化或本机无索引时才拉一次 `/api/snapshot/catalog` 更新轻索引（约 15KB），
 *    老服务端没有 v2 接口（404）时无缝回退旧 `/api/snapshot` 全量快照；
 * 4. 解析 `observations`（`gameId -> slug` 来自本机轻索引），**严格执行 48 小时报价时效上限**，取各游戏最低有效价；
 * 5. 与心愿单 `targetPrice` 比对，按 `slug + YYYY-MM-DD` 去重后发系统高优先级通知；
 * 6. 可选 Webhook（只允许合法 https 公网地址）推送脱敏 JSON，绝不携带 Cookie / Token。
 *
 * 安全契约保持不变：最多 3 跳重定向、每一跳都重新过 https 公网校验（防 SSRF）、`manual = true` 绕开开关。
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
        /** 本机缓存的服务端目录指纹（与轻索引一起写，便于排查与快速比对）。 */
        const val KEY_CATALOG_VERSION = "catalogVersion"
        /** `gameId -> { slug, titleZh }` 轻索引 + 指纹 + 游标的 JSON 字符串（约 15KB）。 */
        const val KEY_CATALOG_INDEX = "catalogIndex"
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
        private const val PRICE_SNAPSHOT_PATH = "/api/snapshot/prices"
        private const val CATALOG_SNAPSHOT_PATH = "/api/snapshot/catalog"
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

        /** 云端根地址：兼容用户直接填 `<url>/api/snapshot` 的旧配置。 */
        private fun cloudRoot(cloudUrl: String): String {
            val trimmed = cloudUrl.trim().trimEnd('/')
            return if (trimmed.endsWith(SNAPSHOT_PATH)) trimmed.dropLast(SNAPSHOT_PATH.length) else trimmed
        }

        /** v2 低带宽价格快照：后台盯价主用接口（约 38KB）。 */
        fun priceSnapshotEndpoint(cloudUrl: String): String = "${cloudRoot(cloudUrl)}$PRICE_SNAPSHOT_PATH"

        /** v2 游戏目录：只在 catalogVersion 变化或本机无索引时拉一次；有游标时走增量。 */
        fun catalogSnapshotEndpoint(cloudUrl: String, since: String?): String {
            val base = "${cloudRoot(cloudUrl)}$CATALOG_SNAPSHOT_PATH"
            return if (since.isNullOrEmpty()) base else "$base?since=${URLEncoder.encode(since.orEmpty(), "UTF-8")}"
        }

        /** 一次 JSON GET 的结果；`error` 非空表示请求本身失败（网络 / 重定向 / 读流）。 */
        private class JsonFetch(
            val status: Int,
            val body: String?,
            val etag: String?,
            val error: String?,
        )

        /**
         * 执行一次带安全重定向的 JSON GET。
         *
         * 最多 [MAX_REDIRECTS] 跳；相对 Location 先按当前地址解析，每一跳都重新过
         * [isSafeWebhookUrl]（https + 公网地址）校验，杜绝 SSRF。
         */
        private fun fetchJson(endpoint: String, etag: String?): JsonFetch {
            var current = endpoint
            var redirects = 0
            while (true) {
                val connection = try {
                    (URL(current).openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        connectTimeout = HTTP_TIMEOUT_MS
                        readTimeout = HTTP_TIMEOUT_MS
                        instanceFollowRedirects = false
                        setRequestProperty("Accept", "application/json")
                        setRequestProperty("User-Agent", "CardRadar-Android/1.0")
                        if (!etag.isNullOrEmpty()) setRequestProperty("If-None-Match", etag)
                    }
                } catch (error: Exception) {
                    return JsonFetch(0, null, null, "云端请求失败：${error.message ?: error.javaClass.simpleName}")
                }
                val responseCode = try {
                    connection.responseCode
                } catch (error: Exception) {
                    connection.disconnect()
                    return JsonFetch(0, null, null, "云端请求失败：${error.message ?: error.javaClass.simpleName}")
                }
                if (responseCode !in REDIRECT_STATUSES) {
                    return try {
                        if (responseCode == HttpURLConnection.HTTP_OK) {
                            val body = connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                            JsonFetch(responseCode, body, connection.getHeaderField("ETag"), null)
                        } else {
                            JsonFetch(responseCode, null, connection.getHeaderField("ETag"), null)
                        }
                    } catch (error: Exception) {
                        JsonFetch(0, null, null, "云端请求失败：${error.message ?: error.javaClass.simpleName}")
                    } finally {
                        connection.disconnect()
                    }
                }
                val location = connection.getHeaderField("Location")?.trim().orEmpty()
                connection.disconnect()
                if (redirects >= MAX_REDIRECTS) {
                    return JsonFetch(0, null, null, "云端重定向次数过多（最多 $MAX_REDIRECTS 跳），本次跳过")
                }
                if (location.isEmpty()) {
                    return JsonFetch(0, null, null, "云端返回 HTTP $responseCode 但缺少重定向地址，本次跳过")
                }
                // 相对 Location 先按当前地址解析，随后每一跳都必须重新过 https 公网安全校验（防 SSRF）。
                val nextUrl = try {
                    URI(current).resolve(location).toString()
                } catch (error: Exception) {
                    location
                }
                if (!isSafeWebhookUrl(nextUrl)) {
                    return JsonFetch(0, null, null, "云端重定向地址不是合法的 https 公网地址，已拒绝")
                }
                current = nextUrl
                redirects += 1
            }
        }

        /** 轻索引里的一条游戏引用：只存 `slug` 与中文标题，整份索引约 15KB。 */
        private data class GameRef(val slug: String, val titleZh: String)

        /** `gameId -> { slug, titleZh }` 轻索引 + 目录指纹与增量游标。 */
        private data class CatalogIndex(
            val version: String,
            val syncedAt: String,
            val games: Map<String, GameRef>,
        )

        /** 读本机轻索引；结构损坏时返回 null（下次会重新拉一次目录）。 */
        private fun readCatalogIndex(preferences: SharedPreferences): CatalogIndex? {
            val raw = preferences.getString(KEY_CATALOG_INDEX, null) ?: return null
            return try {
                val payload = JSONObject(raw)
                val gamesObject = payload.optJSONObject("games") ?: JSONObject()
                val games = HashMap<String, GameRef>()
                val ids = gamesObject.keys()
                while (ids.hasNext()) {
                    val id = ids.next()
                    val entry = gamesObject.optJSONObject(id) ?: continue
                    val slug = entry.optString("slug").trim()
                    if (slug.isEmpty()) continue
                    games[id] = GameRef(slug, entry.optString("titleZh"))
                }
                CatalogIndex(
                    version = payload.optString("catalogVersion"),
                    syncedAt = payload.optString("catalogSyncedAt"),
                    games = games,
                )
            } catch (error: Exception) {
                null
            }
        }

        /** 持久化轻索引（同时写一份可读的 catalogVersion 便于排查）。 */
        private fun writeCatalogIndex(preferences: SharedPreferences, index: CatalogIndex) {
            val gamesObject = JSONObject()
            for ((id, ref) in index.games) {
                gamesObject.put(id, JSONObject().put("slug", ref.slug).put("titleZh", ref.titleZh))
            }
            val payload = JSONObject()
                .put("catalogVersion", index.version)
                .put("catalogSyncedAt", index.syncedAt)
                .put("games", gamesObject)
            preferences.edit()
                .putString(KEY_CATALOG_INDEX, payload.toString())
                .putString(KEY_CATALOG_VERSION, index.version)
                .apply()
        }

        /** 从目录数组构建 / 增量合并 `gameId -> { slug, titleZh }` 映射（按 id 幂等）。 */
        private fun mergeCatalogGames(target: MutableMap<String, GameRef>, games: JSONArray) {
            for (index in 0 until games.length()) {
                val game = games.optJSONObject(index) ?: continue
                val id = game.optString("id").trim()
                if (id.isEmpty()) continue
                val slug = game.optString("slug").trim()
                if (slug.isEmpty()) continue
                val title = game.optString("titleZh").ifEmpty { game.optString("titleOriginal") }
                target[id] = GameRef(slug, title)
            }
        }

        private fun buildCatalogIndex(games: JSONArray, version: String, syncedAt: String): CatalogIndex {
            val map = HashMap<String, GameRef>()
            mergeCatalogGames(map, games)
            return CatalogIndex(version, syncedAt, map)
        }

        private fun mergeCatalogIndex(index: CatalogIndex, games: JSONArray): Map<String, GameRef> {
            val map = HashMap(index.games)
            mergeCatalogGames(map, games)
            return map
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

            val etag = preferences.getString(KEY_ETAG, null)

            // 第一步：轻量价格快照（v2，约 38KB）；老服务端没有该接口（404）时回退旧全量快照。
            var fetch = fetchJson(priceSnapshotEndpoint(cloudUrl), etag)
            val fetchError = fetch.error
            if (fetchError != null) {
                return finish(preferences, Outcome(0, 0, fetchError))
            }
            if (fetch.status == HttpURLConnection.HTTP_NOT_MODIFIED) {
                return finish(preferences, Outcome(wishlist.size, 0, "价格快照未变化（304），无需比价"))
            }
            if (fetch.status == HttpURLConnection.HTTP_NOT_FOUND) {
                fetch = fetchJson(snapshotEndpoint(cloudUrl), etag)
                val fallbackError = fetch.error
                if (fallbackError != null) {
                    return finish(preferences, Outcome(0, 0, fallbackError))
                }
                if (fetch.status == HttpURLConnection.HTTP_NOT_MODIFIED) {
                    return finish(preferences, Outcome(wishlist.size, 0, "快照未变化（304），无需比价"))
                }
            }
            val responseEtag = fetch.etag
            val body = fetch.body
            if (fetch.status != HttpURLConnection.HTTP_OK || body == null) {
                return finish(preferences, Outcome(0, 0, "云端返回 HTTP ${fetch.status}，本次跳过"))
            }

            val snapshot = try {
                JSONObject(body)
            } catch (error: Exception) {
                return finish(preferences, Outcome(0, 0, "云端快照不是合法 JSON，本次跳过"))
            }

            val observations = snapshot.optJSONArray("observations") ?: JSONArray()
            val bodyGames = snapshot.optJSONArray("games")
            val bodyCatalogVersion = snapshot.optString("catalogVersion").trim()

            // 第二步：维护 gameId -> { slug, titleZh } 轻索引；指纹一致且索引齐备时零目录流量。
            var index = readCatalogIndex(preferences)
            if (bodyGames != null && bodyGames.length() > 0) {
                // 旧全量快照自带 games：直接重建轻索引，不再多发一次目录请求。
                index = buildCatalogIndex(
                    bodyGames,
                    bodyCatalogVersion,
                    snapshot.optString("exportedAt").ifEmpty { isoNow() },
                )
                writeCatalogIndex(preferences, index)
            } else if (index == null || index.games.isEmpty() ||
                (bodyCatalogVersion.isNotEmpty() && bodyCatalogVersion != index.version)
            ) {
                val cached = index
                val since = if (cached != null && cached.games.isNotEmpty() && cached.syncedAt.isNotEmpty()) {
                    cached.syncedAt
                } else {
                    null
                }
                val catalogFetch = fetchJson(catalogSnapshotEndpoint(cloudUrl, since), null)
                if (catalogFetch.status == HttpURLConnection.HTTP_OK && catalogFetch.body != null) {
                    val catalog = try {
                        JSONObject(catalogFetch.body!!)
                    } catch (error: Exception) {
                        null
                    }
                    if (catalog != null) {
                        val catalogGames = catalog.optJSONArray("games") ?: JSONArray()
                        val nextVersion = catalog.optString("catalogVersion").ifEmpty { bodyCatalogVersion }
                        val nextSyncedAt = catalog.optString("exportedAt").ifEmpty { isoNow() }
                        val merged = if (since != null && cached != null) {
                            mergeCatalogIndex(cached, catalogGames)
                        } else {
                            val fresh = HashMap<String, GameRef>()
                            mergeCatalogGames(fresh, catalogGames)
                            fresh
                        }
                        index = CatalogIndex(nextVersion, nextSyncedAt, merged)
                        writeCatalogIndex(preferences, index)
                    }
                } else if (index == null || index.games.isEmpty()) {
                    return finish(preferences, Outcome(0, 0, "云端游戏目录拉取失败（HTTP ${catalogFetch.status}），本次跳过"))
                }
                // 本机已有索引时目录刷新失败不致命：继续用旧索引比价，不浪费已下载的价格数据。
            }

            val catalogIndex = index
                ?: return finish(preferences, Outcome(0, 0, "云端游戏目录为空，本次跳过"))
            if (catalogIndex.games.isEmpty()) {
                return finish(preferences, Outcome(0, 0, "云端游戏目录为空，本次跳过"))
            }

            val gameIdBySlug = HashMap<String, String>()
            val titleBySlug = HashMap<String, String>()
            for ((gameId, ref) in catalogIndex.games) {
                gameIdBySlug[ref.slug] = gameId
                if (ref.titleZh.isNotEmpty()) titleBySlug[ref.slug] = ref.titleZh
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
