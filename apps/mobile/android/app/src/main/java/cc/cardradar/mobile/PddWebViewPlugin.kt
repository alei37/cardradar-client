package cc.cardradar.mobile

import android.app.Activity
import android.content.Intent
import android.webkit.CookieManager
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject

/**
 * 内置领券浏览器桥（JS 侧名称：`PddWebViewBridge`）。
 *
 * 边界：
 * 1. 只负责弹出 [PddCouponActivity]、回收领券结果、读取登录态、清理 Cookie；
 * 2. 绝不把原始 Cookie 交给 JS，账号只以 `pdd***xx` 形式出现；
 * 3. 插件本身没有任何下单 / 支付 / 加购 / 积分兑换能力。
 */
@CapacitorPlugin(name = "PddWebViewBridge")
class PddWebViewPlugin : Plugin() {

    companion object {
        /** 与 `apps/mobile/src/bridge/native.ts` 中 registerPlugin 的名称逐字一致。 */
        const val PLUGIN_NAME = "PddWebViewBridge"

        private const val PDD_COOKIE_URL = "https://mobile.yangkeduo.com"

        /** 登录态 Cookie 键：命中任意一个即视为已登录。 */
        private val SESSION_COOKIE_KEYS = listOf("PDDAccessToken", "pdd_user_id", "pdd_user_uin")

        /** 脱敏账号标签：`13800138000` → `pdd***00`，与 JS 层 buildMaskedAccountLabel 同口径。 */
        fun maskedAccountLabel(raw: String?): String? {
            val cleaned = (raw ?: "").replace(Regex("[^A-Za-z0-9]"), "")
            if (cleaned.isEmpty()) return null
            val suffix = if (cleaned.length >= 2) cleaned.substring(cleaned.length - 2) else "xx"
            return "pdd***$suffix"
        }

        /** 读取脱敏后的拼多多会话状态；调用方拿不到任何 Cookie 原文。 */
        fun readSession(): PddSession {
            val cookie = try {
                CookieManager.getInstance().getCookie(PDD_COOKIE_URL) ?: ""
            } catch (error: Exception) {
                ""
            }
            var matchedKey: String? = null
            var matchedValue = ""
            for (pair in cookie.split(";")) {
                val trimmed = pair.trim()
                val separator = trimmed.indexOf('=')
                if (separator <= 0) continue
                val key = trimmed.substring(0, separator).trim()
                val value = trimmed.substring(separator + 1).trim()
                if (key in SESSION_COOKIE_KEYS && value.isNotEmpty()) {
                    if (matchedKey == null || key == "pdd_user_uin") {
                        matchedKey = key
                        matchedValue = value
                    }
                }
            }
            val loggedIn = matchedKey != null
            return PddSession(
                loggedIn = loggedIn,
                accountLabel = maskedAccountLabel(matchedValue),
                state = if (loggedIn) "LOGGED_IN" else "IDLE",
            )
        }

        private fun parseArray(json: String?): JSArray {
            if (json.isNullOrEmpty()) return JSArray()
            return try {
                JSArray(json)
            } catch (error: Exception) {
                JSArray()
            }
        }
    }

    /** 脱敏会话快照。 */
    data class PddSession(val loggedIn: Boolean, val accountLabel: String?, val state: String)

    /**
     * 打开内置领券浏览器。
     *
     * JS 传入 `{ entry, autoSweep }`，原生返回与 `native.ts` 完全对齐的字段：
     * `opened` / `message`（契约必需），外加 `ok`、`loggedIn`、`accountLabel`、
     * `needVerify`、`verifyReason`、`rawCouponCards`、`claimResults` 便于 UI 展示。
     *
     * `autoSweep = true` 时透传 [PddCouponActivity.EXTRA_AUTO_SWEEP]，
     * 页面加载就绪后自动启动 4 入口安全巡航；它不是「全自动领券」开关，
     * 每一步仍然走同一套免费券校验与遇验证即停逻辑。
     */
    @PluginMethod
    fun openCouponBrowser(call: PluginCall) {
        val activity = activity ?: return call.reject("当前没有可用的 Activity，无法打开领券浏览器")
        val entry = call.getString("entry") ?: ""
        val autoSweep = call.getBoolean("autoSweep", false) ?: false
        try {
            val intent = Intent(activity, PddCouponActivity::class.java)
            intent.putExtra(PddCouponActivity.EXTRA_ENTRY, entry)
            intent.putExtra(PddCouponActivity.EXTRA_AUTO_SWEEP, autoSweep)
            startActivityForResult(call, intent, "openCouponBrowserResult")
        } catch (error: Exception) {
            call.reject("打开领券浏览器失败：${error.message}", error)
        }
    }

    /** 领券浏览器关闭后的回调：读回扫描结果与领券结果。 */
    @ActivityCallback
    fun openCouponBrowserResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        val data = result.data
        val finished = result.resultCode == Activity.RESULT_OK && data != null
        val rawCards = if (finished) data?.getStringExtra(PddCouponActivity.EXTRA_RAW_CARDS) else null
        val claimResults = if (finished) data?.getStringExtra(PddCouponActivity.EXTRA_CLAIM_RESULTS) else null
        val needVerify = finished && data?.getBooleanExtra(PddCouponActivity.EXTRA_NEED_VERIFY, false) == true
        val verifyReason = if (finished) data?.getStringExtra(PddCouponActivity.EXTRA_VERIFY_REASON) else null
        val session = readSession()

        val cards = parseArray(rawCards)
        val claims = parseArray(claimResults)
        val message = when {
            !finished -> "已取消领券，未做任何下单或支付操作"
            needVerify -> "检测到安全验证，自动点击已暂停，请手动完成验证后重试"
            else -> "已扫描 ${cards.length()} 条券卡片文案，记录 ${claims.length()} 次领券动作"
        }

        val payload = JSObject()
        payload.put("opened", finished)
        payload.put("ok", finished)
        payload.put("message", message)
        payload.put("loggedIn", session.loggedIn)
        payload.put("accountLabel", session.accountLabel ?: JSONObject.NULL)
        payload.put("needVerify", needVerify)
        payload.put("verifyReason", verifyReason ?: JSONObject.NULL)
        payload.put("rawCouponCards", cards)
        payload.put("claimResults", claims)
        call.resolve(payload)
    }

    /**
     * 只读检查登录态：命中 `PDDAccessToken` / `pdd_user_id` / `pdd_user_uin` 即已登录。
     *
     * 返回 `{ state, accountLabel, message, loggedIn }`，其中账号只保留后两位。
     */
    @PluginMethod
    fun getSessionState(call: PluginCall) {
        val session = readSession()
        val payload = JSObject()
        payload.put("state", session.state)
        payload.put("loggedIn", session.loggedIn)
        payload.put("accountLabel", session.accountLabel ?: JSONObject.NULL)
        payload.put(
            "message",
            if (session.loggedIn) "已登录拼多多（本机 Cookie 有效）" else "尚未登录拼多多，请先在内置浏览器里完成登录",
        )
        call.resolve(payload)
    }

    /** 清理本机全部拼多多 Cookie，并立即落盘。 */
    @PluginMethod
    fun logout(call: PluginCall) {
        try {
            CookieManager.getInstance().removeAllCookies { _ ->
                try {
                    CookieManager.getInstance().flush()
                } catch (error: Exception) {
                    rejectOnUiThread(call, "退出登录失败：${error.message}", error)
                    return@removeAllCookies
                }
                val payload = JSObject()
                payload.put("ok", true)
                payload.put("message", "已清除本机拼多多登录 Cookie")
                resolveOnUiThread(call, payload)
            }
        } catch (error: Exception) {
            return call.reject("退出登录失败：${error.message}", error)
        }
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
