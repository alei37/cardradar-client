/**
 * 拼多多页面安全护栏（纯函数 + 可注入 WebView 的自包含脚本）。
 *
 * 安全底线与桌面端完全一致：
 * 1. **无支付**：支付 / 下单 / 加购 / 结算 / 充值 / 积分兑换 / 付费会员等按钮一律拒绝点击；
 * 2. **不绕风控**：一旦命中滑块、图形验证码、安全验证页或验证组件，立即熔断并返回
 *    `{ needVerify: true }`，不做任何自动拖拽或重试；
 * 3. **单次单点**：每次调用最多点击 1 个文案明确的免费领券按钮，点击前实时复读按钮文案。
 *
 * 页面脚本生成器 `build*Script()` 产出的都是 100% 自包含的 IIFE 字符串：不引用模块作用域、
 * 不依赖打包器、不加载任何外部资源，可以直接交给 WebView 执行并 `JSON.stringify` 返回。
 */
import type {
  MobileClaimEntry,
  MobileCouponItem,
  MobileCouponScope,
  MobileCouponStatus,
  MobileCouponType,
  MobileCouponDiscountKind,
} from './types.ts';

// ---------------------------------------------------------------------------
// 1. 常量与红线正则
// ---------------------------------------------------------------------------

/**
 * 支付 / 下单 / 加购 / 积分兑换 / 付费会员等按钮文案：命中即拒绝点击。
 *
 * 「开通 / 续费 / 自动扣费 / 月卡 / 省钱月卡 / 体验卡 / 试用」覆盖所有会把用户拖进
 * 付费订阅的入口——即使文案里带着「领取」也一律不点。
 */
export const UNSAFE_CLAIM_PATTERN =
  /支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|会员|年卡|季卡|连续包月|免密|先用后付|充值|积分兑换|兑\s*换|消耗\s*\d+\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车/i;

/** 明确的免费领券按钮文案。 */
export const SAFE_FREE_CLAIM_PHRASES: readonly string[] = [
  '立即领取',
  '免费领取',
  '免费领',
  '点击领取',
  '一键领取',
  '一键领券',
  '领取优惠券',
  '领券',
  '立即领券',
  '领消费券',
  '立即抢券',
  '抢券',
  '去领取',
  '领补贴券',
  '立即签到',
  '每日签到',
  '签到领红包',
  '领取红包',
  '砸金蛋',
  '领取',
];

/** 已领取 / 已使用等状态文案，不能被当成可点击的免费领券按钮。 */
export const NON_CLAIMABLE_STATUS_PATTERN =
  /已领取|已使用|已核销|已过期|已失效|已抢光|去使用|立即使用|可使用|待领取|未领取/;

/** 点击后出现的失败提示：命中即判定本次领券失败。 */
export const CLAIM_FAILURE_PATTERN = /活动太火爆|已抢光|已领完|请稍后再试|暂不可领|系统繁忙|系统开小差/;

/** 点击后出现的成功状态文案。 */
export const CLAIM_SUCCESS_PATTERN = /已领取|去使用|领取成功|已发放/;

/** 验证页 URL 路由（第一层）。 */
export const VERIFY_URL_RULES: ReadonlyArray<{ pattern: RegExp; reason: MobileVerifyReason }> = [
  { pattern: /psnl_verification/i, reason: 'risk_control' },
  { pattern: /\/(?:verify|verification)(?:[./?#_-]|$)/i, reason: 'risk_control' },
  { pattern: /\/captcha(?:[./?#_-]|$)/i, reason: 'captcha' },
  { pattern: /\/(?:risk|risk-control|risk_control)(?:[./?#_-]|$)/i, reason: 'risk_control' },
];

/** 验证页文本指纹（第二层）。 */
export const VERIFY_TEXT_RULES: ReadonlyArray<{ pattern: RegExp; reason: MobileVerifyReason }> = [
  { pattern: /滑块验证|拖动滑块|请拖动滑块|滑块/, reason: 'slider' },
  { pattern: /系统繁忙|系统开小差|操作频繁|访问频繁|请求过于频繁/, reason: 'unusual_traffic' },
  { pattern: /安全验证|风险验证|风险校验|账号存在风险/, reason: 'risk_control' },
];

/** 正常短信 / 语音登录按钮文案：先从待检测文本里剥掉，避免把登录页误判成验证码页。 */
export const CAPTCHA_SAFE_LOGIN_STRIP_PATTERN =
  /(?:发送|获取|重发|短信|语音|手机)验证码|验证码登录/g;

/** 剥离正常登录文案后，仍命中这些字样即视为真实图形 / 安全验证码。 */
export const CAPTCHA_DETECT_PATTERN = /验证码|请完成验证|请输入(?:图形|图片)?验证码/;

/**
 * ES5 兼容的验证码文本判定。
 *
 * 不使用 ES2018 后行断言，Android 6 等老 WebView 也不会出现 SyntaxError：
 * 先剥离「发送验证码 / 验证码登录」等正常短信登录按钮文案，再检测剩余文本。
 */
export function isCaptchaText(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return CAPTCHA_DETECT_PATTERN.test(text.replace(CAPTCHA_SAFE_LOGIN_STRIP_PATTERN, ''));
}

/** 验证码 / 滑块组件常见选择器（第三层，运行时在页面内一次性扫描）。 */
export const VERIFY_WIDGET_SELECTORS: readonly string[] = [
  '#nc_1_wrapper',
  '#nc_1_n1z',
  '[class*="captcha"]',
  '[id*="captcha"]',
  '[class*="slider-verify"]',
  '[class*="verify-slider"]',
  '[class*="nc-container"]',
];

/** 触发熔断的原因。 */
export type MobileVerifyReason = 'slider' | 'captcha' | 'risk_control' | 'unusual_traffic' | 'unknown';

/** 验证页检测结果。 */
export interface MobileVerifyDetection {
  needVerify: boolean;
  reason: MobileVerifyReason | null;
}

// ---------------------------------------------------------------------------
// 2. 按钮与验证页判定（纯函数）
// ---------------------------------------------------------------------------

/** 按钮 / 卡片文案是否命中支付、下单、加购、积分兑换等禁区。 */
export function isUnsafeClaimButton(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return UNSAFE_CLAIM_PATTERN.test(text);
}

/** 是否是可以自动点击的「明确免费领券」按钮。 */
export function isSafeFreeClaimButton(text: string): boolean {
  if (typeof text !== 'string') return false;
  if (isUnsafeClaimButton(text)) return false;
  const normalized = text.replace(/\s+/g, '');
  if (normalized.length === 0 || normalized.length > 40) return false;
  if (NON_CLAIMABLE_STATUS_PATTERN.test(normalized)) return false;
  return SAFE_FREE_CLAIM_PHRASES.some((phrase) => normalized.includes(phrase));
}

/**
 * 识别安全验证页：命中即返回 `{ needVerify: true, reason }`。
 *
 * @param url 当前页面地址
 * @param bodyText 主文档可见文本
 * @param hints 子 frame 文本，或 `verification-widget:<selector>` 形式的 DOM 命中提示
 */
export function detectVerificationPage(
  url: string,
  bodyText: string,
  hints: string | readonly string[] = '',
): MobileVerifyDetection {
  const urlText = typeof url === 'string' ? url : '';
  const body = typeof bodyText === 'string' ? bodyText : '';
  const extra = (Array.isArray(hints) ? hints : [hints])
    .filter((item): item is string => typeof item === 'string')
    .join('\n');

  for (const rule of VERIFY_URL_RULES) {
    if (rule.pattern.test(urlText)) {
      return { needVerify: true, reason: rule.reason };
    }
  }

  const text = `${body}\n${extra}`;
  for (const rule of VERIFY_TEXT_RULES) {
    if (rule.pattern.test(text)) {
      return { needVerify: true, reason: rule.reason };
    }
  }
  if (isCaptchaText(text)) {
    return { needVerify: true, reason: 'captcha' };
  }

  const widgetHints = extra.toLowerCase();
  if (widgetHints.length > 0 && /verification-widget:/.test(widgetHints)) {
    const reason: MobileVerifyReason = /slider|nc_1/.test(widgetHints) ? 'slider' : 'captcha';
    return { needVerify: true, reason };
  }
  return { needVerify: false, reason: null };
}

/** 统一脱敏账号标签，例如 `13800138000` → `pdd***00`。 */
export function buildMaskedAccountLabel(raw: string): string {
  const cleaned = (typeof raw === 'string' ? raw : '').replace(/[^A-Za-z0-9]/g, '');
  const suffix = cleaned.length >= 2 ? cleaned.slice(-2) : 'xx';
  return `pdd***${suffix}`;
}

// ---------------------------------------------------------------------------
// 3. 券卡片文本解析
// ---------------------------------------------------------------------------

interface ParsedDiscount {
  kind: MobileCouponDiscountKind;
  amount: number | null;
  percent: number | null;
  maxDiscount: number | null;
  threshold: number;
}

const ENTRY_COUPON_TYPES: Record<MobileClaimEntry, MobileCouponType> = {
  brand_subsidy_activity: 'platform_subsidy',
  coupon_center: 'promo_general',
  checkin_page: 'checkin',
  egg_smash_page: 'egg_smash',
  monthly_card: 'promo_general',
  personal_center: 'promo_general',
};

function toFiniteNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDiscount(text: string): ParsedDiscount | null {
  const full = text.match(/满\s*(\d+(?:\.\d+)?)\s*元?\s*(?:可用)?\s*减\s*(\d+(?:\.\d+)?)/);
  if (full) {
    const threshold = toFiniteNumber(full[1]);
    const amount = toFiniteNumber(full[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  // 拼多多常见写法：满300-50。
  const dash = text.match(/满\s*(\d+(?:\.\d+)?)\s*元?\s*[-—–]\s*(\d+(?:\.\d+)?)/);
  if (dash) {
    const threshold = toFiniteNumber(dash[1]);
    const amount = toFiniteNumber(dash[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  // 拼多多常见写法：¥50 满300可用（面额在前、门槛在后）。
  const amountFirst = text.match(
    /[¥￥]\s*(\d+(?:\.\d+)?)\s*元?\s*(?:券)?\s*[，,、\s]*满\s*(\d+(?:\.\d+)?)\s*元?\s*(?:可用|使用|减)?/,
  );
  if (amountFirst) {
    const amount = toFiniteNumber(amountFirst[1]);
    const threshold = toFiniteNumber(amountFirst[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  const noThreshold = text.match(/(?:无门槛|无使用门槛|不限金额|任意金额)\s*(?:立减|减)?\s*(\d+(?:\.\d+)?)/);
  if (noThreshold) {
    const amount = toFiniteNumber(noThreshold[1]);
    if (amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold: 0 };
    }
  }
  // 立减10元 / 红包5元：无门槛的固定金额券。
  const directReduction = text.match(/(?:立减|红包)\s*(\d+(?:\.\d+)?)\s*元?/);
  if (directReduction) {
    const amount = toFiniteNumber(directReduction[1]);
    if (amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold: 0 };
    }
  }
  const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*折/);
  if (percentMatch) {
    const rate = toFiniteNumber(percentMatch[1]);
    // 拼多多同时会写「8.5折」和「85折」：后者等价于 8.5 折。
    const normalizedRate = rate !== null && rate >= 10 && rate < 100 ? rate / 10 : rate;
    if (normalizedRate !== null && normalizedRate > 0 && normalizedRate < 10) {
      const thresholdMatch = text.match(/满\s*(\d+(?:\.\d+)?)/);
      // 封顶 / 最高减 / 最多减 三种写法都要识别。
      const capMatch = text.match(/(?:封顶|最高|最多)\s*(?:减|省|抵扣|立减)?\s*(\d+(?:\.\d+)?)/);
      return {
        kind: 'percent',
        amount: null,
        percent: Math.round((10 - normalizedRate) * 10 * 100) / 100,
        maxDiscount: toFiniteNumber(capMatch?.[1]),
        threshold: toFiniteNumber(thresholdMatch?.[1]) ?? 0,
      };
    }
  }
  return null;
}

function sanitizeCouponTitle(text: string): string {
  const cleaned = text
    .replace(/(^|\D)(1[3-9]\d{9})(?!\d)/g, '$1pdd***xx')
    .replace(
      /去使用|立即使用|立即领取|免费领取|点击领取|一键领取|领取优惠券|立即领券|去领取|领补贴券|领券|已领取|已使用|已过期|已抢光|未领取|待领取|可使用/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '优惠券').slice(0, 120);
}

function parseCouponStatus(text: string): MobileCouponStatus {
  if (/已使用|已核销/.test(text)) return 'used';
  if (/已过期|已失效/.test(text)) return 'expired';
  if (/已领取|去使用|立即使用|可使用/.test(text)) return 'available';
  return 'pending_claim';
}

function buildUtcDate(year: number, month: number, day: number, endOfDay: boolean): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = endOfDay
    ? new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
    : new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.toISOString();
}

function parseFirstDate(text: string, now: Date, endOfDay: boolean): string | null {
  const full = text.match(/(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/);
  if (full) {
    const value = buildUtcDate(Number(full[1]), Number(full[2]), Number(full[3]), endOfDay);
    if (value) return value;
  }
  const monthDay = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (monthDay) {
    const value = buildUtcDate(
      now.getUTCFullYear(),
      Number(monthDay[1]),
      Number(monthDay[2]),
      endOfDay,
    );
    if (value) return value;
  }
  return null;
}

function parseValidity(text: string, now: Date): { validFrom: string; validTo: string } {
  const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const defaultFrom = startOfDay.toISOString();
  const defaultTo = new Date(startOfDay.getTime() + 7 * 86_400_000 - 1).toISOString();
  const range = text.match(
    /(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?\s*(?:至|到|~)\s*(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/,
  );
  if (range) {
    const validFrom =
      buildUtcDate(Number(range[1]), Number(range[2]), Number(range[3]), false) ?? defaultFrom;
    const validTo = buildUtcDate(Number(range[4]), Number(range[5]), Number(range[6]), true) ?? defaultTo;
    return { validFrom, validTo };
  }
  const toLabel = text.match(/(?:有效期至|有效至|有效期到|截止(?:日期|时间)?|到期(?:日期|时间)?|有效期)[：:\s]*/);
  if (toLabel && toLabel.index !== undefined) {
    const after = text.slice(toLabel.index + toLabel[0].length);
    const validTo = parseFirstDate(after, now, true);
    if (validTo) return { validFrom: defaultFrom, validTo };
  }
  const anyDate = parseFirstDate(text, now, true);
  if (anyDate) return { validFrom: defaultFrom, validTo: anyDate };
  return { validFrom: defaultFrom, validTo: defaultTo };
}

/** 稳定短哈希（FNV-1a 32 位，双种子的十六进制拼接），用于生成券 id。 */
function shortHash(input: string): string {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193) >>> 0;
    second = (second + code) >>> 0;
    second = Math.imul(second, 0x85ebca6b) >>> 0;
  }
  return first.toString(16).padStart(8, '0') + second.toString(16).padStart(8, '0');
}

/**
 * 把页面卡片文本解析成标准券列表。
 *
 * 支持 `满300减50`、`8.5折 最高减50`、`无门槛减5`，以及有效期与「已领取 / 去使用」状态。
 * 含支付 / 积分兑换 / 付费购买字样的条目会被直接丢弃。
 */
export function parseCouponCardsFromText(
  rawItems: readonly string[],
  entry: MobileClaimEntry,
  now: Date = new Date(),
): MobileCouponItem[] {
  const out: MobileCouponItem[] = [];
  const seen = new Set<string>();
  const type = ENTRY_COUPON_TYPES[entry] ?? 'promo_general';
  for (const raw of rawItems) {
    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (!text) continue;
    if (isUnsafeClaimButton(text) || /积分兑换|消耗\s*\d+\s*积分|付费购买|付费/.test(text)) continue;
    const parsed = parseDiscount(text);
    if (!parsed) continue;
    const titleLine = text.split(/\r?\n|；|;/).find((line) => /满|折|减|券/.test(line)) ?? text;
    const title = sanitizeCouponTitle(titleLine);
    const status = parseCouponStatus(text);
    const { validFrom, validTo } = parseValidity(text, now);
    const hash = shortHash(
      `${type}|${entry}|${title}|${parsed.kind}|${parsed.amount ?? ''}|${parsed.percent ?? ''}|${parsed.threshold}|${parsed.maxDiscount ?? ''}`,
    );
    const id = `${type}:${entry}:${hash}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const scope: MobileCouponScope = /店铺券/.test(text)
      ? 'shop'
      : /(?:地区|区域|省|市)消费券/.test(text)
        ? 'region'
        : 'all';
    out.push({
      id,
      type,
      title,
      discountKind: parsed.kind,
      amount: parsed.amount,
      percent: parsed.percent,
      maxDiscount: parsed.maxDiscount,
      threshold: parsed.threshold,
      scope,
      scopeRefs: [],
      regionCode: null,
      shopId: null,
      validFrom,
      validTo,
      claimedAt: status === 'available' || status === 'used' ? now.toISOString() : null,
      status,
      sourceEntry: entry,
      stackable: type !== 'platform_subsidy',
      requiresVerify: false,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. 注入 WebView 的自包含脚本
// ---------------------------------------------------------------------------

/** 正则源文本注入：保证脚本里的规则与模块内常量逐字一致。 */
function regexLiteral(pattern: RegExp, flags = ''): string {
  const literal = new RegExp(pattern.source, flags);
  return `new RegExp(${JSON.stringify(literal.source)}, ${JSON.stringify(flags)})`;
}

/** 页面内通用的安全前置检查代码（自包含，被各脚本拼接复用）。 */
function verifyGuardSource(): string {
  const urlRules = VERIFY_URL_RULES.map(
    (rule) => `{ re: ${regexLiteral(rule.pattern, 'i')}, reason: ${JSON.stringify(rule.reason)} }`,
  ).join(',\n      ');
  const textRules = VERIFY_TEXT_RULES.map(
    (rule) => `{ re: ${regexLiteral(rule.pattern)}, reason: ${JSON.stringify(rule.reason)} }`,
  ).join(',\n      ');
  const widgets = JSON.stringify(VERIFY_WIDGET_SELECTORS);
  const captchaStrip = regexLiteral(CAPTCHA_SAFE_LOGIN_STRIP_PATTERN, 'g');
  const captchaDetect = regexLiteral(CAPTCHA_DETECT_PATTERN);
  return `
  var CARDRADAR_URL_RULES = [${urlRules}];
  var CARDRADAR_TEXT_RULES = [${textRules}];
  var CARDRADAR_WIDGET_SELECTORS = ${widgets};
  var CARDRADAR_CAPTCHA_STRIP = ${captchaStrip};
  var CARDRADAR_CAPTCHA_DETECT = ${captchaDetect};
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
  }`;
}

const SCRIPT_PRELUDE = `(function () {
  var g = typeof globalThis !== 'undefined' ? globalThis : this;
  var doc = g && g.document ? g.document : null;`;

/**
 * 生成「只读检测是否出现安全验证」的脚本。
 *
 * 返回 JSON 字符串：`{"needVerify":true,"reason":"slider"}`。
 */
export function buildVerifyCheckScript(): string {
  return `${SCRIPT_PRELUDE}${verifyGuardSource()}
  return JSON.stringify(cardradarDetectVerify());
})()`;
}

/**
 * 生成「扫描当前页券卡片文本」的脚本。
 *
 * 100% 只读：只收集 `innerText` / `textContent` 可见文案，不点击、不改 DOM。
 * 返回 JSON 字符串数组。
 */
export function buildScanCouponsScript(): string {
  return `${SCRIPT_PRELUDE}${verifyGuardSource()}
  if (!doc) return JSON.stringify([]);
  var seen = {};
  var out = [];
  function push(value) {
    if (typeof value !== 'string') return;
    var text = value.replace(/\\s+/g, ' ').trim();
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
    var lines = cardradarVisibleText(doc.body).split(/\\n+/);
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex += 1) push(lines[lineIndex]);
  }
  return JSON.stringify(out);
})()`;
}

/**
 * 生成「领 1 张明确免费券」的脚本。
 *
 * 执行顺序：
 * 1. 先做安全验证检测，命中即刻返回 `{ needVerify: true, clicked: false }`；
 * 2. 同时扫描按钮类元素与可见叶子 div / span（拼多多 H5 大量用 div/span 伪装按钮），
 *    命中支付 / 下单 / 月卡 / 积分兑换 / 购物车等红线文案一律跳过；
 * 3. 按钮文案与父级券卡片文案**双重**执行禁区校验，卡片里带付费字样也不点；
 * 4. 点击前再次复读按钮的**实时**文案，点击后给元素打上 `data-cardradar-tried`
 *    临时标记，避免后续批次重复点击同一个按钮；
 * 5. 每次调用最多点击 1 个按钮，点击后再检测一次验证页，命中则如实返回。
 *
 * 返回 JSON 字符串：`{ clicked, needVerify, reason, buttonText }`。
 */
export function buildClaimOneFreeCouponScript(): string {
  const unsafe = regexLiteral(UNSAFE_CLAIM_PATTERN, 'i');
  const safePhrases = JSON.stringify(SAFE_FREE_CLAIM_PHRASES);
  const nonClaimable = regexLiteral(NON_CLAIMABLE_STATUS_PATTERN);
  return `${SCRIPT_PRELUDE}${verifyGuardSource()}
  var CARDRADAR_UNSAFE = ${unsafe};
  var CARDRADAR_SAFE_PHRASES = ${safePhrases};
  var CARDRADAR_NON_CLAIMABLE = ${nonClaimable};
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
    var normalized = text.replace(/\\s+/g, '');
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
      var value = cardradarVisibleText(current).replace(/\\s+/g, ' ').trim();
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
    var text = cardradarVisibleText(node).replace(/\\s+/g, ' ').trim();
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
    var liveText = cardradarVisibleText(node).replace(/\\s+/g, ' ').trim();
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
      buttonText: text,
    };
  }
  // 第一轮：按钮与券卡片内的 div/span；第二轮：全页可见叶子 div/span 兜底。
  var selectors = [
    'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] div, [class*="coupon"] span, [class*="Coupon"] div, [class*="Coupon"] span, [class*="card"] div, [class*="card"] span',
    'div, span',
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
})()`;
}
