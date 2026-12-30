package cc.cardradar.mobile

import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
import android.widget.ScrollView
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
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 内置拼多多领券浏览器（纯代码布局，不引入任何第三方 UI / 自动化依赖）。
 *
 * 三条硬护栏（与 `pdd-guardrails.ts` 同口径，全部在原生 Kotlin 里再落一遍）：
 * 1. **只领免费券**：命中「支付 / 付款 / 下单 / 购买 / 结算 / 开通 / 续费 / 自动扣费 / 试用 /
 *    体验卡 / 省钱月卡 / 月卡 / 会员 / 年卡 / 季卡 / 连续包月 / 免密 / 先用后付 / 充值 /
 *    积分兑换 / 加购 / 购物车」的按钮一律不点；按钮文案与父级券卡片文案双重校验，
 *    每次最多点 1 个明确免费领券按钮，点击前实时复读文案。
 * 2. **遇验证即停**：URL、可见文本、验证码 DOM 控件任一层命中，立刻置 `needVerify = true`
 *    并停止所有自动点击，等用户手动完成验证（绝不自动拖拽滑块、绝不重试绕过）。
 * 3. **不离开白名单**：只放行 `https://` + 拼多多域名，支付 / 下单路径和 App 唤起协议直接拦截。
 *
 * 平板横屏（screenWidthDp >= 720 且横屏）使用左右分栏：左侧居中 500dp WebView 容器，
 * 右侧 300dp 固定控制栏；手机竖屏保持顶栏 + 横向入口条 + 全宽 WebView + 底部操作栏。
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
        const val EXTRA_AUTO_SWEEP = "autoSweep"

        // AppCompat 主题色常量；Long 字面量转 Int 用 val（const 只保留纯字符串 / 整型字面量）。
        private val COLOR_BRAND = 0xFFE60012.toInt()
        private val COLOR_PAPER = 0xFFFBF8F1.toInt()
        private val COLOR_SURFACE = 0xFFFFFDF8.toInt()
        private val COLOR_INK = 0xFF171512.toInt()
        private val COLOR_MUTED = 0xFF6B655B.toInt()
        private val COLOR_CHIP = 0xFFF1ECE1.toInt()
        private val COLOR_LINE = 0xFFE2DACB.toInt()
        private val COLOR_WARN_BG = 0xFFFFEDD5.toInt()
        private val COLOR_WARN_TEXT = 0xFFB45309.toInt()

        /** 移动端标准 UA：避免桌面 UA 触发非常规风控组合。 */
        private const val MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) " +
                "Chrome/126.0.0.0 Mobile Safari/537.36"

        // 仅这几个固定入口，全部是 https://mobile.yangkeduo.com 下现网实测存活的免费页面。
        // 旧占位地址（brand_subsidy_activity.html / coupon_center.html / checkin_page.html /
        // egg_smash_page.html）会 404 后被 302 到 portal.html，必须使用下面的真实地址。
        private const val URL_SUBSIDY = "https://mobile.yangkeduo.com/brand_activity_subsidy.html"
        private const val URL_COUPON_CENTER =
            "https://mobile.yangkeduo.com/psnl_coupon_center.html?scene_group=10&source=18"
        private const val URL_CHECKIN =
            "https://mobile.yangkeduo.com/havana_mianfei_packet.html?_pdd_fs=1&_pdd_tc=676666&_pdd_sbs=1"
        private const val URL_EGG_SMASH =
            "https://mobile.yangkeduo.com/attendance.html?type=1&id=192070&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1"
        private const val URL_LOGIN = "https://mobile.yangkeduo.com/login.html"

        // Android 官方平板标准 sw600dp：小米平板等 640dp 竖屏也要立即进入平板布局。
        private const val TABLET_MIN_WIDTH_DP = 600
        private const val MAX_SWEEP_PER_PAGE = 12
        private const val SWEEP_INTERVAL_MS = 1800L
        private const val POST_CLAIM_WAIT_MS = 900L
        private const val PAGE_RENDER_WAIT_MS = 1200L
        private const val BETWEEN_ENTRY_WAIT_MS = 600L
        private const val AUTO_FINISH_WAIT_MS = 1500L
        private const val MAX_PROGRESS_CHARS = 6000
        private const val MAX_RAW_CARDS = 200

        private val ALLOWED_HOSTS = listOf("yangkeduo.com", "pinduoduo.com", "pddpic.com")

        /** App 唤起协议：领券流程里一律不需要，出现即拦截。 */
        private val BLOCKED_SCHEMES = listOf(
            "alipays://", "alipay://", "weixin://", "wechat://", "pinduoduo://", "intent://", "openapp://",
        )

        /** 支付 / 下单 / 收银台 / 省钱月卡路径：即使是白名单域名也不允许继续导航。 */
        private val BLOCKED_PATH_FRAGMENTS = listOf(
            "/hub_monthly_card",
            "/monthly_card",
            "/deposit",
            "/order_checkout",
            "/pay",
            "/cashier",
            "/confirm_order",
        )

        private data class QuickEntry(val id: String, val label: String, val url: String)

        /** 4 个免费入口；登录页只作为会话切换，不参与自动巡航。 */
        private val FREE_ENTRIES = listOf(
            QuickEntry("brand_subsidy_activity", "百亿补贴", URL_SUBSIDY),
            QuickEntry("coupon_center", "领券中心", URL_COUPON_CENTER),
            QuickEntry("checkin_page", "每日签到", URL_CHECKIN),
            QuickEntry("egg_smash_page", "超级满减红包", URL_EGG_SMASH),
        )

        private val LOGIN_ENTRY = QuickEntry("login", "登录页", URL_LOGIN)

        /** 一键巡航顺序：百亿补贴 → 领券中心 → 每日签到 → 超级满减。 */
        private val CRUISE_ENTRIES = listOf(
            "brand_subsidy_activity",
            "coupon_center",
            "checkin_page",
            "egg_smash_page",
        )

        private fun entryLabel(entry: String): String = when (entry) {
            "brand_subsidy_activity" -> "百亿补贴活动页"
            "coupon_center" -> "领券中心"
            "checkin_page" -> "每日签到"
            "egg_smash_page" -> "超级满减红包"
            "login", "personal_center" -> "拼多多登录页"
            "monthly_card" -> "省钱月卡"
            else -> "领券中心"
        }

        /** entry → 固定入口的映射：月卡等付费入口不直达，统一回落到领券中心。 */
        private fun resolveEntry(entry: String?): Pair<String, String> = when (entry) {
            "brand_subsidy_activity" -> "brand_subsidy_activity" to URL_SUBSIDY
            "coupon_center" -> "coupon_center" to URL_COUPON_CENTER
            "checkin_page" -> "checkin_page" to URL_CHECKIN
            "egg_smash_page" -> "egg_smash_page" to URL_EGG_SMASH
            "personal_center" -> "login" to URL_LOGIN
            "login" -> "login" to URL_LOGIN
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
    { re: new RegExp("系统繁忙|系统开小差|操作频繁|访问频繁|请求过于频繁"), reason: "unusual_traffic" },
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
  if (out.length < 5 && doc.body) {
    var lines = cardradarVisibleText(doc.body).split(/\n+/);
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      push(lines[lineIndex]);
      if (out.length >= 80) break;
    }
  }
  return JSON.stringify(out);
})()
"""

        /**
         * 领 1 张明确免费券：先查验证，再点 1 个按钮，点前复读文案。
         *
         * 同时扫描按钮与可见叶子 div / span（拼多多 H5 大量不用 `<button>`），
         * 按钮文案与父级券卡片文案双重校验，点击后打 `data-cardradar-tried` 标记。
         */
        private fun buildClaimOneFreeCouponScript(): String =
            SCRIPT_PRELUDE + verifyGuardSource() + """
  var CARDRADAR_UNSAFE = new RegExp("支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|会员|年卡|季卡|连续包月|免密|先用后付|充值|积分兑换|兑\\s*换|消耗\\s*\\d+\\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车", "i");
  var CARDRADAR_SAFE_PHRASES = ["立即领取", "免费领取", "免费领", "点击领取", "一键领取", "一键领券", "领取优惠券", "领券", "立即领券", "领消费券", "立即抢券", "抢券", "去领取", "领补贴券", "立即签到", "每日签到", "签到领红包", "领取红包", "砸金蛋", "领取"];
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
  function cardradarIsLeaf(node) {
    if (!node) return false;
    var tag = '';
    try { tag = (node.tagName || '').toUpperCase(); } catch (error) { tag = ''; }
    if (tag !== 'DIV' && tag !== 'SPAN') return true;
    try {
      if (node.children && node.children.length > 0) return false;
    } catch (error) { return false; }
    return true;
  }
  function cardradarCardText(node) {
    var pieces = [];
    var current = node;
    for (var depth = 0; depth < 3 && current; depth += 1) {
      var value = cardradarVisibleText(current).replace(/\s+/g, ' ').trim();
      if (value && value.length <= 200) pieces.push(value);
      current = current.parentElement;
    }
    return pieces.join(' ');
  }
  function cardradarTried(node) {
    try {
      return Boolean(node.getAttribute && node.getAttribute('data-cardradar-tried') === '1');
    } catch (error) { return false; }
  }
  function cardradarMarkTried(node) {
    try {
      if (typeof node.setAttribute === 'function') node.setAttribute('data-cardradar-tried', '1');
    } catch (error) { /* 只读 DOM 上打标记失败不影响本次点击 */ }
  }
  // 返回 null 表示继续找下一个；返回对象表示本次调用到此结束。
  function cardradarTryClick(node) {
    if (!node || cardradarTried(node)) return null;
    if (!cardradarIsLeaf(node)) return null;
    var text = cardradarVisibleText(node).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    if (!isSafeFreeClaimButton(text)) return null;
    var cardText = cardradarCardText(node);
    // 双重校验：按钮文案与卡片文案任一命中付费 / 下单 / 会员等禁区都不点。
    if (isUnsafeClaimButton(cardText)) return null;
    // 点击前实时复核：先复核验证状态，再复核按钮文案，任一变化都不点。
    var liveDetect = cardradarDetectVerify();
    if (liveDetect.needVerify) {
      return { clicked: false, needVerify: true, reason: liveDetect.reason || 'unknown', buttonText: text };
    }
    var liveText = cardradarVisibleText(node).replace(/\s+/g, ' ').trim();
    if (liveText !== text || !isSafeFreeClaimButton(liveText)) {
      return { clicked: false, needVerify: false, reason: 'text_changed', buttonText: text };
    }
    if (isUnsafeClaimButton(cardradarCardText(node))) {
      return { clicked: false, needVerify: false, reason: 'unsafe_card', buttonText: text };
    }
    if (typeof node.click !== 'function') {
      return { clicked: false, needVerify: false, reason: 'not_clickable', buttonText: text };
    }
    // 点击前打标记：即使点击后页面卡住，也不会在同一页面反复点同一个按钮。
    cardradarMarkTried(node);
    node.click();
    var afterDetect = cardradarDetectVerify();
    return {
      clicked: true,
      needVerify: Boolean(afterDetect.needVerify),
      reason: afterDetect.needVerify ? afterDetect.reason || 'unknown' : 'clicked',
      buttonText: text
    };
  }
  // 第一轮：按钮与券卡片内的 div/span；第二轮：全页可见叶子 div/span 兜底。
  var selectors = [
    'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] div, [class*="coupon"] span, [class*="Coupon"] div, [class*="Coupon"] span, [class*="card"] div, [class*="card"] span',
    'div, span'
  ];
  for (var pass = 0; pass < selectors.length; pass += 1) {
    var nodes = doc.querySelectorAll(selectors[pass]);
    var limit = Math.min(nodes ? nodes.length : 0, pass === 0 ? 240 : 600);
    for (var index = 0; index < limit; index += 1) {
      var result = cardradarTryClick(nodes[index]);
      if (result) return JSON.stringify(result);
    }
  }
  return JSON.stringify({ clicked: false, needVerify: false, reason: 'no_safe_button', buttonText: '' });
})()
"""

        /** 点击后 900ms 复查：先看是否触发验证，再看成功 / 失败提示（含系统繁忙）。 */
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
  var success = /已领取|去使用|领取成功|已发放|签到成功|已签到|砸蛋成功|领取红包成功/.test(text);
  var failure = /活动太火爆|已抢光|已领完|请稍后再试|暂不可领|系统繁忙|系统开小差/.test(text);
  return JSON.stringify({
    needVerify: false,
    reason: null,
    success: success,
    failure: failure,
    status: failure ? 'failed' : (success ? 'claimed' : 'unknown')
  });
})()
"""

        /** 适度向下轻滚，发现首屏之外的券卡片；失败不影响后续动作。 */
        private fun buildLightScrollScript(): String =
            SCRIPT_PRELUDE + """
  if (!doc) return JSON.stringify({ scrolled: false });
  try {
    var w = typeof window !== 'undefined' ? window : null;
    if (w && typeof w.scrollBy === 'function') {
      w.scrollBy(0, Math.round(((w.innerHeight || 720) * 0.6)));
    }
  } catch (error) { /* 滚动失败不阻断领券 */ }
  return JSON.stringify({ scrolled: true });
})()
"""
    }

    private lateinit var webView: WebView
    private lateinit var rootView: LinearLayout

    private var banner: TextView? = null
    private var statusView: TextView? = null
    private var progressView: TextView? = null
    private var progressScroll: ScrollView? = null
    private var cruiseButton: Button? = null
    private var sweepButton: Button? = null
    private var scanButton: Button? = null
    private var stopButton: Button? = null
    private var finishButton: Button? = null

    private val uiHandler = Handler(Looper.getMainLooper())
    private val rawCouponCards = JSONArray()
    private val claimResults = JSONArray()
    private val progressLog = StringBuilder()

    private var currentEntry: String = "coupon_center"
    private var needVerify = false
    private var verifyReason: String? = null
    private var autoRunning = false
    private var sweepRunning = false
    private var cruiseIndex = 0
    private var pageSweepClicks = 0
    private var awaitingCruisePage = false
    private var autoSweepRequested = false
    private var autoSweepStarted = false
    private var runGeneration = 0
    private var loginNotified = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = COLOR_BRAND
        val resolved = resolveEntry(intent?.getStringExtra(EXTRA_ENTRY))
        currentEntry = resolved.first
        autoSweepRequested = intent?.getBooleanExtra(EXTRA_AUTO_SWEEP, false) == true

        webView = WebView(this)
        configureWebView(webView)

        rootView = buildLayout()
        setContentView(rootView)
        restoreUiState()

        webView.loadUrl(resolved.second)
        if (autoSweepRequested) {
            appendProgress("页面就绪后将自动巡航 4 个免费入口…")
        }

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
    // 布局：手机竖屏 / 平板竖屏（单列）与平板横屏（左右分栏）
    // -----------------------------------------------------------------------

    private fun dp(value: Int): Int = (resources.displayMetrics.density * value).roundToInt()

    private fun rounded(color: Int, radiusDp: Int): GradientDrawable = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radiusDp).toFloat()
    }

    private fun outlined(fill: Int, radiusDp: Int, strokeWidthDp: Int, strokeColor: Int): GradientDrawable =
        GradientDrawable().apply {
            setColor(fill)
            cornerRadius = dp(radiusDp).toFloat()
            setStroke(dp(strokeWidthDp), strokeColor)
        }

    private fun isTablet(): Boolean =
        resources.configuration.screenWidthDp >= TABLET_MIN_WIDTH_DP

    private fun isTabletLandscape(): Boolean =
        isTablet() && resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE

    private fun buildLayout(): LinearLayout {
        statusView = null
        progressView = null
        progressScroll = null
        val split = isTabletLandscape()
        val container = LinearLayout(this).apply {
            orientation = if (split) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
            setBackgroundColor(COLOR_PAPER)
        }
        if (split) {
            container.addView(
                buildWebColumn(),
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f),
            )
            container.addView(
                buildControlColumn(),
                LinearLayout.LayoutParams(dp(300), ViewGroup.LayoutParams.MATCH_PARENT),
            )
        } else {
            container.addView(buildHeader())
            container.addView(buildQuickEntryRow())
            container.addView(buildBanner())
            container.addView(
                buildWebViewHost(),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
            )
            container.addView(buildPhoneActionBar())
        }
        return container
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

    private fun buildQuickEntryRow(): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }
        (FREE_ENTRIES + LOGIN_ENTRY).forEach { entry ->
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
                    setOnClickListener { navigateToEntry(entry.id) }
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
        val view = TextView(this).apply {
            visibility = if (needVerify) View.VISIBLE else View.GONE
            if (needVerify) text = verifyBannerText()
            setBackgroundColor(COLOR_WARN_BG)
            setTextColor(COLOR_WARN_TEXT)
            textSize = 12f
            setPadding(dp(14), dp(10), dp(14), dp(10))
        }
        banner = view
        return view
    }

    private fun buildWebViewHost(): FrameLayout {
        val host = FrameLayout(this)
        (webView.parent as? ViewGroup)?.removeView(webView)
        host.addView(
            webView,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        return host
    }

    /** 平板横屏左栏：柔和米白底 + 居中、限宽 500dp 的 WebView 容器。 */
    private fun buildWebColumn(): View {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(COLOR_PAPER)
            setPadding(dp(16), dp(12), dp(16), dp(12))
        }
        val available = resources.displayMetrics.widthPixels - dp(300) - dp(56)
        val webWidth = min(dp(500), max(dp(280), available))
        val frame = FrameLayout(this).apply {
            background = outlined(COLOR_SURFACE, 12, 1, COLOR_LINE)
            setPadding(dp(1), dp(1), dp(1), dp(1))
            addView(
                buildWebViewHost(),
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
            )
        }
        column.addView(
            frame,
            LinearLayout.LayoutParams(webWidth, ViewGroup.LayoutParams.MATCH_PARENT).apply {
                topMargin = dp(4)
                bottomMargin = dp(4)
            },
        )
        return column
    }

    /** 平板横屏右栏：300dp 固定控制栏（入口 / 登录 / 进度 / 主操作）。 */
    private fun buildControlColumn(): View {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(COLOR_CHIP)
        }
        column.addView(buildHeader())
        column.addView(buildBanner())

        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }

        val entryStatus = TextView(this).apply {
            text = "当前入口：${entryLabel(currentEntry)}"
            setTextColor(COLOR_MUTED)
            textSize = 11.5f
            setPadding(0, 0, 0, dp(6))
        }
        statusView = entryStatus
        body.addView(entryStatus)

        body.addView(sectionLabel("免费入口（4 个）"))
        body.addView(buildFreeEntriesGrid())

        createActionButtons()
        body.addView(
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                addView(
                    buildActionButton("登录页切换", false) { navigateToEntry("login") },
                    LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginEnd = dp(6)
                    },
                )
                addView(
                    stopButton!!,
                    LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
                )
            },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                .apply { topMargin = dp(8) },
        )

        body.addView(sectionLabel("实时进度 / 状态"))

        val logView = TextView(this).apply {
            text = progressLog.toString()
            setTextColor(COLOR_MUTED)
            textSize = 11.5f
            setLineSpacing(dp(2).toFloat(), 1f)
            setPadding(dp(8), dp(8), dp(8), dp(8))
        }
        progressView = logView
        val logScroll = ScrollView(this).apply {
            background = rounded(COLOR_SURFACE, 8)
            addView(
                logView,
                ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
            )
        }
        progressScroll = logScroll
        body.addView(
            logScroll,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f).apply {
                topMargin = dp(4)
                bottomMargin = dp(8)
            },
        )

        listOfNotNull(cruiseButton, sweepButton, scanButton, finishButton).forEach { button ->
            body.addView(
                button,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                    .apply { topMargin = dp(6) },
            )
        }

        column.addView(body, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        return column
    }

    private fun buildFreeEntriesGrid(): View {
        val grid = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        FREE_ENTRIES.chunked(2).forEachIndexed { rowIndex, entries ->
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            entries.forEachIndexed { index, entry ->
                row.addView(
                    buildActionButton(entry.label, false) { navigateToEntry(entry.id) },
                    LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginStart = if (index == 0) 0 else dp(6)
                        marginEnd = if (index == entries.lastIndex) 0 else dp(6)
                    },
                )
            }
            grid.addView(
                row,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                    .apply { topMargin = if (rowIndex == 0) 0 else dp(6) },
            )
        }
        return grid
    }

    private fun buildPhoneActionBar(): View {
        createActionButtons()
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFFF3EEE3.toInt())
            setPadding(dp(8), dp(6), dp(8), dp(8))
        }
        bar.addView(
            buttonRow(listOfNotNull(cruiseButton, sweepButton)),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
        )
        bar.addView(
            buttonRow(listOfNotNull(scanButton, stopButton, finishButton)),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                .apply { topMargin = dp(6) },
        )
        return bar
    }

    private fun buttonRow(buttons: List<Button>): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        buttons.forEachIndexed { index, button ->
            addView(
                button,
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = if (index == 0) 0 else dp(4)
                    marginEnd = if (index == buttons.lastIndex) 0 else dp(4)
                },
            )
        }
    }

    private fun createActionButtons() {
        cruiseButton = buildActionButton("一键巡航 4 入口", true) { startCruise() }
        sweepButton = buildActionButton("领本页全部免费券", false) { startManualSweep() }
        scanButton = buildActionButton("扫描本页券包", false) { scanCoupons() }
        stopButton = buildStopButton()
        finishButton = buildActionButton("完成并返回", false) { finishWithResult() }
    }

    private fun buildActionButton(text: String, primary: Boolean, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            isAllCaps = false
            textSize = 13f
            minHeight = dp(44)
            setTextColor(if (primary) 0xFFFFFFFF.toInt() else COLOR_INK)
            backgroundTintList = ColorStateList.valueOf(if (primary) COLOR_BRAND else COLOR_CHIP)
            setOnClickListener { onClick() }
        }

    private fun buildStopButton(): Button =
        buildActionButton("停止", false) { stopAuto("已手动停止自动操作") }.apply {
            backgroundTintList = ColorStateList.valueOf(COLOR_WARN_BG)
            setTextColor(COLOR_WARN_TEXT)
            isEnabled = false
        }

    private fun sectionLabel(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(COLOR_MUTED)
        textSize = 11.5f
        setPadding(0, dp(8), 0, dp(2))
    }

    /** 重新挂载布局后恢复横幅、进度与按钮可用状态。 */
    private fun restoreUiState() {
        banner?.let {
            if (needVerify) {
                it.text = verifyBannerText()
                it.visibility = View.VISIBLE
            } else {
                it.visibility = View.GONE
            }
        }
        progressView?.text = progressLog.toString()
        statusView?.text = "当前入口：${entryLabel(currentEntry)}"
        updateBusyUi()
        progressScroll?.post { progressScroll?.fullScroll(View.FOCUS_DOWN) }
    }

    private fun updateBusyUi() {
        val running = autoRunning || sweepRunning
        val locked = running || needVerify
        cruiseButton?.isEnabled = !locked
        sweepButton?.isEnabled = !locked
        scanButton?.isEnabled = !running
        stopButton?.isEnabled = running
        finishButton?.isEnabled = true
        if (cruiseButton != null) {
            cruiseButton?.backgroundTintList =
                ColorStateList.valueOf(if (locked) 0xFFE6DFD1.toInt() else COLOR_BRAND)
        }
        if (sweepButton != null) {
            sweepButton?.backgroundTintList =
                ColorStateList.valueOf(if (needVerify) COLOR_WARN_TEXT else COLOR_CHIP)
        }
        statusView?.text = "当前入口：${entryLabel(currentEntry)}"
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
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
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
                // 登录页跳走且本机 Cookie 已生效时，给一次明确的登录成功反馈（只提示一次）。
                if (
                    currentEntry == "login" &&
                    !loginNotified &&
                    !url.contains("login.html") &&
                    PddWebViewPlugin.readSession().loggedIn
                ) {
                    loginNotified = true
                    appendProgress("已登录拼多多！可直接点「一键巡航 4 入口」或「完成并返回」")
                    toast("已登录拼多多，可开始领券或返回应用")
                }
                if (needVerify) return
                evaluateScript(buildVerifyCheckScript()) { raw ->
                    val detect = parseJsonObject(raw)
                    if (detect == null) {
                        // fail-closed：脚本无返回 / 返回 null / 非法 JSON 时一律当成不可信，
                        // 保守停止自动点击，绝不静默当作「没有验证」继续操作。
                        markNeedVerify("unknown")
                        return@evaluateScript
                    }
                    if (detect.optBoolean("needVerify") == true) {
                        markNeedVerify(detect.optString("reason"))
                        return@evaluateScript
                    }
                    if (autoSweepRequested && !autoSweepStarted) {
                        autoSweepStarted = true
                        appendProgress("页面渲染就绪，等待 ${PAGE_RENDER_WAIT_MS}ms 后开始 4 入口巡航…")
                        schedule(PAGE_RENDER_WAIT_MS) {
                            if (autoSweepRequested && !needVerify && !autoRunning) startCruise()
                        }
                        return@evaluateScript
                    }
                    if (awaitingCruisePage) {
                        val token = runGeneration
                        awaitingCruisePage = false
                        schedule(PAGE_RENDER_WAIT_MS) {
                            if (token == runGeneration) continueCruisePage(token)
                        }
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
    // 脚本执行、进度与安全动作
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

    private fun parseJsonArray(raw: String?): JSONArray {
        val text = decodeJsString(raw)
        if (text.isEmpty()) return JSONArray()
        return try {
            JSONArray(text)
        } catch (error: Exception) {
            JSONArray()
        }
    }

    private fun schedule(delayMs: Long, action: () -> Unit) {
        uiHandler.postDelayed({
            if (isFinishing || isDestroyed) return@postDelayed
            action()
        }, delayMs)
    }

    private fun appendProgress(line: String) {
        val stamp = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
        progressLog.append('[').append(stamp).append("] ").append(line).append('\n')
        if (progressLog.length > MAX_PROGRESS_CHARS) {
            progressLog.delete(0, progressLog.length - MAX_PROGRESS_CHARS)
        }
        progressView?.text = progressLog.toString()
        progressScroll?.post { progressScroll?.fullScroll(View.FOCUS_DOWN) }
    }

    private fun verifyLabel(reason: String?): String = when (reason) {
        "slider" -> "滑块验证"
        "captcha" -> "图形验证码"
        "risk_control" -> "风控安全验证"
        "unusual_traffic" -> "系统繁忙 / 访问频繁"
        else -> "安全验证"
    }

    private fun verifyBannerText(): String {
        val label = verifyLabel(verifyReason)
        return "检测到$label，已暂停自动点击，请手动完成验证后再继续"
    }

    private fun markNeedVerify(reason: String?) {
        needVerify = true
        verifyReason = reason ?: "unknown"
        // 任何往后排队的自动动作都立即失效，绝不自动重试或绕过验证。
        runGeneration += 1
        autoRunning = false
        sweepRunning = false
        awaitingCruisePage = false
        autoSweepRequested = false
        banner?.let {
            it.text = verifyBannerText()
            it.visibility = View.VISIBLE
        }
        appendProgress("检测到${verifyLabel(verifyReason)}，已停止全部自动操作")
        updateBusyUi()
        toast("检测到安全验证，已停止自动操作")
    }

    private fun ensureLoaded(): Boolean {
        if (webView.url == null) {
            toast("页面还在加载，请稍候再试")
            return false
        }
        return true
    }

    private fun navigateToEntry(entry: String) {
        if (autoRunning || sweepRunning) {
            stopAuto("已手动切换入口，自动操作已停止")
        }
        autoSweepRequested = false
        awaitingCruisePage = false
        currentEntry = resolveEntry(entry).first
        statusView?.text = "当前入口：${entryLabel(currentEntry)}"
        webView.loadUrl(resolveEntry(entry).second)
    }

    /** 只读扫描并合并去重当前页券卡片。 */
    private fun scanCoupons() {
        if (!ensureLoaded()) return
        if (needVerify) {
            toast("检测到安全验证，请先手动完成验证")
            return
        }
        if (autoRunning || sweepRunning) {
            toast("自动操作进行中，请先点「停止」再扫描")
            return
        }
        evaluateScript(buildScanCouponsScript()) { raw ->
            val cards = parseJsonArray(raw)
            val added = mergeCouponCards(cards)
            appendProgress("本页扫描到 ${cards.length()} 条券卡片文案，新增 $added 条，累计 ${rawCouponCards.length()} 条")
            toast(
                if (rawCouponCards.length() > 0) {
                    "本页发现 ${cards.length()} 条，累计 ${rawCouponCards.length()} 条券卡片"
                } else {
                    "本页没扫描到券卡片，换个入口再试"
                },
            )
        }
    }

    /** 把扫描结果并入累计券卡片，按文案去重，最多保留 [MAX_RAW_CARDS] 条。 */
    private fun mergeCouponCards(cards: JSONArray): Int {
        val seen = HashSet<String>()
        for (index in 0 until rawCouponCards.length()) {
            seen.add(rawCouponCards.optString(index))
        }
        var added = 0
        for (index in 0 until cards.length()) {
            if (rawCouponCards.length() >= MAX_RAW_CARDS) break
            val text = cards.optString(index).trim()
            if (text.isEmpty() || seen.contains(text)) continue
            seen.add(text)
            rawCouponCards.put(text)
            added += 1
        }
        return added
    }

    // -----------------------------------------------------------------------
    // 一键巡航 4 入口
    // -----------------------------------------------------------------------

    private fun startCruise() {
        if (needVerify) {
            toast("检测到安全验证，请先手动完成验证")
            return
        }
        if (autoRunning || sweepRunning) return
        val session = PddWebViewPlugin.readSession()
        if (!session.loggedIn) {
            val requestedByApp = autoSweepRequested
            autoSweepRequested = false
            autoSweepStarted = true
            appendProgress("未登录，巡航已中止；请先在登录页扫码登录")
            toast("请先在登录页扫码登录，再启动巡航")
            updateBusyUi()
            if (requestedByApp) {
                recordClaim("skipped", "未登录，4 入口巡航已中止，请先扫码登录")
                schedule(600) { finishWithResult() }
            }
            return
        }
        autoSweepStarted = true
        autoRunning = true
        sweepRunning = false
        cruiseIndex = 0
        awaitingCruisePage = false
        val token = ++runGeneration
        updateBusyUi()
        appendProgress("开始 4 入口安全巡航：百亿补贴 → 领券中心 → 每日签到 → 超级满减")
        val firstEntry = CRUISE_ENTRIES[0]
        val currentUrl = webView.url ?: ""
        if (currentEntry == firstEntry && currentUrl.startsWith(resolveEntry(firstEntry).second)) {
            appendProgress("入口 1/${CRUISE_ENTRIES.size}（${entryLabel(firstEntry)}）已就绪，开始安全领取…")
            continueCruisePage(token)
        } else {
            openCruiseStep(token)
        }
    }

    private fun openCruiseStep(token: Int) {
        if (token != runGeneration) return
        if (needVerify) {
            stopAuto("检测到安全验证，巡航已中止")
            return
        }
        if (cruiseIndex >= CRUISE_ENTRIES.size) {
            finishCruise(token)
            return
        }
        val entry = CRUISE_ENTRIES[cruiseIndex]
        currentEntry = resolveEntry(entry).first
        awaitingCruisePage = true
        statusView?.text = "当前入口：${entryLabel(currentEntry)}"
        appendProgress("打开入口 ${cruiseIndex + 1}/${CRUISE_ENTRIES.size}：${entryLabel(entry)}")
        webView.loadUrl(resolveEntry(entry).second)
    }

    /** 页面加载完毕、渲染 1200ms 后：先查登录 / 验证，再开始本页安全领取。 */
    private fun continueCruisePage(token: Int) {
        if (token != runGeneration) return
        if (needVerify) {
            stopAuto("检测到安全验证，巡航已中止")
            return
        }
        val session = PddWebViewPlugin.readSession()
        if (!session.loggedIn) {
            val requestedByApp = autoSweepRequested
            autoRunning = false
            awaitingCruisePage = false
            autoSweepRequested = false
            runGeneration += 1
            appendProgress("未登录，巡航已中止；请先在登录页扫码登录")
            toast("未登录，自动巡航已中止")
            updateBusyUi()
            if (requestedByApp) {
                recordClaim("skipped", "未登录，自动巡航已中止，请先扫码登录")
                schedule(600) { finishWithResult() }
            }
            return
        }
        beginSweep(token, cruise = true)
    }

    private fun advanceCruise(token: Int) {
        if (token != runGeneration) return
        cruiseIndex += 1
        if (cruiseIndex >= CRUISE_ENTRIES.size) {
            finishCruise(token)
            return
        }
        sweepRunning = false
        updateBusyUi()
        schedule(BETWEEN_ENTRY_WAIT_MS) { openCruiseStep(token) }
    }

    private fun finishCruise(token: Int) {
        if (token != runGeneration) return
        autoRunning = false
        sweepRunning = false
        awaitingCruisePage = false
        updateBusyUi()
        appendProgress("4 个入口巡航完成，累计合并 ${rawCouponCards.length()} 条券卡片")
        toast("巡航完成，正在把券包同步回应用…")
        if (autoSweepRequested) {
            appendProgress("即将自动返回并同步本机券包与领券日志…")
            schedule(AUTO_FINISH_WAIT_MS) {
                if (token == runGeneration && !needVerify) finishWithResult()
            }
        }
    }

    // -----------------------------------------------------------------------
    // 领本页全部免费券（每次间隔 1800ms，每页上限 12 次，遇验证即停）
    // -----------------------------------------------------------------------

    private fun startManualSweep() {
        if (needVerify) {
            toast("检测到安全验证，请先手动完成验证")
            return
        }
        if (autoRunning || sweepRunning) return
        if (!ensureLoaded()) return
        val token = ++runGeneration
        beginSweep(token, cruise = false)
    }

    private fun beginSweep(token: Int, cruise: Boolean) {
        sweepRunning = true
        pageSweepClicks = 0
        updateBusyUi()
        appendProgress("开始领取本页全部免费券（每页上限 $MAX_SWEEP_PER_PAGE 次，间隔 ${SWEEP_INTERVAL_MS}ms）")
        sweepNext(token, cruise)
    }

    private fun sweepNext(token: Int, cruise: Boolean) {
        if (token != runGeneration) return
        if (needVerify) return
        if (pageSweepClicks >= MAX_SWEEP_PER_PAGE) {
            finishPageSweep(token, cruise, "本页已达 $MAX_SWEEP_PER_PAGE 次上限，停止点击并扫描券卡片")
            return
        }
        evaluateScript(buildClaimOneFreeCouponScript()) { raw ->
            if (token != runGeneration) return@evaluateScript
            val payload = parseJsonObject(raw)
            if (payload == null) {
                // fail-closed：拿不到有效结果就不点击，并如实记录失败。
                recordClaim("failed", "页面脚本未返回有效结果，已保守停止自动操作")
                finishPageSweep(token, cruise, "脚本无有效返回，已停止本页操作")
                return@evaluateScript
            }
            val hitVerify = payload.optBoolean("needVerify")
            val reason = payload.optString("reason", "unknown")
            val buttonText = payload.optString("buttonText", "")
            when {
                hitVerify -> {
                    markNeedVerify(reason)
                    recordClaim("need_verify", "点击前命中安全验证（$reason），已停止自动操作")
                }

                payload.optBoolean("clicked") -> {
                    pageSweepClicks += 1
                    appendProgress("第 ${pageSweepClicks} 次点击「$buttonText」，等待复查结果…")
                    webView.postDelayed({
                        if (isFinishing || isDestroyed) return@postDelayed
                        verifySweepResult(token, cruise, buttonText)
                    }, POST_CLAIM_WAIT_MS)
                }

                else -> {
                    val status = when (reason) {
                        "no_safe_button", "unsafe_card" -> "no_coupon_found"
                        "text_changed", "not_clickable" -> "skipped"
                        else -> "failed"
                    }
                    val message = when (reason) {
                        "no_safe_button" -> "本页没有可安全点击的免费领券按钮"
                        "unsafe_card" -> "券卡片文案含付费 / 会员等禁区词，已跳过"
                        "text_changed" -> "按钮文案在点击前发生变化，已放弃点击"
                        "not_clickable" -> "按钮不可点击，已放弃"
                        "no_document" -> "页面尚未就绪，已放弃"
                        else -> "本次未点击任何按钮（$reason）"
                    }
                    recordClaim(status, message)
                    finishPageSweep(token, cruise, message)
                }
            }
        }
    }

    private fun verifySweepResult(token: Int, cruise: Boolean, buttonText: String) {
        if (token != runGeneration) return
        evaluateScript(buildPostClaimCheckScript()) { raw ->
            if (token != runGeneration) return@evaluateScript
            val payload = parseJsonObject(raw)
            if (payload == null) {
                // fail-closed：复查结果不可解析时不能当成领取成功，交由用户人工核对。
                recordClaim("failed", "领券结果无法确认（脚本未返回有效结果），请人工核对券包")
                finishPageSweep(token, cruise, "领券结果无法确认，已停止本页操作")
                return@evaluateScript
            }
            if (payload.optBoolean("needVerify")) {
                markNeedVerify(payload.optString("reason"))
                recordClaim("need_verify", "点击「$buttonText」后出现安全验证，已停止自动操作")
                return@evaluateScript
            }
            when (payload.optString("status")) {
                "claimed" -> recordClaim("claimed", "已领取「$buttonText」")
                "failed" -> recordClaim("failed", "领取失败：活动太火爆 / 已抢光 / 系统繁忙，请稍后再试")
                else -> recordClaim("claimed", "已点击「$buttonText」，未检测到失败提示，请人工确认券包")
            }
            val remaining = (SWEEP_INTERVAL_MS - POST_CLAIM_WAIT_MS).coerceAtLeast(0L)
            if (pageSweepClicks % 4 == 0) {
                // 每 4 次点击适度向下轻滚，发现首屏之外的券卡片。
                evaluateScript(buildLightScrollScript()) { _ ->
                    schedule(remaining) {
                        if (token == runGeneration) sweepNext(token, cruise)
                    }
                }
            } else {
                schedule(remaining) {
                    if (token == runGeneration) sweepNext(token, cruise)
                }
            }
        }
    }

    private fun finishPageSweep(token: Int, cruise: Boolean, message: String) {
        if (token != runGeneration) return
        sweepRunning = false
        updateBusyUi()
        appendProgress(message)
        evaluateScript(buildLightScrollScript()) { _ ->
            if (token != runGeneration) return@evaluateScript
            evaluateScript(buildScanCouponsScript()) { raw ->
                if (token != runGeneration) return@evaluateScript
                val cards = parseJsonArray(raw)
                val added = mergeCouponCards(cards)
                appendProgress(
                    "本页扫描到 ${cards.length()} 条券卡片文案，新增 $added 条，累计 ${rawCouponCards.length()} 条",
                )
                if (cruise) {
                    advanceCruise(token)
                } else {
                    toast("本页领取结束，已累计 ${rawCouponCards.length()} 条券卡片")
                }
            }
        }
    }

    private fun stopAuto(message: String) {
        runGeneration += 1
        autoRunning = false
        sweepRunning = false
        awaitingCruisePage = false
        autoSweepRequested = false
        uiHandler.removeCallbacksAndMessages(null)
        updateBusyUi()
        appendProgress(message)
        toast(message)
    }

    private fun recordClaim(status: String, message: String) {
        if (claimResults.length() >= 60) claimResults.remove(0)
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
        uiHandler.removeCallbacksAndMessages(null)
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

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (!::webView.isInitialized) return
        // 保留同一个 WebView 实例（页面与登录态不丢），只重建外层容器。
        rootView = buildLayout()
        setContentView(rootView)
        restoreUiState()
        appendProgress(if (isTabletLandscape()) "已切换为平板横屏左右分栏" else "已切换为竖屏单列布局")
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
        uiHandler.removeCallbacksAndMessages(null)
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
