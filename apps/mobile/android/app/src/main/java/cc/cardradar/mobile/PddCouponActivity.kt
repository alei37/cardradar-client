package cc.cardradar.mobile

import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

/**
 * 内置拼多多领券浏览器（纯代码布局，不引入任何第三方 UI / 自动化依赖）。
 *
 * 三条硬护栏（与 `pdd-guardrails.ts` 同口径，全部在原生 Kotlin 里再落一遍）：
 * 1. **只领免费券**：命中「支付 / 付款 / 下单 / 购买 / 结算 / 开通 / 续费 / 自动扣费 / 试用 /
 *    体验卡 / 省钱月卡 / 月卡 / 充值 / 积分兑换 / 加购 / 购物车」的按钮一律不点；
 *    每次最多点 1 个明确免费领券按钮，点击前实时复读按钮文案。
 * 2. **遇验证即停**：URL、可见文本、验证码 DOM 控件任一层命中，立刻置 `needVerify = true`
 *    并停止自动点击，等用户手动完成验证（绝不自动拖拽滑块、绝不重试绕过）。
 * 3. **不离开白名单**：只放行 `https://` + 拼多多域名，支付 / 下单路径和 App 唤起协议直接拦截。
 *
 * 本文件不存在任何下单、支付、加购、积分兑换逻辑。
 */
class PddCouponActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_ENTRY = "entry"
        const val EXTRA_RAW_CARDS = "rawCouponCards"
        const val EXTRA_CLAIM_RESULTS = "claimResults"
        const val EXTRA_NEED_VERIFY = "needVerify"
        const val EXTRA_VERIFY_REASON = "verifyReason"
        const val EXTRA_ACCOUNT_LABEL = "accountLabel"
        const val EXTRA_LOGGED_IN = "loggedIn"

        // AppCompat 主题色常量；Long 字面量转 Int 用 val（const 只保留纯字符串 / 整型字面量）。
        private val COLOR_BRAND = 0xFFE60012.toInt()
        private val COLOR_PAPER = 0xFFFBF8F1.toInt()
        private val COLOR_INK = 0xFF171512.toInt()
        private val COLOR_CHIP = 0xFFF1ECE1.toInt()
        private val COLOR_WARN_BG = 0xFFFFEDD5.toInt()
        private val COLOR_WARN_TEXT = 0xFFB45309.toInt()

        /** 移动端标准 UA：避免桌面 UA 触发非常规风控组合。 */
        private const val MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) " +
                "Chrome/126.0.0.0 Mobile Safari/537.36"

        // 仅这 4 个固定入口，全部是 https://mobile.yangkeduo.com 下的白名单页面。
        private const val URL_SUBSIDY = "https://mobile.yangkeduo.com/brand_subsidy_activity.html"
        private const val URL_COUPON_CENTER = "https://mobile.yangkeduo.com/coupon_center.html"
        private const val URL_CHECKIN = "https://mobile.yangkeduo.com/checkin_page.html"
        private const val URL_LOGIN = "https://mobile.yangkeduo.com/login.html"

        private val ALLOWED_HOSTS = listOf("yangkeduo.com", "pinduoduo.com", "pddpic.com")

        /** App 唤起协议：领券流程里一律不需要，出现即拦截。 */
        private val BLOCKED_SCHEMES = listOf(
            "alipays://", "alipay://", "weixin://", "wechat://", "pinduoduo://", "intent://", "openapp://",
        )

        /** 支付 / 下单 / 收银台路径：即使是白名单域名也不允许继续导航。 */
        private val BLOCKED_PATH_FRAGMENTS = listOf("/order_checkout", "/pay", "/cashier", "/confirm_order")

        private data class QuickEntry(val id: String, val label: String, val url: String)

        private val QUICK_ENTRIES = listOf(
            QuickEntry("brand_subsidy_activity", "百亿补贴", URL_SUBSIDY),
            QuickEntry("coupon_center", "领券中心", URL_COUPON_CENTER),
            QuickEntry("checkin_page", "每日签到", URL_CHECKIN),
            QuickEntry("login", "登录页", URL_LOGIN),
        )

        /** entry → 固定入口的映射：月卡等付费入口不直达，统一回落到领券中心。 */
        private fun resolveEntry(entry: String?): Pair<String, String> = when (entry) {
            "brand_subsidy_activity" -> "brand_subsidy_activity" to URL_SUBSIDY
            "coupon_center" -> "coupon_center" to URL_COUPON_CENTER
            "checkin_page" -> "checkin_page" to URL_CHECKIN
            "personal_center" -> "login" to URL_LOGIN
            "login" -> "login" to URL_LOGIN
            "egg_smash_page" -> "coupon_center" to URL_COUPON_CENTER
            // 省钱月卡 / 体验卡属于付费订阅，绝不作为自动点击目标。
            "monthly_card" -> "coupon_center" to URL_COUPON_CENTER
            else -> "coupon_center" to URL_COUPON_CENTER
        }

        private fun isAllowedHost(host: String): Boolean {
            val normalized = host.lowercase(Locale.US)
            if (normalized.isEmpty()) return false
            return ALLOWED_HOSTS.any { allowed -> normalized == allowed || normalized.endsWith(".$allowed") }
        }

        /** ISO-8601（UTC）时间戳，与 JS 侧 `new Date().toISOString()` 同格式。 */
        private fun nowIso(): String {
            val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            format.timeZone = java.util.TimeZone.getTimeZone("UTC")
            return format.format(Date())
        }

        // -------------------------------------------------------------------
        // 注入 WebView 的自包含脚本（与 pdd-guardrails.ts 的安全规则逐条对齐）
        // -------------------------------------------------------------------

        private val SCRIPT_PRELUDE = """
(function () {
  var g = typeof globalThis !== 'undefined' ? globalThis : this;
  var doc = g && g.document ? g.document : null;
"""

        private fun verifyGuardSource(): String = """
  var CARDRADAR_URL_RULES = [
    { re: new RegExp("psnl_verification", "i"), reason: "risk_control" },
    { re: new RegExp("\\/(?:verify|verification)(?:[./?#_-]|${'$'})", "i"), reason: "risk_control" },
    { re: new RegExp("\\/captcha(?:[./?#_-]|${'$'})", "i"), reason: "captcha" },
    { re: new RegExp("\\/(?:risk|risk-control|risk_control)(?:[./?#_-]|${'$'})", "i"), reason: "risk_control" }
  ];
  var CARDRADAR_TEXT_RULES = [
    { re: new RegExp("滑块验证|拖动滑块|请拖动滑块|滑块"), reason: "slider" },
    { re: new RegExp("操作频繁|访问频繁|请求过于频繁"), reason: "unusual_traffic" },
    { re: new RegExp("安全验证|风险验证|风险校验|账号存在风险"), reason: "risk_control" }
  ];
  var CARDRADAR_WIDGET_SELECTORS = ["#nc_1_wrapper", "#nc_1_n1z", "[class*=\"captcha\"]", "[id*=\"captcha\"]", "[class*=\"slider-verify\"]", "[class*=\"verify-slider\"]", "[class*=\"nc-container\"]"];
  var CARDRADAR_CAPTCHA_STRIP = /(?:发送|获取|重发|短信|语音|手机)验证码|验证码登录/g;
  var CARDRADAR_CAPTCHA_DETECT = /验证码|请完成验证|请输入(?:图形|图片)?验证码/;
  function cardradarIsCaptchaText(value) {
    if (typeof value !== 'string' || value.length === 0) return false;
    var stripped = value.replace(CARDRADAR_CAPTCHA_STRIP, '');
    return CARDRADAR_CAPTCHA_DETECT.test(stripped);
  }
  function cardradarVisibleText(node) {
    if (!node) return '';
    var text = node.innerText;
    if (typeof text !== 'string' || text.length === 0) text = node.textContent;
    return typeof text === 'string' ? text : '';
  }
  function cardradarDetectVerify() {
    var href = '';
    try {
      if (typeof location !== 'undefined' && location && typeof location.href === 'string') href = location.href;
    } catch (error) { href = ''; }
    var body = cardradarVisibleText(doc && doc.body);
    var index;
    for (index = 0; index < CARDRADAR_URL_RULES.length; index += 1) {
      if (CARDRADAR_URL_RULES[index].re.test(href)) {
        return { needVerify: true, reason: CARDRADAR_URL_RULES[index].reason };
      }
    }
    for (index = 0; index < CARDRADAR_TEXT_RULES.length; index += 1) {
      if (CARDRADAR_TEXT_RULES[index].re.test(body)) {
        return { needVerify: true, reason: CARDRADAR_TEXT_RULES[index].reason };
      }
    }
    if (cardradarIsCaptchaText(body)) {
      return { needVerify: true, reason: 'captcha' };
    }
    for (index = 0; index < CARDRADAR_WIDGET_SELECTORS.length; index += 1) {
      var selector = CARDRADAR_WIDGET_SELECTORS[index];
      try {
        if (doc && doc.querySelector && doc.querySelector(selector)) {
          var widgetReason = /slider|nc_1/.test(selector) ? 'slider' : 'captcha';
          return { needVerify: true, reason: widgetReason };
        }
      } catch (error) { /* 非法选择器直接跳过 */ }
    }
    return { needVerify: false, reason: null };
  }
"""

        /** 只读检测是否出现安全验证。 */
        private fun buildVerifyCheckScript(): String =
            SCRIPT_PRELUDE + verifyGuardSource() + """
  return JSON.stringify(cardradarDetectVerify());
})()
"""

        /** 只读扫描本页券卡片文案，返回 JSON 字符串数组。 */
        private fun buildScanCouponsScript(): String =
            SCRIPT_PRELUDE + verifyGuardSource() + """
  if (!doc) return JSON.stringify([]);
  var seen = {};
  var out = [];
  function push(value) {
    if (typeof value !== 'string') return;
    var text = value.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 500) return;
    if (!/券|满|折|减|领/.test(text)) return;
    if (seen[text]) return;
    seen[text] = true;
    out.push(text);
  }
  var nodes = doc.querySelectorAll('[class*="coupon"], [class*="Coupon"], [class*="voucher"], [class*="card"], li');
  var limit = Math.min(nodes ? nodes.length : 0, 200);
  for (var index = 0; index < limit; index += 1) {
    var node = nodes[index];
    if (!node) continue;
    push(cardradarVisibleText(node));
    if (out.length >= 80) break;
  }
  if (out.length === 0 && doc.body) {
    var lines = cardradarVisibleText(doc.body).split(/\n+/);
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex += 1) push(lines[lineIndex]);
  }
  return JSON.stringify(out);
})()
"""

        /** 领 1 张明确免费券：先查验证，再点 1 个按钮，点前复读文案。 */
        private fun buildClaimOneFreeCouponScript(): String =
            SCRIPT_PRELUDE + verifyGuardSource() + """
  var CARDRADAR_UNSAFE = new RegExp("支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|充值|积分兑换|兑\\s*换|消耗\\s*\\d+\\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车", "i");
  var CARDRADAR_SAFE_PHRASES = ["立即领取", "免费领取", "点击领取", "一键领取", "领取优惠券", "领券", "立即领券", "去领取", "领补贴券", "领取"];
  var CARDRADAR_NON_CLAIMABLE = new RegExp("已领取|已使用|已核销|已过期|已失效|已抢光|去使用|立即使用|可使用|待领取|未领取");
  var detect = cardradarDetectVerify();
  if (detect.needVerify) {
    return JSON.stringify({ clicked: false, needVerify: true, reason: detect.reason || 'unknown', buttonText: '' });
  }
  if (!doc || !doc.querySelectorAll) {
    return JSON.stringify({ clicked: false, needVerify: false, reason: 'no_document', buttonText: '' });
  }
  function isUnsafeClaimButton(text) {
    return typeof text === 'string' && text.length > 0 && CARDRADAR_UNSAFE.test(text);
  }
  function isSafeFreeClaimButton(text) {
    if (typeof text !== 'string') return false;
    if (isUnsafeClaimButton(text)) return false;
    var normalized = text.replace(/\s+/g, '');
    if (normalized.length === 0 || normalized.length > 40) return false;
    if (CARDRADAR_NON_CLAIMABLE.test(normalized)) return false;
    for (var index = 0; index < CARDRADAR_SAFE_PHRASES.length; index += 1) {
      if (normalized.indexOf(CARDRADAR_SAFE_PHRASES[index]) >= 0) return true;
    }
    return false;
  }
  var nodes = doc.querySelectorAll('button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] [class*="btn"]');
  var limit = Math.min(nodes ? nodes.length : 0, 120);
  for (var index = 0; index < limit; index += 1) {
    var node = nodes[index];
    if (!node) continue;
    var text = cardradarVisibleText(node).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (!isSafeFreeClaimButton(text)) continue;
    // 点击前实时复核：先复核验证状态，再复核按钮文案，任一变化都不点。
    var liveDetect = cardradarDetectVerify();
    if (liveDetect.needVerify) {
      return JSON.stringify({ clicked: false, needVerify: true, reason: liveDetect.reason || 'unknown', buttonText: text });
    }
    var liveText = cardradarVisibleText(node).replace(/\s+/g, ' ').trim();
    if (liveText !== text || !isSafeFreeClaimButton(liveText)) {
      return JSON.stringify({ clicked: false, needVerify: false, reason: 'text_changed', buttonText: text });
    }
    if (typeof node.click !== 'function') {
      return JSON.stringify({ clicked: false, needVerify: false, reason: 'not_clickable', buttonText: text });
    }
    node.click();
    var afterDetect = cardradarDetectVerify();
    return JSON.stringify({
      clicked: true,
      needVerify: Boolean(afterDetect.needVerify),
      reason: afterDetect.needVerify ? afterDetect.reason || 'unknown' : 'clicked',
      buttonText: text
    });
  }
  return JSON.stringify({ clicked: false, needVerify: false, reason: 'no_safe_button', buttonText: '' });
})()
"""

        /** 点击后 900ms 复查：先看是否触发验证，再看成功 / 失败提示。 */
        private fun buildPostClaimCheckScript(): String =
            SCRIPT_PRELUDE + verifyGuardSource() + """
  var detect = cardradarDetectVerify();
  if (detect.needVerify) {
    return JSON.stringify({ needVerify: true, reason: detect.reason || 'unknown', status: 'need_verify', success: false, failure: false });
  }
  var zones = doc
    ? doc.querySelectorAll('[class*="toast"], [class*="Toast"], [class*="dialog"], [class*="Dialog"], [class*="modal"], [class*="Modal"], [class*="popup"], [class*="Popup"]')
    : null;
  var text = '';
  var limit = Math.min(zones ? zones.length : 0, 20);
  for (var index = 0; index < limit; index += 1) {
    text += ' ' + cardradarVisibleText(zones[index]);
  }
  if (!text.replace(/\s+/g, '')) text = cardradarVisibleText(doc && doc.body).slice(0, 1500);
  var success = /已领取|去使用|领取成功|已发放/.test(text);
  var failure = /活动太火爆|已抢光|已领完|请稍后再试|暂不可领/.test(text);
  return JSON.stringify({
    needVerify: false,
    reason: null,
    success: success,
    failure: failure,
    status: failure ? 'failed' : (success ? 'claimed' : 'unknown')
  });
})()
"""
    }

    private lateinit var webView: WebView
    private lateinit var banner: TextView
    private lateinit var claimButton: Button

    private val rawCouponCards = JSONArray()
    private val claimResults = JSONArray()
    private var currentEntry: String = "coupon_center"
    private var needVerify = false
    private var verifyReason: String? = null
    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = COLOR_BRAND
        val resolved = resolveEntry(intent?.getStringExtra(EXTRA_ENTRY))
        currentEntry = resolved.first

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(COLOR_PAPER)
        }
        root.addView(buildHeader())
        root.addView(buildQuickEntries())
        root.addView(buildBanner())
        root.addView(buildWebViewHost())
        root.addView(buildBottomBar())
        setContentView(root)

        webView.loadUrl(resolved.second)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        finishWithResult()
                    }
                }
            },
        )
    }

    // -----------------------------------------------------------------------
    // 布局
    // -----------------------------------------------------------------------

    private fun dp(value: Int): Int = (resources.displayMetrics.density * value).roundToInt()

    private fun rounded(color: Int, radiusDp: Int): GradientDrawable = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radiusDp).toFloat()
    }

    private fun buildHeader(): View = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setBackgroundColor(COLOR_BRAND)
        setPadding(dp(16), dp(12), dp(16), dp(12))

        addView(
            TextView(context).apply {
                text = "‹ 返回"
                setTextColor(0xFFFFFFFF.toInt())
                textSize = 15f
                setPadding(0, dp(4), dp(12), dp(4))
                setOnClickListener {
                    if (webView.canGoBack()) webView.goBack() else finishWithResult()
                }
            },
        )

        addView(
            TextView(context).apply {
                text = "拼多多安全领券助手"
                setTextColor(0xFFFFFFFF.toInt())
                textSize = 16f
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            },
        )

        addView(
            TextView(context).apply {
                text = "仅免费券·不下单"
                setTextColor(0xFFFFFFFF.toInt())
                textSize = 11f
                gravity = Gravity.CENTER
                background = rounded(0x33FFFFFF, 10)
                setPadding(dp(8), dp(4), dp(8), dp(4))
            },
        )
    }

    private fun buildQuickEntries(): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }
        QUICK_ENTRIES.forEach { entry ->
            row.addView(
                TextView(this@PddCouponActivity).apply {
                    text = entry.label
                    setTextColor(COLOR_INK)
                    textSize = 13f
                    gravity = Gravity.CENTER
                    background = rounded(COLOR_CHIP, 14)
                    setPadding(dp(14), dp(8), dp(14), dp(8))
                    layoutParams = LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                    ).apply { marginEnd = dp(8) }
                    setOnClickListener {
                        currentEntry = entry.id
                        webView.loadUrl(entry.url)
                    }
                },
            )
        }
        return HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            setBackgroundColor(COLOR_PAPER)
            addView(row)
        }
    }

    private fun buildBanner(): View {
        banner = TextView(this).apply {
            visibility = View.GONE
            setBackgroundColor(COLOR_WARN_BG)
            setTextColor(COLOR_WARN_TEXT)
            textSize = 12f
            setPadding(dp(14), dp(10), dp(14), dp(10))
        }
        return banner
    }

    private fun buildWebViewHost(): View {
        webView = WebView(this)
        configureWebView(webView)
        return FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            addView(
                webView,
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
            )
        }
    }

    private fun buildBottomBar(): View {
        val scanButton = Button(this).apply {
            text = "扫描本页券包"
            isAllCaps = false
            textSize = 13f
            minHeight = dp(44)
            setTextColor(COLOR_INK)
            backgroundTintList = ColorStateList.valueOf(COLOR_CHIP)
            setOnClickListener { scanCoupons() }
        }
        claimButton = Button(this).apply {
            text = "领一张免费券"
            isAllCaps = false
            textSize = 13f
            minHeight = dp(44)
            setTextColor(0xFFFFFFFF.toInt())
            backgroundTintList = ColorStateList.valueOf(COLOR_BRAND)
            setOnClickListener { claimOneFreeCoupon() }
        }
        val finishButton = Button(this).apply {
            text = "完成并返回"
            isAllCaps = false
            textSize = 13f
            minHeight = dp(44)
            setTextColor(COLOR_INK)
            backgroundTintList = ColorStateList.valueOf(0xFFE6DFD1.toInt())
            setOnClickListener { finishWithResult() }
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(0xFFF3EEE3.toInt())
            setPadding(dp(8), dp(8), dp(8), dp(8))
        }
        listOf(scanButton, claimButton, finishButton).forEach { button ->
            bar.addView(
                button,
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = dp(4)
                    marginEnd = dp(4)
                },
            )
        }
        return bar
    }

    // -----------------------------------------------------------------------
    // WebView：安全设置 + 导航白名单
    // -----------------------------------------------------------------------

    private fun configureWebView(view: WebView) {
        val settings: WebSettings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.setSupportMultipleWindows(false)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.mediaPlaybackRequiresUserGesture = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.userAgentString = MOBILE_UA

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)

        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return handleNavigation(request.url?.toString() ?: "")
            }

            @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                return handleNavigation(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                if (needVerify) return
                evaluateScript(buildVerifyCheckScript()) { raw ->
                    val detect = parseJsonObject(raw)
                    if (detect == null) {
                        // fail-closed：脚本无返回 / 返回 null / 非法 JSON 时一律当成不可信，
                        // 保守停止自动点击，绝不静默当作「没有验证」继续操作。
                        markNeedVerify("unknown")
                    } else if (detect.optBoolean("needVerify") == true) {
                        markNeedVerify(detect.optString("reason"))
                    }
                }
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                // 服务端 302 落到支付 / 下单页时，shouldOverrideUrlLoading 不一定会被调用，
                // 这里再兜一层：主线页面一旦越界立刻停止加载。
                if (isBlockedPage(url)) {
                    view.stopLoading()
                    toast("已拦截支付 / 下单页面，今次领券到此为止")
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame) {
                    toast("页面加载失败（${error.errorCode}），请检查网络后重试")
                }
            }
        }
    }

    /** 只判风险、不弹提示：给 onPageStarted 兜底用。 */
    private fun isBlockedPage(rawUrl: String): Boolean {
        val lower = rawUrl.lowercase(Locale.US)
        // WebView 自身的空白页不算越界
        if (lower.startsWith("about:") || lower.startsWith("javascript:") || lower.startsWith("data:")) return false
        if (BLOCKED_SCHEMES.any { lower.startsWith(it) }) return true
        val uri = try {
            Uri.parse(rawUrl)
        } catch (error: Exception) {
            return true
        }
        if (uri.scheme?.lowercase(Locale.US) != "https") return true
        if (!isAllowedHost(uri.host ?: "")) return true
        val path = (uri.path ?: "").lowercase(Locale.US)
        return BLOCKED_PATH_FRAGMENTS.any { path.contains(it) }
    }

    /** URL 级硬护栏：只放行白名单 https 页面，支付 / 下单 / App 唤起一律拦截。 */
    private fun handleNavigation(rawUrl: String): Boolean {
        val lower = rawUrl.lowercase(Locale.US)
        for (scheme in BLOCKED_SCHEMES) {
            if (lower.startsWith(scheme)) {
                toast("已拦截 App 唤起跳转（${scheme.removeSuffix("://")}）")
                return true
            }
        }
        val uri = try {
            Uri.parse(rawUrl)
        } catch (error: Exception) {
            toast("已拦截无法识别的链接")
            return true
        }
        if (uri.scheme?.lowercase(Locale.US) != "https") {
            toast("已拦截非 HTTPS 链接")
            return true
        }
        if (!isAllowedHost(uri.host ?: "")) {
            toast("已拦截站外链接（仅允许拼多多官方域名）")
            return true
        }
        val path = (uri.path ?: "").lowercase(Locale.US)
        for (fragment in BLOCKED_PATH_FRAGMENTS) {
            if (path.contains(fragment)) {
                toast("已拦截支付 / 下单页面，今次领券到此为止")
                return true
            }
        }
        return false
    }

    // -----------------------------------------------------------------------
    // 脚本执行与安全动作
    // -----------------------------------------------------------------------

    private fun evaluateScript(script: String, callback: (String?) -> Unit) {
        if (isFinishing || isDestroyed) return
        try {
            webView.evaluateJavascript(script) { value ->
                runOnUiThread {
                    if (!isFinishing && !isDestroyed) callback(value)
                }
            }
        } catch (error: Exception) {
            if (!isFinishing && !isDestroyed) callback(null)
        }
    }

    /** evaluateJavascript 回来的是 JSON 编码后的字符串，这里解一层再当 JSON 解析。 */
    private fun decodeJsString(raw: String?): String {
        if (raw.isNullOrEmpty() || raw == "null") return ""
        return try {
            when (val decoded = JSONTokener(raw).nextValue()) {
                is String -> decoded
                else -> decoded?.toString() ?: ""
            }
        } catch (error: Exception) {
            raw
        }
    }

    private fun parseJsonObject(raw: String?): JSONObject? {
        val text = decodeJsString(raw)
        if (text.isEmpty()) return null
        return try {
            JSONObject(text)
        } catch (error: Exception) {
            null
        }
    }

    private fun markNeedVerify(reason: String?) {
        needVerify = true
        verifyReason = reason ?: "unknown"
        val label = when (verifyReason) {
            "slider" -> "滑块验证"
            "captcha" -> "图形验证码"
            "risk_control" -> "风控安全验证"
            "unusual_traffic" -> "访问过于频繁"
            else -> "安全验证"
        }
        banner.text = "检测到$label，已暂停自动点击，请手动完成验证后再继续"
        banner.visibility = View.VISIBLE
        claimButton.backgroundTintList = ColorStateList.valueOf(COLOR_WARN_TEXT)
        toast("检测到安全验证，已停止自动操作")
    }

    private fun ensureLoaded(): Boolean {
        if (webView.url == null) {
            toast("页面还在加载，请稍候再试")
            return false
        }
        return true
    }

    private fun scanCoupons() {
        if (!ensureLoaded()) return
        if (needVerify) {
            toast("检测到安全验证，请先手动完成验证")
            return
        }
        evaluateScript(buildScanCouponsScript()) { raw ->
            val text = decodeJsString(raw)
            val cards = try {
                JSONArray(text)
            } catch (error: Exception) {
                JSONArray()
            }
            while (rawCouponCards.length() > 0) rawCouponCards.remove(0)
            for (index in 0 until cards.length()) {
                rawCouponCards.put(cards.optString(index))
            }
            toast(
                if (rawCouponCards.length() > 0) {
                    "本页发现 ${rawCouponCards.length()} 条券卡片文案"
                } else {
                    "本页没扫描到券卡片，换个入口再试"
                },
            )
        }
    }

    private fun claimOneFreeCoupon() {
        if (busy) return
        if (!ensureLoaded()) return
        if (needVerify) {
            toast("检测到安全验证，请先手动完成验证")
            return
        }
        busy = true
        claimButton.isEnabled = false
        evaluateScript(buildClaimOneFreeCouponScript()) { raw ->
            val payload = parseJsonObject(raw)
            if (payload == null) {
                // fail-closed：拿不到有效结果就不点击，并如实记录失败。
                recordClaim("failed", "页面脚本未返回有效结果，已保守停止自动操作")
                finishClaimAttempt()
                return@evaluateScript
            }
            val clicked = payload?.optBoolean("clicked") == true
            val hitVerify = payload?.optBoolean("needVerify") == true
            val reason = payload?.optString("reason") ?: "unknown"
            val buttonText = payload?.optString("buttonText") ?: ""
            if (hitVerify) markNeedVerify(reason)
            when {
                hitVerify -> {
                    recordClaim("need_verify", "点击前命中安全验证（$reason），已停止自动操作")
                    finishClaimAttempt()
                }

                !clicked -> {
                    val status = when (reason) {
                        "no_safe_button" -> "no_coupon_found"
                        "text_changed" -> "skipped"
                        else -> "failed"
                    }
                    recordClaim(
                        status,
                        when (reason) {
                            "no_safe_button" -> "本页没有可安全点击的免费领券按钮"
                            "text_changed" -> "按钮文案在点击前发生变化，已放弃点击"
                            "not_clickable" -> "按钮不可点击，已放弃"
                            "no_document" -> "页面尚未就绪，已放弃"
                            else -> "本次未点击任何按钮（$reason）"
                        },
                    )
                    finishClaimAttempt()
                }

                else -> {
                    toast("已点击「$buttonText」，正在复查结果…")
                    webView.postDelayed({
                        if (isFinishing || isDestroyed) return@postDelayed
                        verifyClaimResult(buttonText)
                    }, 900)
                }
            }
        }
    }

    private fun verifyClaimResult(buttonText: String) {
        evaluateScript(buildPostClaimCheckScript()) { raw ->
            val payload = parseJsonObject(raw)
            if (payload == null) {
                // fail-closed：复查结果不可解析时不能当成领取成功，交由用户人工核对。
                recordClaim("failed", "领券结果无法确认（脚本未返回有效结果），请人工核对券包")
                finishClaimAttempt()
                return@evaluateScript
            }
            if (payload?.optBoolean("needVerify") == true) {
                markNeedVerify(payload.optString("reason"))
                recordClaim("need_verify", "点击「$buttonText」后出现安全验证，已停止自动操作")
            } else {
                val status = payload?.optString("status") ?: "unknown"
                when (status) {
                    "claimed" -> recordClaim("claimed", "已领取「$buttonText」")
                    "failed" -> recordClaim("failed", "领取失败：活动太火爆 / 已抢光，请稍后再试")
                    else -> recordClaim("claimed", "已点击「$buttonText」，未检测到失败提示，请人工确认券包")
                }
            }
            finishClaimAttempt()
        }
    }

    private fun finishClaimAttempt() {
        busy = false
        claimButton.isEnabled = true
        if (!needVerify) {
            claimButton.backgroundTintList = ColorStateList.valueOf(COLOR_BRAND)
        }
    }

    private fun recordClaim(status: String, message: String) {
        if (claimResults.length() >= 40) claimResults.remove(0)
        claimResults.put(
            JSONObject().apply {
                put("id", java.util.UUID.randomUUID().toString())
                put("at", nowIso())
                put("entry", currentEntry)
                put("status", status)
                put("message", message)
                put("gameSlug", JSONObject.NULL)
            },
        )
    }

    // -----------------------------------------------------------------------
    // 生命周期与回传
    // -----------------------------------------------------------------------

    private fun finishWithResult() {
        val session = PddWebViewPlugin.readSession()
        val data = Intent().apply {
            putExtra(EXTRA_ENTRY, currentEntry)
            putExtra(EXTRA_RAW_CARDS, rawCouponCards.toString())
            putExtra(EXTRA_CLAIM_RESULTS, claimResults.toString())
            putExtra(EXTRA_NEED_VERIFY, needVerify)
            putExtra(EXTRA_VERIFY_REASON, verifyReason)
            putExtra(EXTRA_ACCOUNT_LABEL, session.accountLabel)
            putExtra(EXTRA_LOGGED_IN, session.loggedIn)
        }
        CookieManager.getInstance().flush()
        setResult(RESULT_OK, data)
        finish()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onPause() {
        if (::webView.isInitialized) webView.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            try {
                (webView.parent as? ViewGroup)?.removeView(webView)
                webView.stopLoading()
                webView.destroy()
            } catch (error: Exception) {
                // WebView 已销毁时忽略
            }
        }
        super.onDestroy()
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}
