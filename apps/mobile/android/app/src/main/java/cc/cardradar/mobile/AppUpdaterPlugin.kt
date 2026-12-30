package cc.cardradar.mobile

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * App 内一键更新桥（JS 侧名称：`AppUpdaterBridge`）。
 *
 * 契约与 `apps/mobile/src/bridge/native.ts` 逐字对齐：
 * - `canInstallPackages()` → `{ canInstall, apiLevel, message }`
 * - `downloadAndInstall({ url, fallbackUrl?, sha256, filename, version })`
 *   → `{ ok, status, message, usedMirror?, cached? }`
 * - 事件 `updateProgress` → `{ phase, percent, bytesReceived, totalBytes, usedMirror, message }`
 *
 * 安全边界：
 * 1. 只放行 `https://`，手动跟随最多 4 跳重定向，逐跳复查协议；
 * 2. 单包硬上限 80 MB，`Content-Length` 与流式累计字节双重校验；
 * 3. 边下边算 SHA-256，与发布清单严格比对，不符立刻删除 `.part`；
 * 4. 只用 Android SDK / androidx FileProvider / HttpURLConnection，不引入新依赖。
 *
 * `url` 是 App 传入的首选地址（存在国内镜像时就是镜像），`fallbackUrl` 是回退地址
 * （通常是 GitHub Release）。因此 `usedMirror` 的口径是：本次实际使用了首选地址
 * 且调用方提供了回退地址（即首选地址确实是镜像）。
 */
@CapacitorPlugin(name = "AppUpdaterBridge")
class AppUpdaterPlugin : Plugin() {

    companion object {
        /** 与 `native.ts` 中 registerPlugin 的名称逐字一致。 */
        const val PLUGIN_NAME = "AppUpdaterBridge"

        private const val EVENT_PROGRESS = "updateProgress"

        /** 单个安装包的硬上限：80 MB。 */
        private const val MAX_APK_BYTES = 80L * 1024L * 1024L

        /** 最多跟随 4 跳 301 / 302 / 303 / 307 / 308。 */
        private const val MAX_REDIRECTS = 4
        private const val CONNECT_TIMEOUT_MS = 15_000
        private const val READ_TIMEOUT_MS = 30_000

        /** 进度推送节流：约 150ms 或百分比步进 ≥ 2%。 */
        private const val PROGRESS_MIN_INTERVAL_MS = 150L
        private const val PROGRESS_PERCENT_STEP = 2

        private const val APK_MIME_TYPE = "application/vnd.android.package-archive"

        private val APK_FILENAME_PATTERN = Regex("^[A-Za-z0-9._-]{1,120}\\.apk$")
        private val SHA256_PATTERN = Regex("^[0-9a-f]{64}$")
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
    }

    private val downloadExecutor = Executors.newSingleThreadExecutor()
    private val downloading = AtomicBoolean(false)

    override fun handleOnDestroy() {
        downloadExecutor.shutdown()
    }

    /** 是否已允许安装未知来源应用；Android 8.0 以下始终为 true。 */
    @PluginMethod
    fun canInstallPackages(call: PluginCall) {
        val canInstall = canRequestPackageInstalls()
        val payload = JSObject()
        payload.put("canInstall", canInstall)
        payload.put("apiLevel", Build.VERSION.SDK_INT)
        payload.put(
            "message",
            if (canInstall) {
                "已允许 CardRadar 安装应用，可直接覆盖安装"
            } else {
                "还需要在系统设置里允许 CardRadar 安装未知应用"
            },
        )
        call.resolve(payload)
    }

    /**
     * 下载 → 校验 → 唤起系统安装器。
     *
     * 下载与哈希计算都在单线程池里执行，进度用 `updateProgress` 节流回传；
     * 唤起安装器、打开「允许安装未知应用」设置页都切回主线程执行。
     */
    @PluginMethod
    fun downloadAndInstall(call: PluginCall) {
        val url = call.getString("url")?.trim().orEmpty()
        val requestedFallback = call.getString("fallbackUrl")?.trim().orEmpty()
        val sha256 = call.getString("sha256")?.trim()?.lowercase().orEmpty()
        val filename = call.getString("filename")?.trim().orEmpty()
        val version = call.getString("version")?.trim().orEmpty()

        if (!isHttpsUrl(url)) {
            call.reject("更新地址必须是 https:// 地址，已停止下载")
            return
        }
        if (!SHA256_PATTERN.matches(sha256)) {
            call.reject("缺少合法的 SHA-256 校验值，已停止下载")
            return
        }
        if (!isSafeApkFilename(filename)) {
            call.reject("安装包文件名不合法，已停止下载")
            return
        }
        // 只有合法 https、且与主地址不同的回退地址才允许使用，避免镜像失败后反复打同一地址。
        val fallbackUrl = requestedFallback
            .takeIf { it.isNotEmpty() && it != url && isHttpsUrl(it) }

        if (!downloading.compareAndSet(false, true)) {
            call.reject("安装包正在下载中，请稍候")
            return
        }

        val appContext = context
        downloadExecutor.execute {
            try {
                val outcome = prepareAndDownload(appContext, url, fallbackUrl, sha256, filename, version)
                val file = outcome.file
                if (!outcome.ok || file == null) {
                    rejectOnUiThread(call, outcome.message)
                    return@execute
                }
                launchInstallerOnUiThread(call, file, outcome.usedMirror, outcome.cached)
            } catch (error: Exception) {
                rejectOnUiThread(call, "更新失败：${error.message ?: error.javaClass.simpleName}")
            } finally {
                downloading.set(false)
            }
        }
    }

    // -----------------------------------------------------------------------
    // 下载与校验
    // -----------------------------------------------------------------------

    private data class InstallOutcome(
        val ok: Boolean,
        val file: File?,
        val cached: Boolean,
        val usedMirror: Boolean,
        val message: String,
        /** 网络异常 / HTTP 非 200 / SHA-256 失败可以换源重试；本地写入或大小超限不重试。 */
        val retryable: Boolean,
    )

    private fun prepareAndDownload(
        appContext: Context,
        primaryUrl: String,
        fallbackUrl: String?,
        expectedSha256: String,
        filename: String,
        version: String,
    ): InstallOutcome {
        val mirrorPreferred = fallbackUrl != null
        val dir = File(appContext.cacheDir, "updates")
        if (!dir.exists() && !dir.mkdirs()) {
            return InstallOutcome(false, null, false, mirrorPreferred, "无法创建更新缓存目录，已停止下载", false)
        }
        val target = File(dir, filename)

        // 清理目录里其它旧 `.apk` / `.part`，避免缓存无限膨胀（目标文件自身保留，稍后统一校验）。
        cleanupStaleFiles(dir, filename)

        // 智能复用：用户刚去系统设置打开「允许安装未知应用」再返回时，直接复用已校验的包。
        if (target.isFile && sha256Of(target) == expectedSha256) {
            emitProgress(
                phase = "installing",
                percent = 100,
                received = target.length(),
                total = target.length(),
                usedMirror = mirrorPreferred,
                message = "已存在校验通过的安装包，正在唤起系统安装器…",
            )
            return InstallOutcome(true, target, true, mirrorPreferred, "", false)
        }

        var outcome = download(primaryUrl, target, expectedSha256, mirrorPreferred, version)
        if (!outcome.ok && outcome.retryable && fallbackUrl != null) {
            emitProgress(
                phase = "downloading",
                percent = 0,
                received = 0,
                total = 0,
                usedMirror = false,
                message = "首选镜像不可用，正在切换到备用源重试…",
            )
            outcome = download(fallbackUrl, target, expectedSha256, false, version)
        }
        return outcome
    }

    private fun download(
        sourceUrl: String,
        target: File,
        expectedSha256: String,
        usedMirror: Boolean,
        version: String,
    ): InstallOutcome {
        val part = File(target.parentFile, "${target.name}.part")
        if (part.exists() && !part.delete()) {
            return InstallOutcome(false, null, false, usedMirror, "无法清理旧的临时安装包，已停止下载", false)
        }

        var completed = false
        try {
            val connection = openConnection(sourceUrl)
            try {
                val code = connection.responseCode
                if (code != HttpURLConnection.HTTP_OK) {
                    return failure(usedMirror, "下载失败：服务器返回 HTTP $code", retryable = true)
                }
                val declaredBytes = connection.contentLength.toLong()
                if (declaredBytes > MAX_APK_BYTES) {
                    return failure(usedMirror, "安装包超过 80 MB 上限，已停止下载", retryable = false)
                }
                val totalBytes = if (declaredBytes > 0) declaredBytes else 0L

                val digest = MessageDigest.getInstance("SHA-256")
                var received = 0L
                val input: InputStream = connection.inputStream
                val output = FileOutputStream(part)
                try {
                    val buffer = ByteArray(64 * 1024)
                    var lastEmitAt = 0L
                    var lastPercent = -1
                    emitProgress(
                        phase = "downloading",
                        percent = 0,
                        received = 0,
                        total = totalBytes,
                        usedMirror = usedMirror,
                        message = "开始下载${if (version.isEmpty()) "" else " v$version"}安装包…",
                    )

                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        received += read
                        if (received > MAX_APK_BYTES) {
                            return failure(
                                usedMirror,
                                "安装包超过 80 MB 上限，已停止下载",
                                retryable = false,
                            )
                        }
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        val percent = if (totalBytes > 0) {
                            ((received * 100) / totalBytes).toInt().coerceIn(0, 100)
                        } else {
                            0
                        }
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastEmitAt >= PROGRESS_MIN_INTERVAL_MS ||
                            percent - lastPercent >= PROGRESS_PERCENT_STEP
                        ) {
                            lastEmitAt = now
                            lastPercent = percent
                            emitProgress(
                                phase = "downloading",
                                percent = percent,
                                received = received,
                                total = totalBytes,
                                usedMirror = usedMirror,
                                message = "下载中 $percent%",
                            )
                        }
                    }
                } finally {
                    closeQuietly(output)
                    closeQuietly(input)
                }

                emitProgress(
                    phase = "verifying",
                    percent = 100,
                    received = received,
                    total = totalBytes,
                    usedMirror = usedMirror,
                    message = "正在校验 SHA-256…",
                )
                val actualSha256 = toHex(digest.digest())
                if (actualSha256 != expectedSha256) {
                    return failure(
                        usedMirror,
                        "SHA-256 校验失败，安装包可能被篡改，已删除临时文件",
                        retryable = true,
                    )
                }

                if (target.exists() && !target.delete()) {
                    return failure(usedMirror, "无法覆盖旧的安装包缓存，已停止安装", retryable = false)
                }
                if (!part.renameTo(target)) {
                    return failure(usedMirror, "安装包写入失败，请检查本机存储空间", retryable = false)
                }
                completed = true
                emitProgress(
                    phase = "installing",
                    percent = 100,
                    received = received,
                    total = totalBytes,
                    usedMirror = usedMirror,
                    message = "校验通过，正在唤起系统安装器…",
                )
                return InstallOutcome(true, target, false, usedMirror, "", false)
            } finally {
                connection.disconnect()
            }
        } catch (error: Exception) {
            return failure(
                usedMirror,
                "下载失败：${error.message ?: error.javaClass.simpleName}",
                retryable = true,
            )
        } finally {
            // 任何失败路径都不留半截文件；成功时 part 已重命名为目标 APK。
            if (!completed && part.exists()) part.delete()
        }
    }

    private fun openConnection(sourceUrl: String): HttpURLConnection {
        var currentUrl = sourceUrl
        var hops = 0
        while (true) {
            if (!isHttpsUrl(currentUrl)) throw IOException("更新地址不是 https://")
            val connection = URI.create(currentUrl).toURL().openConnection() as HttpURLConnection
            connection.instanceFollowRedirects = false
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "$APK_MIME_TYPE,application/octet-stream,*/*")
            connection.setRequestProperty("User-Agent", "CardRadar-Android-Updater")

            val code = connection.responseCode
            if (code !in REDIRECT_CODES) return connection

            val location = connection.getHeaderField("Location")?.trim().orEmpty()
            connection.disconnect()
            if (location.isEmpty()) throw IOException("重定向缺少 Location 响应头")
            if (hops >= MAX_REDIRECTS) throw IOException("重定向次数超过 4 次，已停止下载")
            val nextUrl = try {
                URI.create(currentUrl).resolve(location).toString()
            } catch (error: Exception) {
                throw IOException("重定向地址不合法")
            }
            // 每一跳都复查协议，绝不允许 https → http 降级。
            if (!isHttpsUrl(nextUrl)) throw IOException("重定向目标不是 https://，已停止下载")
            currentUrl = nextUrl
            hops += 1
        }
    }

    // -----------------------------------------------------------------------
    // 安装器
    // -----------------------------------------------------------------------

    private fun launchInstallerOnUiThread(
        call: PluginCall,
        apkFile: File,
        usedMirror: Boolean,
        cached: Boolean,
    ) {
        val hostActivity = activity
        if (hostActivity == null) {
            call.reject("当前没有可用的界面，无法唤起系统安装器")
            return
        }
        hostActivity.runOnUiThread {
            try {
                if (!canRequestPackageInstalls()) {
                    // 未授权时先把安装包留在缓存里，用户返回后重新点击会命中缓存直接安装。
                    val settingsIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${context.packageName}"),
                    )
                    settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.startActivity(settingsIntent)
                    val payload = JSObject()
                    payload.put("ok", true)
                    payload.put("status", "permission_required")
                    payload.put("cached", true)
                    payload.put("usedMirror", usedMirror)
                    payload.put(
                        "message",
                        "安装包已下载并校验完成。请先在系统设置里开启「允许安装未知应用」，返回后再点一次即可直接安装。",
                    )
                    call.resolve(payload)
                    return@runOnUiThread
                }

                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    apkFile,
                )
                val installIntent = Intent(Intent.ACTION_VIEW)
                installIntent.setDataAndType(uri, APK_MIME_TYPE)
                installIntent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK,
                )
                context.startActivity(installIntent)

                val payload = JSObject()
                payload.put("ok", true)
                payload.put("status", "installer_launched")
                payload.put("usedMirror", usedMirror)
                payload.put("cached", cached)
                payload.put("message", "安装包已通过 SHA-256 校验，正在唤起系统安装器…")
                call.resolve(payload)
            } catch (error: Exception) {
                call.reject("唤起系统安装器失败：${error.message ?: error.javaClass.simpleName}", error)
            }
        }
    }

    // -----------------------------------------------------------------------
    // 工具
    // -----------------------------------------------------------------------

    private fun canRequestPackageInstalls(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
        return try {
            context.packageManager.canRequestPackageInstalls()
        } catch (error: Exception) {
            false
        }
    }

    private fun isHttpsUrl(value: String): Boolean =
        value.startsWith("https://", ignoreCase = true)

    private fun isSafeApkFilename(value: String): Boolean {
        if (value.isEmpty() || value.contains("..")) return false
        return APK_FILENAME_PATTERN.matches(value)
    }

    /** 清理缓存目录里其它旧 `.apk` / `.part`，`keepFilename` 对应的目标文件保留。 */
    private fun cleanupStaleFiles(dir: File, keepFilename: String) {
        val files = dir.listFiles() ?: return
        for (file in files) {
            if (!file.isFile || file.name == keepFilename) continue
            if (file.name.endsWith(".apk") || file.name.endsWith(".part")) {
                file.delete()
            }
        }
    }

    /** 本地复算 SHA-256（只在缓存复用判断时用到）。 */
    private fun sha256Of(file: File): String? {
        if (!file.isFile) return null
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { stream ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = stream.read(buffer)
                    if (read < 0) break
                    if (read > 0) digest.update(buffer, 0, read)
                }
            }
            toHex(digest.digest())
        } catch (error: Exception) {
            null
        }
    }

    private fun toHex(bytes: ByteArray): String {
        val hexChars = "0123456789abcdef"
        val builder = StringBuilder(bytes.size * 2)
        for (value in bytes) {
            val unsigned = value.toInt() and 0xff
            builder.append(hexChars[unsigned ushr 4])
            builder.append(hexChars[unsigned and 0x0f])
        }
        return builder.toString()
    }

    private fun failure(usedMirror: Boolean, message: String, retryable: Boolean): InstallOutcome =
        InstallOutcome(false, null, false, usedMirror, message, retryable)

    private fun closeQuietly(stream: java.io.Closeable?) {
        try {
            stream?.close()
        } catch (error: Exception) {
            // 关闭失败不影响主流程。
        }
    }

    /**
     * 节流推送下载进度。
     *
     * `notifyListeners` 底层会把结果回传给 JS 层的 listener call，这里统一切到主线程，
     * 避免从下载线程直接跨线程回调。
     */
    private fun emitProgress(
        phase: String,
        percent: Int,
        received: Long,
        total: Long,
        usedMirror: Boolean,
        message: String,
    ) {
        val payload = JSObject()
        payload.put("phase", phase)
        payload.put("percent", percent.coerceIn(0, 100))
        payload.put("bytesReceived", received)
        payload.put("totalBytes", total)
        payload.put("usedMirror", usedMirror)
        payload.put("message", message)
        val hostActivity = activity
        if (hostActivity != null) {
            hostActivity.runOnUiThread { notifyListeners(EVENT_PROGRESS, payload) }
        } else {
            notifyListeners(EVENT_PROGRESS, payload)
        }
    }

    private fun rejectOnUiThread(call: PluginCall, message: String) {
        val hostActivity = activity
        if (hostActivity != null) {
            hostActivity.runOnUiThread { call.reject(message) }
        } else {
            call.reject(message)
        }
    }
}
