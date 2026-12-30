/**
 * 桌面端拼多多本机无头浏览器适配器。
 *
 * 设计约束（与 `packages/pdd-core/src/contracts.ts` 对齐）：
 * 1. 只做扫码登录、券包读取与免费领券，绝不触碰支付 / 下单 / 加购 / 积分兑换；
 * 2. 浏览器 Profile 固定落在 `~/.cardradar/pdd-profile/`（或显式注入），启动前加本机
 *    文件锁并启用心跳；Cookie、Token、手机号不会出现在日志、返回值或报错里；
 * 3. 遇到任何安全验证立即停手，把会话切到 `NEED_VERIFY` 并返回 `NEED_VERIFY`，
 *    不做任何自动点击、拖拽或重试。
 *
 * 为便于离线单测，浏览器启动函数可以通过构造参数 `browserLauncher` 注入；注入后
 * 适配器不会调用 `puppeteer-core`，也不会查找本机 Chrome。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProfileLock,
  ProfileLockHeldError,
  SessionMachine,
  fingerprint,
  type AdapterCapability,
  type AdapterError,
  type AdapterResult,
  type ClaimEntry,
  type CouponClaimResult,
  type CouponDiscountKind,
  type CouponItem,
  type CouponScope,
  type CouponStatus,
  type CouponType,
  type LocalNotification,
  type NoForbiddenMembers,
  type PddCoreAdapter,
  type PriceBaseline,
  type QrLoginSession,
  type UserCouponWallet,
  type VerifyReason,
} from '@cardradar/pdd-core';

// ---------------------------------------------------------------------------
// 常量与红线正则
// ---------------------------------------------------------------------------

const LOGIN_URL = 'https://mobile.yangkeduo.com/login.html';
/** 现网「我的优惠券」真实地址（旧 `coupon_center.html` 会 302 到 portal.html）。 */
const COUPON_WALLET_URL = 'https://mobile.yangkeduo.com/coupons.html';

/**
 * 免费领券入口的现网真实地址（2026-12 于 `https://mobile.yangkeduo.com/index.html`
 * 逐条验证存活；旧占位地址全部 404 后 302 到 `portal.html?redirect_from=...`）。
 *
 * `monthly_card` 仅保留映射以维持类型完整，绝不进入自动领券列表。
 */
const ENTRY_URLS: Record<ClaimEntry, string> = {
  brand_subsidy_activity: 'https://mobile.yangkeduo.com/brand_activity_subsidy.html',
  coupon_center: 'https://mobile.yangkeduo.com/psnl_coupon_center.html?scene_group=10&source=18',
  checkin_page:
    'https://mobile.yangkeduo.com/havana_mianfei_packet.html?_pdd_fs=1&_pdd_tc=676666&_pdd_sbs=1',
  egg_smash_page:
    'https://mobile.yangkeduo.com/attendance.html?type=1&id=192070&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1',
  monthly_card: 'https://mobile.yangkeduo.com/hub_monthly_card.html',
  personal_center: 'https://mobile.yangkeduo.com/personal.html',
};

const CLAIM_ENTRY_VALUES: readonly ClaimEntry[] = [
  'brand_subsidy_activity',
  'coupon_center',
  'checkin_page',
  'egg_smash_page',
  'monthly_card',
  'personal_center',
];

function isClaimEntry(value: string): value is ClaimEntry {
  return (CLAIM_ENTRY_VALUES as readonly string[]).includes(value);
}

/**
 * 付费订阅 / 下单 / 收银台路径片段（URL 级硬护栏）。
 *
 * 即使是拼多多官方白名单域名，命中这些片段的页面也绝不打开：`/hub_monthly_card`
 * 是省钱月卡付费订阅，其余是下单支付链路。
 */
const BLOCKED_ACTIVITY_PATH_FRAGMENTS: readonly string[] = [
  '/hub_monthly_card',
  '/monthly_card',
  '/deposit',
  '/order_checkout',
  '/pay',
  '/cashier',
  '/confirm_order',
];

/** 入口下线时拼多多会 302 到引导页 / 离线页，命中说明该活动已不存在。 */
const GUIDANCE_ACTIVITY_PATH_FRAGMENTS: readonly string[] = ['/portal.html', '/offline.html'];

/** 动态免费活动清单只允许拼多多官方移动域名（绝不放行站外地址）。 */
const SAFE_ACTIVITY_HOSTS: readonly string[] = ['mobile.yangkeduo.com', 'yangkeduo.com'];

/** 入口页跳转引导页 / 离线页时的统一报错文案。 */
const GUIDANCE_PAGE_MESSAGE = '领券入口页已下线或跳转引导页，可稍后更新活动清单';

/** 首页正文少于 40 字视为 SPA 尚未水合，需要补等。 */
const SPA_MIN_BODY_TEXT_LENGTH = 40;
const SPA_HYDRATE_WAIT_MS = 700;
const SPA_HYDRATE_MAX_ATTEMPTS = 2;

const ENTRY_COUPON_TYPES: Record<ClaimEntry, CouponType> = {
  brand_subsidy_activity: 'platform_subsidy',
  coupon_center: 'promo_general',
  checkin_page: 'checkin',
  egg_smash_page: 'egg_smash',
  monthly_card: 'promo_general',
  personal_center: 'promo_general',
};

const COUPON_TYPES: readonly CouponType[] = [
  'platform_subsidy',
  'promo_general',
  'regional',
  'checkin',
  'egg_smash',
  'shop',
  'payment_instant',
];

/** 登录态 Cookie 名称（只用于判断是否已登录，绝不输出值）。 */
const LOGIN_COOKIE_NAMES = new Set(['PDDAccessToken', 'pdd_user_id', 'pdd_user_uin']);

/**
 * 支付 / 下单 / 加购 / 积分兑换 / 付费会员等按钮文案：命中即拒绝点击。
 *
 * 其中「开通 / 续费 / 自动扣费 / 月卡 / 省钱月卡 / 体验卡 / 试用」覆盖所有
 * 会把用户拖进付费订阅的入口——即使文案里带着「领取」也一律不点。
 */
const UNSAFE_CLAIM_PATTERN =
  /支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|会员|年卡|季卡|连续包月|免密|先用后付|充值|积分兑换|兑\s*换|消耗\s*\d+\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车/i;

/** 明确的免费领券 / 免费互动按钮文案（签到、砸金蛋等零支付入口）。 */
const SAFE_FREE_CLAIM_PHRASES = [
  '立即领取',
  '免费领取',
  '点击领取',
  '一键领取',
  '领取优惠券',
  '领券',
  '立即领券',
  '去领取',
  '领补贴券',
  '领取',
  '免费领',
  '一键领券',
  '领消费券',
  '立即抢券',
  '抢券',
  '立即签到',
  '每日签到',
  '签到领红包',
  '领取红包',
  '砸金蛋',
] as const;

/** 已领取 / 已使用等状态文案，不能被当成可点击的免费领券按钮。 */
const NON_CLAIMABLE_STATUS_PATTERN = /已领取|已使用|已核销|已过期|已失效|已抢光|去使用|立即使用|可使用|待领取|未领取/;

/** 点击后出现的失败提示：命中即判定本次领券失败，绝不写入券包。 */
const CLAIM_FAILURE_PATTERN = /活动太火爆|已抢光|已领完|请稍后再试|暂不可领|系统繁忙|网络繁忙|操作过于频繁/;

/** 点击后目标按钮 / 券卡片上的成功状态文案。 */
const CLAIM_SUCCESS_PATTERN = /已领取|去使用|领取成功|已发放/;

/** 页面级成功 toast（比「去使用」更窄，避免被页面上其它已领券卡片误命中）。 */
const CLAIM_SUCCESS_TOAST_PATTERN = /领取成功|已发放|已放入券包|已存入/;

/** 无面额免费互动入口（签到 / 砸金蛋）点击后的成功文案。 */
const INTERACTION_SUCCESS_PATTERN = /签到成功|已签到|今日已签到|砸蛋成功|砸金蛋成功|已砸开|领取成功|已领取/;

/**
 * 二维码元素选择器（按命中概率排序）。
 *
 * 实机抓包确认现网 `login.html` 切换「扫码登录」后的真实结构是
 * `<img class="qr-code-box" src="data:image/png;base64,..." width="196" height="196">`，
 * 所以把 `img.qr-code-box` 系列放在最前面；旧选择器保留兼容历史页面。
 */
/**
 * 精准二维码等待选择器（用于 `waitForSelector`）。
 *
 * 不包含 `[class*="qr"] img` 这类容器后代选择器，避免弹窗里的顶部品牌 Logo
 * （例如 `logo-img` 157×55px）在二维码尚未异步返回前就提前触发 `waitForSelector` 返回。
 */
const QR_WAIT_SELECTORS = [
  'img.qr-code-box',
  'img[class*="qr-code"]',
  'img[class*="qrcode"]',
  'img[class*="qr"]',
  'img.qr-img',
  '.qr-code img',
  'img[src*="qr"]',
  'canvas.qr-code',
  'img[alt*="二维码"]',
];

const QR_SELECTORS = [
  ...QR_WAIT_SELECTORS,
  '[class*="qrcode"] img',
  '[class*="qr"] img',
];

const QR_EXPIRED_PATTERN = /二维码已过期|二维码已失效|二维码失效|重新获取二维码|点击刷新/;
const QR_SCANNED_PATTERN = /已扫码|扫描成功|请在手机上确认|请在手机端确认/;
/**
 * 「未登录」判定。
 *
 * 早期版本把泛化的「扫码登录」「请登录」也当成未登录证据，结果登录页页脚的正常入口
 * 文案也会触发误判，导致 healthy 会话被误熔断。这里只保留语义明确的三种说法。
 */
const LOGIN_REQUIRED_PATTERN = /请先登录|立即登录|登录后(?:查看|领取|使用)/;

const VERIFY_STOP_MESSAGE = '检测到拼多多安全验证，已停止自动操作，请在浏览器中手动完成验证';

/** 现网领券页是纯前端渲染：`goto` 后给一次温和的渲染等待，再轻滚触发懒加载。 */
const SPA_RENDER_WAIT_MS = 800;

/** 默认启动参数：无头、零弹窗、最小化后台网络与同步。 */
const DESKTOP_CHROMIUM_ARGS: readonly string[] = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-features=Translate,MediaRouter',
  '--mute-audio',
  '--hide-scrollbars',
];

/** 验证码 / 滑块组件常见选择器（运行时在页面内一次性扫描）。 */
const VERIFY_WIDGET_SELECTORS: readonly string[] = [
  '#nc_1_wrapper',
  '#nc_1_n1z',
  '[class*="captcha"]',
  '[id*="captcha"]',
  '[class*="slider-verify"]',
  '[class*="verify-slider"]',
  '[class*="nc-container"]',
];

/** 验证页 URL 路由（第一层）→ 具体原因。 */
const VERIFY_URL_RULES: ReadonlyArray<{ pattern: RegExp; reason: VerifyReason }> = [
  { pattern: /psnl_verification/i, reason: 'risk_control' },
  { pattern: /\/(?:verify|verification)(?:[./?#_-]|$)/i, reason: 'risk_control' },
  { pattern: /\/captcha(?:[./?#_-]|$)/i, reason: 'captcha' },
  { pattern: /\/(?:risk|risk-control|risk_control)(?:[./?#_-]|$)/i, reason: 'risk_control' },
];

export const BROWSER_NOT_FOUND_MESSAGE =
  '未找到本机 Chrome / Edge / Chromium，请先安装浏览器，或设置 PDD_CHROME_PATH / CHROME_PATH 后重试';

export class BrowserExecutableNotFoundError extends Error {
  constructor(message = BROWSER_NOT_FOUND_MESSAGE) {
    super(message);
    this.name = 'BrowserExecutableNotFoundError';
  }
}

// ---------------------------------------------------------------------------
// 本机浏览器抽象（真实实现基于 puppeteer-core，单测可注入假实现）
// ---------------------------------------------------------------------------

export interface DesktopBrowserCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  [key: string]: unknown;
}

export interface DesktopElementHandle {
  screenshot(options: { encoding: 'base64'; type: 'png' }): Promise<string>;
  /** 元素在页面上的尺寸；<80px 的图片通常是图标，不是二维码。可选（假 page 可不实现）。 */
  boundingBox?(): Promise<{ width: number; height: number } | null>;
}

/** 子 frame（验证码 / 滑块经常嵌在 iframe 里，主文档读不到文案）。 */
export interface DesktopFrame {
  text?(): Promise<string>;
  content?(): Promise<string>;
  evaluate?<T>(fn: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
}

export interface DesktopPage {
  goto(
    url: string,
    options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2'; timeout?: number },
  ): Promise<unknown>;
  url(): string;
  content(): Promise<string>;
  evaluate<T>(fn: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
  $(selector: string): Promise<DesktopElementHandle | null>;
  click(selector: string): Promise<void>;
  setDefaultTimeout?(timeout: number): void;
  /**
   * 设置视口。可选：注入的假 page 可以不实现。
   *
   * 拼多多登录页按 800×600 的默认视口会把二维码 / 页签裁到首屏外，需要移动端视口。
   */
  setViewport?(viewport: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>;
  close?(): Promise<void>;
  isClosed?(): boolean;
  waitForSelector?(selector: string, options?: { timeout?: number; visible?: boolean }): Promise<unknown>;
  frames?(): DesktopFrame[];
  mainFrame?(): DesktopFrame;
}

/** 浏览器进程句柄：仅用于关停兜底强杀，不参与任何页面操作。 */
export interface DesktopBrowserProcess {
  pid?: number;
  kill(signal?: NodeJS.Signals | string): boolean;
}

export interface DesktopBrowser {
  newPage(): Promise<DesktopPage>;
  cookies(): Promise<DesktopBrowserCookie[]>;
  deleteCookie(...cookies: DesktopBrowserCookie[]): Promise<void>;
  close(): Promise<void>;
  isConnected?(): boolean;
  process?(): DesktopBrowserProcess | null;
}

export interface DesktopBrowserLaunchOptions {
  executablePath: string;
  profileDir: string;
  headless: boolean;
  args: readonly string[];
}

export type BrowserLauncher = (options: DesktopBrowserLaunchOptions) => Promise<DesktopBrowser>;

async function defaultBrowserLauncher(options: DesktopBrowserLaunchOptions): Promise<DesktopBrowser> {
  const puppeteer = await import('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath: options.executablePath,
    headless: options.headless,
    userDataDir: options.profileDir,
    args: [...options.args],
  });
  return browser as unknown as DesktopBrowser;
}

// ---------------------------------------------------------------------------
// 浏览器可执行文件探测
// ---------------------------------------------------------------------------

function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function browserCandidates(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? env.PROGRAMFILES_X86 ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? env.LocalAppData ?? path.win32.join(home, 'AppData', 'Local');
    const roots = [programFiles, programFilesX86, localAppData];
    const out: string[] = [];
    for (const root of roots) {
      out.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      out.push(path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      out.push(path.win32.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
    return out;
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.posix.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      path.posix.join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
      path.posix.join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/opt/google/chrome/chrome',
    '/opt/microsoft/msedge/msedge',
  ];
}

/**
 * 查找本机 Chrome / Edge / Chromium。
 *
 * 优先级：`PDD_CHROME_PATH` → `CHROME_PATH` → 各平台常见安装路径。
 * 找不到时抛出带中文提示的 `BrowserExecutableNotFoundError`。
 */
export function findBrowserExecutable(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = fileExists,
): string {
  const explicit = [env.PDD_CHROME_PATH, env.CHROME_PATH]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find((value) => value.length > 0);
  if (explicit) {
    if (exists(explicit)) return explicit;
    throw new BrowserExecutableNotFoundError(`PDD_CHROME_PATH / CHROME_PATH 指定的浏览器不存在：${explicit}`);
  }
  for (const candidate of browserCandidates(env, platform)) {
    if (exists(candidate)) return candidate;
  }
  throw new BrowserExecutableNotFoundError();
}

// ---------------------------------------------------------------------------
// 活动入口 URL 安全校验（云端动态清单 / 固定入口共用）
// ---------------------------------------------------------------------------

function activityUrlPath(raw: string): string | null {
  try {
    return new URL(raw).pathname.toLowerCase();
  } catch {
    return null;
  }
}

/** URL 是否命中付费订阅 / 下单 / 收银台黑名单（无法解析的地址一律视为被拦截）。 */
export function isBlockedActivityUrl(url: string): boolean {
  if (typeof url !== 'string' || url.trim().length === 0) return true;
  const pathname = activityUrlPath(url.trim());
  if (pathname === null) return true;
  return BLOCKED_ACTIVITY_PATH_FRAGMENTS.some((fragment) => pathname.includes(fragment));
}

/** 是否为安全的、可覆盖到自动领券入口的免费活动 URL。 */
export function isSafeDynamicActivityUrl(url: string): boolean {
  if (typeof url !== 'string' || url.trim().length === 0) return false;
  let target: URL;
  try {
    target = new URL(url.trim());
  } catch {
    return false;
  }
  if (target.protocol !== 'https:') return false;
  if (target.username || target.password) return false;
  if (!SAFE_ACTIVITY_HOSTS.includes(target.hostname.toLowerCase())) return false;
  const pathname = target.pathname.toLowerCase();
  if (BLOCKED_ACTIVITY_PATH_FRAGMENTS.some((fragment) => pathname.includes(fragment))) return false;
  if (GUIDANCE_ACTIVITY_PATH_FRAGMENTS.some((fragment) => pathname.includes(fragment))) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 安全按钮与验证页纯函数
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

const VERIFY_TEXT_RULES: ReadonlyArray<{ pattern: RegExp; reason: VerifyReason }> = [
  { pattern: /滑块验证|拖动滑块|请拖动滑块|滑块/, reason: 'slider' },
  // 排除登录页短信登录按钮自带文案（发送/获取/重发/短信/语音/手机验证码、验证码登录），不削弱真实图形/安全验证码识别。
  {
    pattern: /(?<!发送|获取|重发|短信|语音|手机)验证码(?!登录)|请完成验证|请输入(?:图形|图片)?验证码/,
    reason: 'captcha',
  },
  // 系统繁忙 / 操作过于频繁属于拼多多风控的前置信号：命中即停手，绝不继续点击。
  { pattern: /系统繁忙|操作频繁|操作过于频繁|访问频繁|请求过于频繁/, reason: 'unusual_traffic' },
  { pattern: /安全验证|风险验证|风险校验|账号存在风险/, reason: 'risk_control' },
];

/** 识别安全验证页：命中即返回 `{ needVerify: true, reason }`。 */
export function detectVerificationPage(
  url: string,
  bodyText: string,
  hints: string | readonly string[] = '',
): { needVerify: boolean; reason: VerifyReason | null } {
  const urlText = typeof url === 'string' ? url : '';
  const body = typeof bodyText === 'string' ? bodyText : '';
  const extra = (Array.isArray(hints) ? hints : [hints])
    .filter((item): item is string => typeof item === 'string')
    .join('\n');

  // 第一层：URL 路由（/verify、/captcha、/risk、psnl_verification ...）。
  for (const rule of VERIFY_URL_RULES) {
    if (rule.pattern.test(urlText)) {
      return { needVerify: true, reason: rule.reason };
    }
  }
  // 第二层：主文档 + 子 frame 文本指纹。
  const text = `${body}\n${extra}`;
  for (const rule of VERIFY_TEXT_RULES) {
    if (rule.pattern.test(text)) {
      return { needVerify: true, reason: rule.reason };
    }
  }
  // 第三层：DOM 指纹（验证码容器 / 滑块容器选择器由运行时拼成字符串传进来）。
  const widgetHints = extra.toLowerCase();
  if (widgetHints.length > 0 && /verification-widget:/.test(widgetHints)) {
    const reason: VerifyReason = /slider|nc_1/.test(widgetHints) ? 'slider' : 'captcha';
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
// 券卡片文本解析
// ---------------------------------------------------------------------------

interface ParsedDiscount {
  kind: CouponDiscountKind;
  amount: number | null;
  percent: number | null;
  maxDiscount: number | null;
  threshold: number;
}

function toFiniteNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 解析券面折扣。
 *
 * 覆盖拼多多现网常见写法：
 * - 门槛在前：`满300减50`、`满300-50`、`满300元-50元`、`满300可用减50`；
 * - 金额在前：`¥50 满300可用`、`50元 满300元使用`、`减50 满300可用`；
 * - 百分比：`8.5折 最高减50`、`85折`、`95折`、`85折 封顶50元`；
 * - 无门槛：`无门槛减5`、`立减10元`、`红包5元`。
 *
 * 付费 / 会员文案由调用方（`parseCouponCardsFromText`）先做红线过滤。
 */
function parseDiscount(text: string): ParsedDiscount | null {
  // 1) 门槛在前：满X减Y / 满X立减Y / 满X可用减Y。
  const full = text.match(/满\s*(\d+(?:\.\d+)?)\s*元?\s*(?:可用)?\s*(?:立减|减)\s*(\d+(?:\.\d+)?)/);
  if (full) {
    const threshold = toFiniteNumber(full[1]);
    const amount = toFiniteNumber(full[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  // 2) 门槛在前但用短横线连字符：满300-50 / 满300元-50元。
  const dashed = text.match(/满\s*(\d+(?:\.\d+)?)\s*元?\s*[-—~至]\s*(\d+(?:\.\d+)?)\s*元?/);
  if (dashed) {
    const threshold = toFiniteNumber(dashed[1]);
    const amount = toFiniteNumber(dashed[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  // 3) 金额在前、门槛在后：¥50 满300可用 / 50元 满300元使用 / 减50 满300可用。
  const amountFirst =
    text.match(/[¥￥]\s*(\d+(?:\.\d+)?)[^\d]{0,6}?满\s*(\d+(?:\.\d+)?)/) ??
    text.match(/(\d+(?:\.\d+)?)\s*元[^\d]{0,4}?满\s*(\d+(?:\.\d+)?)\s*元?/) ??
    text.match(/减\s*(\d+(?:\.\d+)?)\s*元?[^\d]{0,6}?满\s*(\d+(?:\.\d+)?)/);
  if (amountFirst) {
    const amount = toFiniteNumber(amountFirst[1]);
    const threshold = toFiniteNumber(amountFirst[2]);
    if (threshold !== null && amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold };
    }
  }
  // 4) 明确的无门槛写法。
  const noThreshold = text.match(/(?:无门槛|无使用门槛|不限金额|任意金额)\s*(?:立减|减)?\s*(\d+(?:\.\d+)?)/);
  if (noThreshold) {
    const amount = toFiniteNumber(noThreshold[1]);
    if (amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold: 0 };
    }
  }
  // 5) 立减 / 红包（无门槛）：立减10元 / 红包5元。
  const instant = text.match(/(?:立减|红包)\s*(\d+(?:\.\d+)?)\s*元?/);
  if (instant) {
    const amount = toFiniteNumber(instant[1]);
    if (amount !== null) {
      return { kind: 'fixed_amount', amount, percent: null, maxDiscount: null, threshold: 0 };
    }
  }
  // 6) 折扣：8.5折 / 85折 / 95折，支持「最高减50元 / 封顶50元」。
  const percentMatch = text.match(
    /(\d+(?:\.\d+)?)\s*折(?:\s*(?:(?:最高|最多|封顶)\s*(?:减)?|(?:立减|减))\s*(\d+(?:\.\d+)?))?/,
  );
  if (percentMatch) {
    const rate = toFiniteNumber(percentMatch[1]);
    let percent: number | null = null;
    if (rate !== null) {
      // 60–99 折按两位整数折扣换算（85折 → 6.0–9.9 折，即减 15%）；<10 折沿用小数折扣。
      if (rate >= 60 && rate <= 99) percent = Math.round((100 - rate) * 100) / 100;
      else if (rate > 0 && rate < 10) percent = Math.round((10 - rate) * 10 * 100) / 100;
    }
    if (percent !== null) {
      const thresholdMatch = text.match(/满\s*(\d+(?:\.\d+)?)/);
      const capMatch = percentMatch[2]
        ? percentMatch[2]
        : (text.match(/(?:最高|最多|封顶)\s*(?:减)?\s*(\d+(?:\.\d+)?)/)?.[1] ?? undefined);
      return {
        kind: 'percent',
        amount: null,
        percent,
        maxDiscount: toFiniteNumber(capMatch),
        threshold: toFiniteNumber(thresholdMatch?.[1]) ?? 0,
      };
    }
  }
  return null;
}

function sanitizeCouponTitle(text: string): string {
  const cleaned = text
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, 'pdd***xx')
    .replace(
      /去使用|立即使用|立即领取|免费领取|点击领取|一键领取|领取优惠券|立即领券|去领取|领补贴券|领券|已领取|已使用|已过期|已抢光|未领取|待领取|可使用/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '优惠券').slice(0, 80);
}

/** 无面额免费互动入口（签到 / 砸金蛋）在点击前拿不到券面时的兜底标题。 */
const INTERACTION_ENTRY_TITLES: Record<string, string> = {
  checkin_page: '每日签到红包',
  egg_smash_page: '砸金蛋免费红包',
};

/**
 * 无面额互动入口的标题：优先取卡片上带「签到 / 砸金蛋 / 红包」的那段文案，
 * 取不到或净化后为空时退回入口中文名。
 */
function interactionCouponTitle(entry: ClaimEntry, rawText: string): string {
  const fallback = INTERACTION_ENTRY_TITLES[entry] ?? '免费领券入口';
  const text = (typeof rawText === 'string' ? rawText : '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  const segment = text
    .split(/[|｜·,，;；]/)
    .map((part) => part.trim())
    .find((part) => part.length > 0 && /签到|砸金蛋|红包|券|领/.test(part) && !isUnsafeClaimButton(part));
  const cleaned = sanitizeCouponTitle(segment ?? text);
  return cleaned && cleaned !== '优惠券' ? cleaned.slice(0, 60) : fallback;
}

function parseCouponStatus(text: string): CouponStatus {
  if (/已使用|已核销/.test(text)) return 'used';
  if (/已过期|已失效/.test(text)) return 'expired';
  if (/已领取|去使用|立即使用|可使用/.test(text)) return 'available';
  if (/未领取|待领取|可领取|立即领取|免费领取|点击领取|一键领取|领取优惠券|立即领券|去领取|领补贴券|领券|领取/.test(text)) {
    return 'pending_claim';
  }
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
    const value = buildUtcDate(now.getUTCFullYear(), Number(monthDay[1]), Number(monthDay[2]), endOfDay);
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
    const validTo =
      buildUtcDate(Number(range[4]), Number(range[5]), Number(range[6]), true) ?? defaultTo;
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

/**
 * 把拼多多网页卡片文本解析成标准券列表。
 *
 * 支持：`满300减50`、`满200减30`、`8.5折 最高减50`、`无门槛减5`，以及有效期、
 * `已领取` / `去使用` 等状态。含积分兑换 / 付费购买 / 支付等字样的条目会被直接丢弃。
 */
export function parseCouponCardsFromText(
  rawItems: readonly string[],
  entry: ClaimEntry,
  now: Date = new Date(),
): CouponItem[] {
  const out: CouponItem[] = [];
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
    const scope: CouponScope = /店铺券/.test(text)
      ? 'shop'
      : /(?:地区|区域|省|市)消费券/.test(text)
        ? 'region'
        : 'all';
    const shopId: string | null = null;
    const hash = createHash('sha256')
      .update(
        `${type}|${entry}|${title}|${parsed.kind}|${parsed.amount ?? ''}|${parsed.percent ?? ''}|${parsed.threshold}|${parsed.maxDiscount ?? ''}|${scope}|${shopId ?? ''}|${validTo.slice(0, 10)}`,
      )
      .digest('hex')
      .slice(0, 12);
    const id = `${type}:${entry}:${hash}`;
    if (seen.has(id)) continue;
    seen.add(id);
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
      shopId,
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
// 注入到页面里的 DOM 读取函数（不依赖 DOM lib，方便桌面端 tsc 编译）
// ---------------------------------------------------------------------------

interface DomNodeLike {
  innerText?: string;
  textContent?: string | null;
  tagName?: string;
  children?: ArrayLike<unknown>;
  /** 真实 DOM 的父元素链：券卡片容器兜底向上查找用（假 DOM 可不实现）。 */
  parentElement?: DomNodeLike | null;
  closest?: (selector: string) => DomNodeLike | null;
  setAttribute?: (name: string, value: string) => void;
  getAttribute?: (name: string) => string | null;
  getBoundingClientRect?: () => { width: number; height: number };
  naturalWidth?: number;
  naturalHeight?: number;
  width?: number;
  height?: number;
  src?: string;
  click?: () => void;
}

interface DomDocumentLike {
  body?: { innerText?: string; textContent?: string | null };
  querySelectorAll(selector: string): ArrayLike<DomNodeLike>;
  querySelector?: (selector: string) => DomNodeLike | null;
}

/**
 * 读取页面 `body.innerText`。
 *
 * ⚠️ 本函数会被 `page.evaluate` 序列化进浏览器隔离上下文执行：函数体必须 100% 自包含，
 * 只能通过 `globalThis.document` 读 DOM，绝不引用任何外层函数或模块常量（否则真实
 * Puppeteer 里会抛 `ReferenceError: xxx is not defined`）。
 */
function cardradarReadBodyText(): string {
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  return doc?.body?.innerText ?? doc?.body?.textContent ?? '';
}

/**
 * 切到「扫码登录」页签（纯 DOM 操作）。
 *
 * 实机抓包确认现网 `login.html` 打开后默认停在「手机登录」页签（页面上 `imgs: []`、
 * `canvases: 0`），二维码 `<img class="qr-code-box">` 要等点击「扫码登录」页签后才渲染。
 * 这里只在**文案精确命中**页签、且不命中支付 / 下单等禁区文案时点一次，点不到就返回
 * `false`，绝不点支付、下单、开通类按钮。
 *
 * 函数体自带正则与 `document` 读取（不依赖 DOM lib，也不依赖外层常量），这样被
 * `page.evaluate` 序列化进页面后依然能独立运行。
 */
function cardradarSwitchToQrLoginTab(): boolean {
  const tabPattern = /^(?:扫码登录|二维码登录|切换扫码登录)$/;
  const unsafePattern =
    /支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|充值|积分兑换|兑\s*换|消耗\s*\d+\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车/i;
  const holder = globalThis as unknown as { document?: DomDocumentLike };
  const doc = holder.document;
  if (!doc?.querySelectorAll) return false;
  let nodes: ArrayLike<DomNodeLike>;
  try {
    nodes = doc.querySelectorAll('button, a, span, div');
  } catch {
    return false;
  }
  const limit = Math.min(nodes.length, 400);
  // 两轮扫描：先点最内层叶子节点（`children.length === 0`），再退到父级容器。
  // 现网页签常是 `<div><span>扫码登录</span></div>`，外层 div 文案也匹配，但点击事件
  // 往往只绑在里层 span 上，先点叶子才不会白点一次。
  for (const pass of ['leaf', 'container'] as const) {
    for (let index = 0; index < limit; index += 1) {
      const node = nodes[index];
      if (!node) continue;
      const tagName = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
      const childCount = node.children?.length ?? 0;
      const leaf = childCount === 0;
      const leafLike =
        leaf || tagName === 'button' || tagName === 'a' || tagName === 'span' || tagName === 'div';
      if (!leafLike) continue;
      if (pass === 'leaf' && !leaf) continue;
      if (pass === 'container' && leaf) continue;
      const text = (node.innerText ?? node.textContent ?? '').replace(/\s+/g, '');
      if (!tabPattern.test(text)) continue;
      if (unsafePattern.test(text)) continue;
      if (typeof node.getBoundingClientRect === 'function') {
        try {
          const rect = node.getBoundingClientRect();
          if (rect && (rect.width <= 0 || rect.height <= 0)) continue;
        } catch {
          // 读不到尺寸时按可见处理，交给点击结果兜底。
        }
      }
      if (typeof node.click !== 'function') continue;
      try {
        node.click();
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * 页面轻滚一次，触发懒加载券列表渲染。
 *
 * ⚠️ 与其它 `page.evaluate` 回调一样必须 100% 自包含；只调 `globalThis.scrollBy`，
 * 假 DOM 没有 `scrollBy` 时静默跳过。
 */
function cardradarLightScroll(): void {
  const holder = globalThis as unknown as { scrollBy?: (x: number, y: number) => void };
  if (typeof holder.scrollBy === 'function') holder.scrollBy(0, 320);
}

/**
 * 从页面 `<img>` 的 `data:` 地址兜底取出二维码。
 *
 * `handle.screenshot()` 在无头模式裁切、元素尺寸为 0 或跨域 iframe 里会失败；而现网二维
 * 码本身就是 `<img class="qr-code-box" src="data:image/png;base64,...">`，直接读 `src`
 * 更可靠。只接受宽高均 `>= 80px` 的图片，避免把页面上的小图标当成二维码。
 */
function cardradarExtractQrDataUrl(selectors: readonly string[]): string | null {
  const holder = globalThis as unknown as { document?: DomDocumentLike };
  const doc = holder.document;
  if (!doc?.querySelectorAll) return null;
  const candidates = Array.isArray(selectors) ? selectors : [];
  const dataUrlPattern = /^data:image\/(?:png|jpeg|webp);base64,/i;
  for (const selector of candidates) {
    if (typeof selector !== 'string' || !selector) continue;
    let nodes: ArrayLike<DomNodeLike>;
    try {
      nodes = doc.querySelectorAll(selector);
    } catch {
      continue;
    }
    const limit = Math.min(nodes.length, 20);
    for (let index = 0; index < limit; index += 1) {
      const node = nodes[index];
      if (!node) continue;
      let src = '';
      try {
        src = typeof node.getAttribute === 'function' ? (node.getAttribute('src') ?? '') : (node.src ?? '');
      } catch {
        src = '';
      }
      if (!src || !dataUrlPattern.test(src)) continue;
      let width = node.naturalWidth && node.naturalWidth > 0 ? node.naturalWidth : (node.width ?? 0);
      let height = node.naturalHeight && node.naturalHeight > 0 ? node.naturalHeight : (node.height ?? 0);
      if ((width < 80 || height < 80) && typeof node.getBoundingClientRect === 'function') {
        try {
          const rect = node.getBoundingClientRect();
          if (rect) {
            width = Math.max(width, Number(rect.width) || 0);
            height = Math.max(height, Number(rect.height) || 0);
          }
        } catch {
          // 尺寸读不到时继续用属性值判断。
        }
      }
      if (width < 80 || height < 80) {
        const attrWidth = Number(node.getAttribute?.('width') ?? NaN);
        const attrHeight = Number(node.getAttribute?.('height') ?? NaN);
        if (Number.isFinite(attrWidth)) width = Math.max(width, attrWidth);
        if (Number.isFinite(attrHeight)) height = Math.max(height, attrHeight);
      }
      if (!(width >= 80) || !(height >= 80)) continue;
      return src;
    }
  }
  return null;
}

/**
 * 读取单个元素**实时** `innerText`。
 *
 * 拼多多列表页会复用 DOM 节点：候选按钮在收集时是「立即领取」，几百毫秒后可能
 * 被复用成「开通月卡」。点击前必须重新读一次实时文案再校验。
 */
function cardradarReadElementText(selector: string): string {
  // 自包含：被 page.evaluate 序列化进浏览器后不能依赖模块作用域。
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  const target = typeof selector === 'string' ? (doc?.querySelector?.(selector) ?? null) : null;
  if (!target) return '';
  return (target.innerText ?? target.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 一次性扫描常见验证码 / 滑块容器，返回命中的选择器列表（DOM 指纹）。
 *
 * 选择器必须由调用方以参数传入（`page.evaluate(fn, [...VERIFY_WIDGET_SELECTORS])`）：
 * 序列化进浏览器后模块常量是不存在的，直接引用会被 catch 吞掉、导致第三层安全红线失效。
 */
function cardradarDetectVerificationWidgets(selectors: readonly string[]): string[] {
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  if (!doc?.querySelector) return [];
  const candidates = Array.isArray(selectors) ? selectors : [];
  const hits: string[] = [];
  for (const selector of candidates) {
    if (typeof selector !== 'string' || !selector) continue;
    try {
      if (doc.querySelector(selector)) hits.push(selector);
    } catch {
      // 非法选择器在旧版 Chromium 上可能抛错，跳过即可。
    }
  }
  return hits;
}

function cardradarCollectCouponCards(): string[] {
  // 自包含：被 page.evaluate 序列化进浏览器后不能依赖模块作用域。
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  if (!doc) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string): void => {
    const text = value.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 500) return;
    if (!/券|满|折|减|领|红包|签到|砸金蛋/.test(text)) return;
    if (seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  const nodes = doc.querySelectorAll('[class*="coupon"], [class*="Coupon"], [class*="voucher"], [class*="card"], li');
  const limit = Math.min(nodes.length, 200);
  for (let index = 0; index < limit; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    push(node.innerText ?? node.textContent ?? '');
    if (out.length >= 80) break;
  }
  // 现网券卡片经常没有 coupon/card 类名，只是普通块级节点：常规选择器结果不足时，
  // 补扫一轮含券面 / 金额关键词的块级文本（去重后交给外层统一解析）。
  if (out.length < 3) {
    let blocks: ArrayLike<DomNodeLike> = [];
    try {
      blocks = doc.querySelectorAll('div, span, p, section, li');
    } catch {
      blocks = [];
    }
    const blockLimit = Math.min(blocks.length, 200);
    for (let index = 0; index < blockLimit; index += 1) {
      const node = blocks[index];
      if (!node) continue;
      const text = node.innerText ?? node.textContent ?? '';
      if (!/券|满|折|减|红包|签到|砸金蛋/.test(text)) continue;
      push(text);
      if (out.length >= 80) break;
    }
  }
  if (out.length === 0) {
    const body = doc.body?.innerText ?? doc.body?.textContent ?? '';
    for (const line of body.split(/\n+/)) push(line);
  }
  return out;
}

interface ClaimCandidate {
  text: string;
  cardText: string;
  selector: string;
  /** 券卡片容器的选择器，用于点击后复读卡片实时状态。 */
  cardSelector: string;
}

function cardradarCollectClaimCandidates(): ClaimCandidate[] {
  // 自包含：被 page.evaluate 序列化进浏览器后不能依赖模块作用域。
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  if (!doc) return [];
  // 以下正则必须写在函数体内：序列化进浏览器后模块常量不可见。
  const safeVerbPattern = /领取|领券|免费领|抢券|签到|砸金蛋|红包/;
  const unsafePattern =
    /支付|付款|下单|购买|结算|开通|续费|自动扣费|试用|体验卡|省钱月卡|月卡|会员|年卡|季卡|连续包月|免密|先用后付|充值|积分兑换|兑\s*换|消耗\s*\d+\s*积分|立即抢购|去支付|绑定银行卡|实付|加购|加入购物车|购物车/i;
  const nonClaimablePattern = /已领取|已使用|已核销|已过期|已失效|已抢光|去使用|立即使用|可使用|待领取|未领取/;
  const nodes = doc.querySelectorAll(
    'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] [class*="btn"]',
  );
  const out: ClaimCandidate[] = [];
  const seen = new Set<string>();
  const remember = (text: string, cardText: string): boolean => {
    const key = `${text}|${cardText}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const limit = Math.min(nodes.length, 120);
  for (let index = 0; index < limit; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    const text = (node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const card = node.closest?.('[class*="coupon"], [class*="card"], li') ?? node;
    const cardText = (card.innerText ?? card.textContent ?? text).replace(/\s+/g, ' ').trim();
    if (!remember(text, cardText)) continue;
    const attribute = `data-cardradar-claim-${index}`;
    node.setAttribute?.(attribute, '1');
    const cardAttribute = `data-cardradar-card-${index}`;
    card.setAttribute?.(cardAttribute, '1');
    out.push({
      text,
      cardText,
      selector: `[${attribute}="1"]`,
      cardSelector: `[${cardAttribute}="1"]`,
    });
  }
  // 真实拼多多 H5 的「立即领取 / 免费领 / 砸金蛋」经常是裸 `<div>` / `<span>` 叶子节点，
  // 既没有 button 标签也没有 btn 类名；补扫一轮安全文案的叶子节点，并向上找券卡片容器。
  let leaves: ArrayLike<DomNodeLike> = [];
  try {
    leaves = doc.querySelectorAll('div, span');
  } catch {
    leaves = [];
  }
  const leafLimit = Math.min(leaves.length, 240);
  for (let index = 0; index < leafLimit && out.length < 160; index += 1) {
    const node = leaves[index];
    if (!node) continue;
    if ((node.children?.length ?? 0) !== 0) continue;
    const text = (node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 2 || text.length > 20) continue;
    if (unsafePattern.test(text) || nonClaimablePattern.test(text)) continue;
    if (!safeVerbPattern.test(text)) continue;
    let card = node.closest?.('[class*="coupon"], [class*="card"], li') ?? null;
    if (!card) {
      // 没有语义类名时，向上找最近「短文本 + 券面关键词」的祖先作为卡片容器。
      let cursor = node.parentElement ?? null;
      for (let depth = 0; cursor && depth < 6; depth += 1) {
        const candidateText = (cursor.innerText ?? cursor.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (candidateText && candidateText.length <= 400 && /券|满|折|减|红包|签到|砸金蛋/.test(candidateText)) {
          card = cursor;
          break;
        }
        cursor = cursor.parentElement ?? null;
      }
    }
    if (!card) card = node;
    const cardText = (card.innerText ?? card.textContent ?? text).replace(/\s+/g, ' ').trim() || text;
    if (!remember(text, cardText)) continue;
    const attribute = `data-cardradar-claim-x${index}`;
    node.setAttribute?.(attribute, '1');
    const cardAttribute = `data-cardradar-card-x${index}`;
    card.setAttribute?.(cardAttribute, '1');
    out.push({
      text,
      cardText,
      selector: `[${attribute}="1"]`,
      cardSelector: `[${cardAttribute}="1"]`,
    });
  }
  return out;
}

interface PriceBaselineRaw {
  listPrice: number | null;
  subsidyPrice: number | null;
  variantKey: string | null;
}

function cardradarReadPriceBaseline(): PriceBaselineRaw {
  // 自包含：被 page.evaluate 序列化进浏览器后不能依赖模块作用域。
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  const doc = globalWithDom.document ?? null;
  const text = doc?.body?.innerText ?? doc?.body?.textContent ?? '';
  const pick = (patterns: RegExp[]): number | null => {
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value)) return value;
      }
    }
    return null;
  };
  const listPrice = pick([
    /(?:原价|券前价|市场价|划线价)[^\d]{0,8}(\d+(?:\.\d+)?)/,
    /[¥￥]\s*(\d+(?:\.\d+)?)/,
  ]);
  const subsidyPrice = pick([
    /(?:百亿补贴价|补贴价|到手价|券后价)[^\d]{0,8}(\d+(?:\.\d+)?)/,
    /(?:百亿补贴)[^\d]{0,12}(\d+(?:\.\d+)?)/,
  ]);
  return { listPrice, subsidyPrice, variantKey: null };
}

// ---------------------------------------------------------------------------
// 内部错误类型
// ---------------------------------------------------------------------------

class NeedVerifyError extends Error {
  readonly reason: VerifyReason;

  constructor(reason: VerifyReason) {
    super(VERIFY_STOP_MESSAGE);
    this.name = 'NeedVerifyError';
    this.reason = reason;
  }
}

class NotLoggedInError extends Error {
  constructor() {
    super('尚未登录拼多多，请先完成扫码登录');
    this.name = 'NotLoggedInError';
  }
}

class PageShapeChangedError extends Error {
  constructor(message = '拼多多页面结构已变化，未能识别所需元素') {
    super(message);
    this.name = 'PageShapeChangedError';
  }
}

/**
 * 读取 Cookie 失败（CDP 异常 / 浏览器正在退出）。
 *
 * 绝不能把读失败伪装成 `[]`：那会被上层判定成 `NOT_LOGGED_IN`，把一次网络抖动
 * 升级成「用户掉登录」，进而误触发熔断。
 */
class CookieReadError extends Error {
  constructor() {
    super('读取本机浏览器 Cookie 失败，请稍后重试（不会因此判定为未登录）');
    this.name = 'CookieReadError';
  }
}

/** ProfileLock 心跳失锁：必须立刻停手，绝不在失锁后继续驱动 Chromium。 */
class LockLostError extends Error {
  constructor() {
    super('本机拼多多 Profile 锁心跳已丢失，浏览器已关闭，请重新登录后再试');
    this.name = 'LockLostError';
  }
}

/**
 * 正在运行的浏览器进程表，只用于进程退出前的兜底强杀。
 *
 * CLI 收到 SIGINT / SIGTERM 后若 5 秒内没能优雅关停，就调用
 * `forceKillDesktopBrowsers()` 把残留的无头 Chromium 全部 SIGKILL，避免留下
 * 占着 Profile 目录的孤儿进程。
 */
const ACTIVE_BROWSERS = new Set<DesktopBrowser>();

/** 兜底强杀所有本适配器启动的浏览器进程，返回被处理的进程数。 */
export function forceKillDesktopBrowsers(): number {
  let killed = 0;
  for (const browser of ACTIVE_BROWSERS) {
    const child = browser.process?.() ?? null;
    if (!child || typeof child.kill !== 'function') continue;
    try {
      child.kill('SIGKILL');
      killed += 1;
    } catch {
      // 进程已退出 / 无权结束，忽略即可。
    }
  }
  ACTIVE_BROWSERS.clear();
  return killed;
}

function rememberBrowser(browser: DesktopBrowser): void {
  ACTIVE_BROWSERS.add(browser);
}

function forgetBrowser(browser: DesktopBrowser): void {
  ACTIVE_BROWSERS.delete(browser);
}

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------

export interface DesktopChromiumAdapterOptions {
  /** 本机浏览器用户目录；默认 `~/.cardradar/pdd-profile/`。 */
  profileDir?: string;
  /** 注入浏览器启动函数，单测用；注入后不会调用真实 Chrome。 */
  browserLauncher?: BrowserLauncher;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  now?: () => Date;
  qrTtlMs?: number;
  lockStaleMs?: number;
  lockHeartbeatMs?: number;
  pageTimeoutMs?: number;
  executablePath?: string;
  headless?: boolean;
  onNotify?: (payload: LocalNotification) => void;
  /** 点击领券后异步收敛轮询间隔（毫秒）；默认 250ms。 */
  claimOutcomePollIntervalMs?: number;
  /** 点击领券后最大轮询次数；默认 4 次。 */
  claimOutcomeMaxPolls?: number;
}

export class DesktopChromiumAdapter implements PddCoreAdapter {
  readonly id = 'desktop-chromium';
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set<AdapterCapability>([
    'qr_login',
    'coupon_wallet_read',
    'coupon_claim',
    'activity_page_read',
    'desktop_notification',
    'local_profile_lock',
  ]);

  private readonly options: DesktopChromiumAdapterOptions;
  private readonly now: () => Date;
  private readonly profileDir: string;
  private readonly machine: SessionMachine;
  private readonly pageTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly lockHeartbeatMs: number;
  private readonly claimOutcomePollIntervalMs: number;
  private readonly claimOutcomeMaxPolls: number;
  private browser: DesktopBrowser | null = null;
  private page: DesktopPage | null = null;
  private lock: ProfileLock | null = null;
  private stopHeartbeat: (() => void) | null = null;
  /** P0-4：心跳一旦丢失就置 true，后续操作立即返回 PROFILE_LOCKED。 */
  private lockLost = false;
  /** P0-1：串行操作锁链，保证同一时刻只有一个操作在驱动同一个 page。 */
  private opChain: Promise<unknown> = Promise.resolve();
  /** P0-1：并发调用 ensureBrowser 时只允许一次真实启动。 */
  private launchingPromise: Promise<{ browser: DesktopBrowser; page: DesktopPage }> | null = null;
  private lastNotification: LocalNotification | null = null;
  /**
   * 云端动态免费活动清单注入的入口覆盖（仅免费入口，且每个 URL 都通过
   * `isSafeDynamicActivityUrl` 校验）。绝不允许覆盖付费 `monthly_card`。
   */
  private entryUrlOverrides: Partial<Record<ClaimEntry, string>> = {};

  constructor(options: DesktopChromiumAdapterOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.profileDir =
      options.profileDir ?? path.join(os.homedir(), '.cardradar', 'pdd-profile');
    this.pageTimeoutMs = options.pageTimeoutMs ?? 15_000;
    this.lockStaleMs = options.lockStaleMs ?? 90_000;
    this.lockHeartbeatMs =
      options.lockHeartbeatMs ?? Math.max(1_000, Math.floor(this.lockStaleMs / 3));
    this.claimOutcomePollIntervalMs =
      typeof options.claimOutcomePollIntervalMs === 'number' &&
      Number.isFinite(options.claimOutcomePollIntervalMs) &&
      options.claimOutcomePollIntervalMs >= 0
        ? Math.floor(options.claimOutcomePollIntervalMs)
        : 250;
    this.claimOutcomeMaxPolls =
      typeof options.claimOutcomeMaxPolls === 'number' &&
      Number.isFinite(options.claimOutcomeMaxPolls) &&
      options.claimOutcomeMaxPolls >= 0
        ? Math.floor(options.claimOutcomeMaxPolls)
        : 4;
    this.machine = new SessionMachine({
      now: this.now,
      qrTtlMs: options.qrTtlMs ?? 120_000,
      onNotify: (notification) => {
        this.lastNotification = notification;
        this.options.onNotify?.(notification);
      },
    });
  }

  // ---- 本机 Profile 锁与浏览器生命周期 ----

  private async ensureProfileDir(): Promise<void> {
    await fsp.mkdir(this.profileDir, { recursive: true, mode: 0o700 });
    try {
      await fsp.chmod(this.profileDir, 0o700);
    } catch {
      // Windows 等平台可能不支持 POSIX 权限，忽略即可。
    }
  }

  private async acquireLock(): Promise<void> {
    if (this.lock) return;
    await this.ensureProfileDir();
    const lock = new ProfileLock(path.join(this.profileDir, 'profile.lock'), 'cardradar-desktop', {
      staleMs: this.lockStaleMs,
    });
    await lock.acquire({ waitMs: 0 });
    this.lock = lock;
    this.lockLost = false;
    this.stopHeartbeat = lock.startHeartbeat(this.lockHeartbeatMs, () => {
      this.stopHeartbeat = null;
      // P0-4：心跳丢失意味着本进程已不再持有 Profile，必须立刻停止驱动 Chromium。
      this.lockLost = true;
      void this.closeBrowserResources();
    });
  }

  private async releaseLock(): Promise<void> {
    const stop = this.stopHeartbeat;
    this.stopHeartbeat = null;
    if (stop) stop();
    const lock = this.lock;
    this.lock = null;
    if (!lock) return;
    try {
      await lock.release();
    } catch {
      // 释放失败不覆盖上层业务错误；锁本身带心跳超时自愈。
    }
  }

  /** P0-1：把一次完整浏览器操作串到锁链尾部，绝不并发争用同一个 page。 */
  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(operation, operation);
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** P0-4：失锁后任何页面操作都必须立刻失败，绝不重新拉起浏览器。 */
  private assertLockAlive(): void {
    if (this.lockLost) throw new LockLostError();
  }

  /** 关闭页面与浏览器（不释放锁），供失锁兜底与 logout / dispose 复用。 */
  private async closeBrowserResources(): Promise<void> {
    const page = this.page;
    this.page = null;
    if (page?.close) {
      try {
        await page.close();
      } catch {
        // 忽略页面关闭失败，继续关闭浏览器。
      }
    }
    const browser = this.browser;
    this.browser = null;
    this.launchingPromise = null;
    if (!browser) return;
    try {
      await browser.close();
      forgetBrowser(browser);
    } catch {
      // 关闭失败时保留进程句柄，供 CLI 异常退出时兜底强杀。
    }
  }

  private resolveExecutablePath(hasCustomLauncher: boolean): string {
    if (this.options.executablePath) return this.options.executablePath;
    const env = this.options.env ?? process.env;
    const explicit = env.PDD_CHROME_PATH?.trim() || env.CHROME_PATH?.trim();
    if (hasCustomLauncher) return explicit || 'injected-browser';
    return findBrowserExecutable(env, this.options.platform ?? process.platform);
  }

  /**
   * P0-1：确保浏览器与页面可用。
   *
   * 并发调用方共享同一个 `launchingPromise`，只会真正启动一次浏览器；启动前后都
   * 复查 `lockLost`，绝不会在失锁后继续使用 Chromium。
   */
  private async ensureBrowser(): Promise<{ browser: DesktopBrowser; page: DesktopPage }> {
    this.assertLockAlive();
    if (this.browser && this.page && !(this.page.isClosed?.() ?? false)) {
      return { browser: this.browser, page: this.page };
    }
    if (this.launchingPromise) return this.launchingPromise;
    const launch = this.launchBrowserAndPage();
    this.launchingPromise = launch;
    try {
      return await launch;
    } finally {
      if (this.launchingPromise === launch) this.launchingPromise = null;
    }
  }

  private async launchBrowserAndPage(): Promise<{ browser: DesktopBrowser; page: DesktopPage }> {
    this.assertLockAlive();
    let browser = this.browser;
    if (!browser) {
      await this.acquireLock();
      this.assertLockAlive();
      try {
        const launcher = this.options.browserLauncher ?? defaultBrowserLauncher;
        const executablePath = this.resolveExecutablePath(Boolean(this.options.browserLauncher));
        browser = await launcher({
          executablePath,
          profileDir: this.profileDir,
          headless: this.options.headless ?? true,
          args: DESKTOP_CHROMIUM_ARGS,
        });
        if (this.lockLost) {
          // 启动期间锁被抢走：立刻关掉这个浏览器，绝不让它继续写 Profile。
          try {
            await browser.close();
          } catch {
            // 忽略关闭失败，抛失锁错误即可。
          }
          throw new LockLostError();
        }
        this.browser = browser;
        rememberBrowser(browser);
      } catch (error) {
        await this.releaseLock();
        throw error;
      }
    }
    this.assertLockAlive();
    if (this.page && !(this.page.isClosed?.() ?? false)) {
      return { browser, page: this.page };
    }
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout?.(this.pageTimeoutMs);
      // 移动端视口：默认 800×600 会把登录页的「扫码登录」页签与二维码裁到首屏之外。
      await page.setViewport?.({ width: 430, height: 860, deviceScaleFactor: 2 });
      this.page = page;
      return { browser, page };
    } catch (error) {
      // 页面创建失败同样属于启动异常：关闭浏览器并释放 ProfileLock。
      const broken = this.browser;
      this.browser = null;
      if (broken) {
        try {
          await broken.close();
          forgetBrowser(broken);
        } catch {
          // 关闭失败时保留进程句柄，供 CLI 异常退出时兜底强杀。
        }
      }
      await this.releaseLock();
      throw error;
    }
  }

  private toErrorResult<T>(error: unknown): AdapterResult<T> {
    if (error instanceof NeedVerifyError) {
      return {
        ok: false,
        error: { code: 'NEED_VERIFY', message: VERIFY_STOP_MESSAGE, retryable: false },
      };
    }
    if (error instanceof ProfileLockHeldError) {
      return {
        ok: false,
        error: {
          code: 'PROFILE_LOCKED',
          message: '本机拼多多 Profile 正被其他 CardRadar 进程占用，请稍后重试',
          retryable: true,
        },
      };
    }
    if (error instanceof NotLoggedInError) {
      return {
        ok: false,
        error: { code: 'NOT_LOGGED_IN', message: error.message, retryable: false },
      };
    }
    if (error instanceof PageShapeChangedError) {
      return {
        ok: false,
        error: { code: 'PAGE_SHAPE_CHANGED', message: error.message, retryable: true },
      };
    }
    if (error instanceof LockLostError) {
      return {
        ok: false,
        error: { code: 'PROFILE_LOCKED', message: error.message, retryable: true },
      };
    }
    if (error instanceof CookieReadError) {
      return {
        ok: false,
        error: { code: 'NETWORK', message: error.message, retryable: true },
      };
    }
    if (error instanceof BrowserExecutableNotFoundError) {
      return {
        ok: false,
        error: { code: 'UNSUPPORTED', message: error.message, retryable: false },
      };
    }
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: '桌面浏览器适配器操作失败，请稍后重试',
        retryable: true,
      },
    };
  }

  // ---- 会话状态机辅助 ----

  private enterNeedVerify(reason: VerifyReason): QrLoginSession {
    const machine = this.machine;
    if (machine.state === 'NEED_VERIFY') return machine.snapshot;
    if (machine.state === 'IDLE' || machine.state === 'EXPIRED') {
      machine.start('');
    }
    if (machine.state === 'QR_READY') {
      machine.markScanned();
    }
    if (machine.state === 'SCANNING' || machine.state === 'LOGGED_IN') {
      return machine.markNeedVerify(reason);
    }
    return machine.snapshot;
  }

  private enterLoggedIn(accountLabel: string): QrLoginSession {
    const machine = this.machine;
    if (machine.state === 'LOGGED_IN') return machine.snapshot;
    if (machine.state === 'IDLE' || machine.state === 'EXPIRED') {
      machine.start('');
    }
    if (machine.state === 'QR_READY') {
      machine.markScanned();
    }
    if (machine.state === 'SCANNING') {
      return machine.markLoggedIn(accountLabel || 'pdd***xx');
    }
    return machine.snapshot;
  }

  // ---- 页面读取辅助 ----

  /**
   * 注入云端动态免费活动清单（热更新入口 URL，免发新版客户端）。
   *
   * 只采纳 `isSafeDynamicActivityUrl` 放行的免费入口地址；`monthly_card` 等付费入口
   * 一律忽略，非法地址静默跳过并保留原入口。
   */
  setEntryUrlOverrides(overrides: Partial<Record<ClaimEntry, string>>): void {
    if (!overrides || typeof overrides !== 'object') return;
    const next = { ...this.entryUrlOverrides };
    for (const [entry, url] of Object.entries(overrides)) {
      if (!isClaimEntry(entry) || entry === 'monthly_card') continue;
      if (typeof url !== 'string' || !isSafeDynamicActivityUrl(url)) continue;
      next[entry] = url.trim();
    }
    this.entryUrlOverrides = next;
  }

  /** 解析入口的最终 URL：云端覆盖优先，且任何命中黑名单的地址都直接拒绝导航。 */
  private resolveEntryUrl(entry: ClaimEntry): string {
    const override = this.entryUrlOverrides[entry];
    const target = typeof override === 'string' && override.length > 0 ? override : ENTRY_URLS[entry];
    if (entry === 'monthly_card' || isBlockedActivityUrl(target)) {
      // 红线兜底：付费订阅 / 下单 / 收银台页面绝不打开。
      throw new PageShapeChangedError('已拦截付费 / 下单类活动入口，绝不打开');
    }
    return target;
  }

  /** 入口已下线时拼多多会 302 到 portal.html / offline.html：绝不能当成「今天没券」。 */
  private assertNotGuidancePage(url: string): void {
    const pathname = activityUrlPath(typeof url === 'string' ? url : '');
    if (pathname === null) return;
    if (GUIDANCE_ACTIVITY_PATH_FRAGMENTS.some((fragment) => pathname.includes(fragment))) {
      throw new PageShapeChangedError(GUIDANCE_PAGE_MESSAGE);
    }
  }

  /**
   * SPA 水合补等：`domcontentloaded` 后正文过短说明前端还没渲染完。
   *
   * 只有真实 Puppeteer 页才带 `waitForTimeout`（离线单测的假页没有该方法），
   * 所以假页单测完全不受影响。
   */
  private async hydrateSpaPageText(page: DesktopPage, initialText: string): Promise<string> {
    const pageWithWait = page as DesktopPage & { waitForTimeout?: (delay: number) => Promise<unknown> };
    if (typeof pageWithWait.waitForTimeout !== 'function') return initialText;
    let text = initialText;
    for (let attempt = 0; attempt < SPA_HYDRATE_MAX_ATTEMPTS; attempt += 1) {
      if (text.trim().length >= SPA_MIN_BODY_TEXT_LENGTH) return text;
      try {
        await pageWithWait.waitForTimeout(SPA_HYDRATE_WAIT_MS);
      } catch {
        return text;
      }
      this.assertNotGuidancePage(page.url());
      text = await this.readBodyText(page);
    }
    return text;
  }

  private async readBodyText(page: DesktopPage): Promise<string> {
    const text = await page.evaluate(cardradarReadBodyText);
    return typeof text === 'string' ? text : '';
  }

  private async assertNoVerification(page: DesktopPage): Promise<void> {
    const detection = detectVerificationPage(
      page.url(),
      await this.readBodyText(page),
      await this.collectVerificationHints(page),
    );
    if (detection.needVerify) {
      const reason = detection.reason ?? 'unknown';
      this.enterNeedVerify(reason);
      throw new NeedVerifyError(reason);
    }
  }

  /**
   * P0-3：三层验证页检测的运行时部分。
   *
   * 返回子 frame 文本与 DOM 指纹（验证码 / 滑块容器），交给纯函数 `detectVerificationPage`
   * 统一判定；任何一层读取失败都不影响主文档判定。
   */
  private async collectVerificationHints(page: DesktopPage): Promise<string[]> {
    const hints: string[] = [];
    let frames: DesktopFrame[] = [];
    let mainFrame: DesktopFrame | null = null;
    try {
      frames = page.frames?.() ?? [];
      mainFrame = page.mainFrame?.() ?? null;
    } catch {
      frames = [];
    }
    for (const frame of frames.slice(0, 6)) {
      if (mainFrame && frame === mainFrame) continue;
      try {
        if (typeof frame.text === 'function') {
          const text = await frame.text();
          if (typeof text === 'string' && text.trim()) hints.push(text);
          continue;
        }
        if (typeof frame.evaluate === 'function') {
          const text = await frame.evaluate(cardradarReadBodyText);
          if (typeof text === 'string' && text.trim()) hints.push(text);
          continue;
        }
        if (typeof frame.content === 'function') {
          const content = await frame.content();
          if (typeof content === 'string' && content.trim()) {
            const visible = content
              .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
              .trim();
            if (visible) hints.push(visible);
          }
        }
      } catch {
        // 子 frame 已分离 / 跨域时读不到，跳过。
      }
    }
    try {
      const widgets = await page.evaluate(cardradarDetectVerificationWidgets, [...VERIFY_WIDGET_SELECTORS]);
      if (Array.isArray(widgets)) {
        for (const selector of widgets) {
          if (typeof selector === 'string' && selector.trim()) {
            hints.push(`verification-widget:${selector}`);
          }
        }
      }
    } catch {
      // 页面正在跳转时 evaluate 可能失败，交由主文档文本继续判断。
    }
    return hints;
  }

  private async readCookies(browser: DesktopBrowser): Promise<DesktopBrowserCookie[]> {
    try {
      const cookies = await browser.cookies();
      return Array.isArray(cookies) ? cookies : [];
    } catch {
      // P0-3：读 Cookie 失败是「可重试的读取异常」，绝不能伪造空数组误判未登录。
      throw new CookieReadError();
    }
  }

  private hasLoginCookie(cookies: readonly DesktopBrowserCookie[]): boolean {
    return cookies.some(
      (cookie) => LOGIN_COOKIE_NAMES.has(cookie.name) && typeof cookie.value === 'string' && cookie.value.length > 0,
    );
  }

  private accountLabelFromCookies(cookies: readonly DesktopBrowserCookie[]): string | null {
    const idCookie = cookies.find(
      (cookie) => (cookie.name === 'pdd_user_id' || cookie.name === 'pdd_user_uin') && cookie.value.length > 0,
    );
    if (idCookie) return buildMaskedAccountLabel(idCookie.value);
    const tokenCookie = cookies.find((cookie) => cookie.name === 'PDDAccessToken' && cookie.value.length > 0);
    if (tokenCookie) return buildMaskedAccountLabel(fingerprint(tokenCookie.value));
    return null;
  }

  /**
   * 截取页面上的二维码。
   *
   * 先按选择器逐个 `screenshot`；截不到（无头裁切、元素尺寸为 0、跨域）时，再读一次匹配
   * `<img>` 的 `data:image/...;base64,` src 作为兜底——现网二维码本身就是一个 data URL。
   */
  private async captureQrImageOnce(page: DesktopPage): Promise<string | null> {
    for (const selector of QR_SELECTORS) {
      let handle: DesktopElementHandle | null = null;
      try {
        handle = await page.$(selector);
      } catch {
        handle = null;
      }
      if (!handle) continue;
      // 小图标（宽或高 <80px）不可能是二维码：直接跳过，避免截到角标 / logo。
      if (typeof handle.boundingBox === 'function') {
        let box: { width: number; height: number } | null = null;
        try {
          box = await handle.boundingBox();
        } catch {
          box = null;
        }
        if (!box || !(box.width >= 80) || !(box.height >= 80)) continue;
      }
      try {
        const base64 = await handle.screenshot({ encoding: 'base64', type: 'png' });
        if (typeof base64 === 'string' && base64.length > 0) {
          return `data:image/png;base64,${base64}`;
        }
      } catch {
        // 截图失败：换下一个候选选择器，最后走数据 URL 兜底。
      }
    }
    try {
      const dataUrl = await page.evaluate(cardradarExtractQrDataUrl, [...QR_SELECTORS]);
      if (
        typeof dataUrl === 'string' &&
        /^data:image\/(?:png|jpeg|webp);base64,/i.test(dataUrl)
      ) {
        return dataUrl;
      }
    } catch {
      // 页面正在跳转时 evaluate 可能失败，按「没找到二维码」返回。
    }
    return null;
  }

  private async captureQrImage(page: DesktopPage, waitTimeoutMs: number): Promise<string | null> {
    let selectorAppeared = false;
    if (page.waitForSelector && waitTimeoutMs > 0) {
      try {
        await page.waitForSelector(QR_WAIT_SELECTORS.join(', '), {
          timeout: waitTimeoutMs,
          visible: true,
        });
        selectorAppeared = true;
      } catch {
        // 继续按选择器逐个查找；找不到时由调用方返回 PAGE_SHAPE_CHANGED。
      }
    }
    const first = await this.captureQrImageOnce(page);
    if (first) return first;
    // 二维码节点刚挂载但图片还在异步解码时，做最多 3 次短等待重取（仅在主等待阶段启用）。
    if (selectorAppeared && waitTimeoutMs >= 2_000) {
      for (let retry = 0; retry < 3; retry += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const next = await this.captureQrImageOnce(page);
        if (next) return next;
      }
    }
    return null;
  }

  private async readCouponCards(page: DesktopPage): Promise<string[]> {
    const raw = await page.evaluate(cardradarCollectCouponCards);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }

  private async collectClaimCandidates(page: DesktopPage): Promise<ClaimCandidate[]> {
    const raw = await page.evaluate(cardradarCollectClaimCandidates);
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is ClaimCandidate =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as ClaimCandidate).text === 'string' &&
        typeof (item as ClaimCandidate).cardText === 'string' &&
        typeof (item as ClaimCandidate).selector === 'string',
    );
  }

  /**
   * 现网领券入口是纯 SPA：`domcontentloaded` 时券列表往往还没渲染。
   *
   * 只有真实 Puppeteer 页才带 `waitForTimeout`（离线单测的假页没有该方法），
   * 因此这里天然对单测零影响。等待后轻滚一次，触发懒加载，再做验证检测与扫描。
   */
  private async warmUpSpaPage(page: DesktopPage): Promise<void> {
    const pageWithWait = page as DesktopPage & { waitForTimeout?: (delay: number) => Promise<unknown> };
    if (typeof pageWithWait.waitForTimeout !== 'function') return;
    try {
      await pageWithWait.waitForTimeout(SPA_RENDER_WAIT_MS);
    } catch {
      return;
    }
    try {
      await page.evaluate(cardradarLightScroll);
    } catch {
      // 轻滚失败不影响后续扫描：懒加载只是「尽力」。
    }
  }

  /**
   * 无面额免费互动入口（每日签到 / 砸金蛋）的确定性券 id。
   *
   * 点击前页面不展示具体面额，因此不能按券面生成 id；这里只按「入口 + 券种」算
   * sha256，保证 `readCouponEntry` 与 `claimCoupon` 两侧算出同一个 id。
   */
  private buildInteractionCouponId(entry: ClaimEntry): string {
    const type = ENTRY_COUPON_TYPES[entry] ?? 'promo_general';
    const hash = createHash('sha256')
      .update(`interaction|${type}|${entry}|free`)
      .digest('hex')
      .slice(0, 12);
    return `${type}:${entry}:${hash}`;
  }

  /** 为签到 / 砸金蛋这类「领完才出面额」的免费入口生成一条安全券条目。 */
  private buildInteractionCoupon(entry: ClaimEntry, rawText: string, status: CouponStatus): CouponItem {
    const now = this.now();
    return {
      id: this.buildInteractionCouponId(entry),
      type: ENTRY_COUPON_TYPES[entry] ?? 'promo_general',
      title: interactionCouponTitle(entry, rawText),
      discountKind: 'fixed_amount',
      amount: null,
      percent: null,
      maxDiscount: null,
      threshold: 0,
      scope: 'all',
      scopeRefs: [],
      regionCode: null,
      shopId: null,
      validFrom: now.toISOString(),
      validTo: new Date(now.getTime() + 7 * 86_400_000 - 1).toISOString(),
      claimedAt: status === 'available' ? now.toISOString() : null,
      status,
      sourceEntry: entry,
      stackable: true,
      requiresVerify: false,
    };
  }

  // ---- PddCoreAdapter 实现 ----

  async startQrLogin(): Promise<AdapterResult<QrLoginSession>> {
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        if (this.machine.state !== 'IDLE') this.machine.reset();
        const { browser, page } = await this.ensureBrowser();
        await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
        await this.assertNoVerification(page);

        const cookies = await this.readCookies(browser);
        if (this.hasLoginCookie(cookies)) {
          const label = this.accountLabelFromCookies(cookies) ?? 'pdd***xx';
          return { ok: true, value: this.enterLoggedIn(label) };
        }

        // 现网登录页默认停在「手机登录」页签，二维码要切到「扫码登录」后才渲染：
        // 先快速看一眼（页面本身已有二维码就不多点一次），没有再点页签。
        let qrImage = await this.captureQrImage(page, 1_500);
        if (!qrImage) {
          let switched = false;
          try {
            switched = (await page.evaluate(cardradarSwitchToQrLoginTab)) === true;
          } catch {
            switched = false;
          }
          if (switched) {
            // 点完页签立刻复查验证页：出现安全验证必须马上停手（红线）。
            await this.assertNoVerification(page);
            qrImage = await this.captureQrImage(page, Math.min(this.pageTimeoutMs, 8_000));
          }
        }
        if (!qrImage) throw new PageShapeChangedError('登录页未找到二维码，可能页面结构已变化');
        await this.assertNoVerification(page);
        return { ok: true, value: this.machine.start(qrImage) };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async pollQrLogin(sessionId: string): Promise<AdapterResult<QrLoginSession>> {
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        if (!sessionId || sessionId !== this.machine.snapshot.sessionId) {
          return {
            ok: false,
            error: { code: 'INTERNAL', message: '扫码会话已失效，请重新生成二维码', retryable: false },
          };
        }
        const snapshot = this.machine.snapshot;
        if (snapshot.state === 'IDLE' || snapshot.state === 'EXPIRED') {
          return { ok: true, value: snapshot };
        }
        if (!this.browser || !this.page) {
          return { ok: true, value: snapshot };
        }
        const { browser, page } = await this.ensureBrowser();
        await this.assertNoVerification(page);
        if (this.machine.state === 'NEED_VERIFY' || this.machine.state === 'LOGGED_IN') {
          return { ok: true, value: this.machine.snapshot };
        }
        if (this.machine.checkExpiry()) {
          return { ok: true, value: this.machine.snapshot };
        }

        const cookies = await this.readCookies(browser);
        // P0-1：登录判定必须以有效登录 Cookie 为硬前提；不能仅凭 URL 离开 /login
        // 就认为已登录（chrome-error://、about:blank 或未登录跳转都可能误判）。
        if (this.hasLoginCookie(cookies)) {
          const label = this.accountLabelFromCookies(cookies) ?? 'pdd***xx';
          return { ok: true, value: this.enterLoggedIn(label) };
        }

        const bodyText = await this.readBodyText(page);
        if (QR_EXPIRED_PATTERN.test(bodyText)) {
          if (this.machine.canTransition('EXPIRED')) {
            return { ok: true, value: this.machine.markExpired() };
          }
          return { ok: true, value: this.machine.snapshot };
        }
        if (QR_SCANNED_PATTERN.test(bodyText) && this.machine.state === 'QR_READY') {
          return { ok: true, value: this.machine.markScanned() };
        }
        return { ok: true, value: this.machine.snapshot };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async getSessionSnapshot(): Promise<AdapterResult<QrLoginSession>> {
    return { ok: true, value: this.machine.snapshot };
  }

  async logout(): Promise<AdapterResult<void>> {
    return this.runExclusive(async () => {
      try {
        if (this.browser && !this.lockLost) {
          try {
            const cookies = await this.browser.cookies();
            if (cookies.length > 0) await this.browser.deleteCookie(...cookies);
          } catch {
            // Cookie 清理失败也要重置内存会话；绝不删除本机收藏 / 心愿单文件。
          }
        }
        this.machine.reset();
        // P1：登出必须真正关掉无头浏览器并释放 ProfileLock，避免残留进程占着 Profile。
        await this.closeBrowserResources();
        await this.releaseLock();
        return { ok: true, value: undefined };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async readCouponEntry(entry: ClaimEntry): Promise<AdapterResult<CouponItem[]>> {
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        const { browser, page } = await this.ensureBrowser();
        const entryUrl = this.resolveEntryUrl(entry);
        await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
        // 入口失效时拼多多会 302 到 portal.html / offline.html：明确报「已下线」，
        // 绝不能静默返回空列表让上层误以为「今天没券」。
        this.assertNotGuidancePage(page.url());
        await this.warmUpSpaPage(page);
        let bodyText = await this.readBodyText(page);
        bodyText = await this.hydrateSpaPageText(page, bodyText);
        await this.assertNoVerification(page);

        const cookies = await this.readCookies(browser);
        if (!this.hasLoginCookie(cookies) || LOGIN_REQUIRED_PATTERN.test(bodyText)) {
          throw new NotLoggedInError();
        }

        const raw = await this.readCouponCards(page);
        await this.assertNoVerification(page);
        let items = parseCouponCardsFromText(raw, entry, this.now());
        // 每日签到 / 砸金蛋这类免费互动入口，点击前页面上常常没有具体面额：
        // 只要存在通过安全校验的候选按钮，就生成一条 pending_claim 条目去领取，
        // 领完的真实红包由「领后自动同步券包」补齐，绝不因为无面额而整页跳过。
        let candidates: ClaimCandidate[] = [];
        if (items.length === 0) {
          candidates = await this.collectClaimCandidates(page);
        }
        if (items.length === 0 && (entry === 'checkin_page' || entry === 'egg_smash_page')) {
          const safeCandidate = candidates.find(
            (candidate) =>
              candidate.text.trim().length > 0 &&
              isSafeFreeClaimButton(candidate.text) &&
              !isUnsafeClaimButton(candidate.text) &&
              !isUnsafeClaimButton(candidate.cardText),
          );
          if (safeCandidate) {
            items = [this.buildInteractionCoupon(entry, safeCandidate.cardText || safeCandidate.text, 'pending_claim')];
          }
        }
        if (items.length === 0) {
          // 只有「完全空白壳」才是页面结构变化；正常渲染但今天暂时没券必须返回空数组，
          // 绝不能把「今天没新券」误报成崩溃错误。
          const blankShell = bodyText.trim().length === 0 && raw.length === 0 && candidates.length === 0;
          if (blankShell) throw new PageShapeChangedError('领券入口页未识别到券卡片');
        }
        return { ok: true, value: items };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async claimCoupon(entry: ClaimEntry, couponId: string): Promise<AdapterResult<CouponClaimResult>> {
    const startedAt = this.now().getTime();
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        if (!couponId) {
          return {
            ok: false,
            error: { code: 'INTERNAL', message: '缺少要领取的券 id', retryable: false },
          };
        }
        const { browser, page } = await this.ensureBrowser();
        await page.goto(this.resolveEntryUrl(entry), { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
        await this.warmUpSpaPage(page);
        await this.assertNoVerification(page);

        const cookies = await this.readCookies(browser);
        if (!this.hasLoginCookie(cookies)) throw new NotLoggedInError();
        const bodyText = await this.readBodyText(page);
        if (LOGIN_REQUIRED_PATTERN.test(bodyText)) throw new NotLoggedInError();

        const rawCandidates = await this.collectClaimCandidates(page);
        await this.assertNoVerification(page);
        const candidates = rawCandidates.filter(
          (candidate) => candidate.text.trim().length > 0 && candidate.selector.trim().length > 0,
        );
        // 无面额免费互动入口（签到 / 砸金蛋）按确定性 id 匹配安全候选。
        const interactionTarget =
          (entry === 'checkin_page' || entry === 'egg_smash_page') &&
          couponId === this.buildInteractionCouponId(entry);
        const matching = interactionTarget
          ? candidates.filter((candidate) => !isUnsafeClaimButton(candidate.cardText))
          : candidates.filter((candidate) =>
              parseCouponCardsFromText([candidate.cardText], entry, this.now()).some(
                (item) => item.id === couponId,
              ),
            );
        // 只把仍未领取（pending_claim）的卡片纳入可点击候选，避免重复点击已领取券。
        const claimable = interactionTarget
          ? matching
          : matching.filter((candidate) =>
              parseCouponCardsFromText([candidate.cardText], entry, this.now()).some(
                (item) => item.id === couponId && item.status === 'pending_claim',
              ),
            );
        // 双重安全校验：按钮文案与外层卡片文案都要干净，防止「省钱月卡 / 开通会员」
        // 卡片里那个写着「免费领取」的按钮被误点。
        const safeCandidates = claimable.filter(
          (candidate) =>
            isSafeFreeClaimButton(candidate.text) &&
            !isUnsafeClaimButton(candidate.text) &&
            !isUnsafeClaimButton(candidate.cardText),
        );

        if (safeCandidates.length === 0) {
          const alreadyClaimed = matching.some((candidate) =>
            /已领取|已使用|去使用/.test(`${candidate.text} ${candidate.cardText}`),
          );
          if (alreadyClaimed) {
            const coupon =
              parseCouponCardsFromText(
                matching.map((candidate) => candidate.cardText),
                entry,
                this.now(),
              ).find((item) => item.id === couponId) ?? null;
            return {
              ok: true,
              value: this.buildClaimResult('already_claimed', coupon, '该券已领取，无需重复操作', startedAt),
            };
          }
          if (matching.length > 0) {
            return {
              ok: false,
              error: {
                code: 'INTERNAL',
                message: '按钮文案未通过免费领券安全校验，已拒绝点击',
                retryable: false,
              },
            };
          }
          return {
            ok: true,
            value: this.buildClaimResult('no_coupon_found', null, '入口页未找到指定免费券', startedAt),
          };
        }

        const target = safeCandidates[0];
        if (
          !target ||
          !isSafeFreeClaimButton(target.text) ||
          isUnsafeClaimButton(target.text) ||
          isUnsafeClaimButton(target.cardText)
        ) {
          return {
            ok: false,
            error: {
              code: 'INTERNAL',
              message: '按钮文案未通过免费领券安全校验，已拒绝点击',
              retryable: false,
            },
          };
        }

        // P0-2：点击前重新读取目标元素实时 innerText 复核，防止 DOM 被复用后点错按钮。
        await this.assertLiveClaimButtonSafe(page, target);

        // 点击前最后一次验证页检测；检测到验证立即停手，绝不自动点击。
        await this.assertNoVerification(page);
        await page.click(target.selector);
        // 单次最多点击 1 个按钮；点击后立刻再次检测验证。
        await this.assertNoVerification(page);

        // P0-6：点击后复核结果，未确认成功一律按 failed 返回，绝不伪造 claimed。
        // P0-2：真实 XHR / toast 存在 300–1000ms 延迟；无信号时在可控窗口内短轮询，
        // 出现成功或明确失败提示立即返回。
        let outcome = await this.verifyClaimOutcome(page, target, entry, couponId);
        if (!outcome.confirmed && !outcome.failureSignal) {
          for (
            let poll = 0;
            poll < this.claimOutcomeMaxPolls && this.claimOutcomePollIntervalMs > 0;
            poll += 1
          ) {
            await this.waitForClaimOutcomePoll(page, this.claimOutcomePollIntervalMs);
            await this.assertNoVerification(page);
            outcome = await this.verifyClaimOutcome(page, target, entry, couponId);
            if (outcome.confirmed || outcome.failureSignal) break;
          }
        }
        if (!outcome.confirmed) {
          return {
            ok: true,
            value: this.buildClaimResult('failed', null, outcome.message, startedAt),
          };
        }
        return {
          ok: true,
          value: this.buildClaimResult('claimed', outcome.coupon, outcome.message, startedAt),
        };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  private async readElementText(page: DesktopPage, selector: string): Promise<string> {
    if (!selector) return '';
    const text = await page.evaluate(cardradarReadElementText, selector);
    return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  }

  /**
   * P0-2：点击前实时文案复核。
   *
   * 列表页会复用 DOM 节点，「立即领取」在点击瞬间可能已经变成「开通月卡」或「已领取」。
   * 这里重新读一次实时文案，任何一项不满足就抛 `PAGE_SHAPE_CHANGED` 并且**不点击**。
   */
  private async assertLiveClaimButtonSafe(page: DesktopPage, target: ClaimCandidate): Promise<void> {
    let liveText = '';
    try {
      liveText = await this.readElementText(page, target.selector);
    } catch {
      throw new PageShapeChangedError('点击前读取按钮实时文案失败，已拒绝点击');
    }
    if (!liveText) {
      throw new PageShapeChangedError('待点击按钮已不在页面上（DOM 已变化），已拒绝点击');
    }
    if (
      isUnsafeClaimButton(liveText) ||
      !isSafeFreeClaimButton(liveText) ||
      NON_CLAIMABLE_STATUS_PATTERN.test(liveText)
    ) {
      throw new PageShapeChangedError('按钮文案在点击前发生变化（疑似被复用 / 已领取 / 付费入口），已拒绝点击');
    }
  }

  /** 领券结果轮询等待：优先页面自身的异步等待能力，否则退回定时器。 */
  private async waitForClaimOutcomePoll(page: DesktopPage, ms: number): Promise<void> {
    if (ms <= 0) return;
    const pageWithWait = page as DesktopPage & { waitForTimeout?: (delay: number) => Promise<unknown> };
    if (typeof pageWithWait.waitForTimeout === 'function') {
      try {
        await pageWithWait.waitForTimeout(ms);
        return;
      } catch {
        // 页面正在跳转时等待可能失败，退回定时器继续轮询。
      }
    }
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * P0-6：点击后结果复核。
   *
   * 只有出现成功信号（目标按钮 / 券卡片上的「已领取 / 去使用 / 领取成功 / 已发放」，
   * 状态从 `pending_claim` 变为 `available`，或页面级成功 toast）才算 `claimed`；
   * 命中失败提示或读不到任何成功迹象时，一律 `failed` 且不返回券，绝不写入券包。
   */
  private async verifyClaimOutcome(
    page: DesktopPage,
    target: ClaimCandidate,
    entry: ClaimEntry,
    couponId: string,
  ): Promise<{
    confirmed: boolean;
    coupon: CouponItem | null;
    message: string;
    failureSignal: boolean;
  }> {
    let bodyText = '';
    try {
      bodyText = await this.readBodyText(page);
    } catch {
      bodyText = '';
    }
    const buttonText = await this.readElementText(page, target.selector).catch(() => '');
    const cardText = target.cardSelector
      ? await this.readElementText(page, target.cardSelector).catch(() => '')
      : '';
    const scopedText = `${buttonText}\n${cardText}`;
    const parsedLive = cardText
      ? (parseCouponCardsFromText([cardText], entry, this.now()).find((item) => item.id === couponId) ?? null)
      : null;
    // 状态从 pending_claim 变成 available 也算成功信号（比文案更硬）。
    const statusChanged = parsedLive?.status === 'available';
    // 无面额互动入口（签到 / 砸金蛋）没有可解析的券面，只能看明确的成功文案。
    const interactionTarget =
      (entry === 'checkin_page' || entry === 'egg_smash_page') &&
      couponId === this.buildInteractionCouponId(entry);
    const successSignal =
      CLAIM_SUCCESS_PATTERN.test(scopedText) ||
      CLAIM_SUCCESS_TOAST_PATTERN.test(bodyText) ||
      // 互动入口的成功 toast 文案与「领取成功」不同（签到成功 / 砸蛋成功），
      // 但只认互动专属文案，避免被页面上其它券的「已领取」误判。
      (interactionTarget &&
        (INTERACTION_SUCCESS_PATTERN.test(scopedText) || /签到成功|砸蛋成功|砸金蛋成功/.test(bodyText))) ||
      statusChanged;

    const failure = CLAIM_FAILURE_PATTERN.exec(`${scopedText}\n${bodyText}`)?.[0] ?? null;
    if (failure && !successSignal) {
      return {
        confirmed: false,
        coupon: null,
        message: `页面提示「${failure}」，本次领券未确认成功，已按失败处理`,
        failureSignal: true,
      };
    }
    if (!successSignal) {
      return {
        confirmed: false,
        coupon: null,
        message: '点击后未检测到成功信号（未出现「已领取 / 去使用 / 领取成功」），已按失败处理',
        failureSignal: false,
      };
    }

    const base =
      parsedLive ??
      parseCouponCardsFromText([target.cardText], entry, this.now()).find((item) => item.id === couponId) ??
      (interactionTarget ? this.buildInteractionCoupon(entry, target.cardText || target.text, 'pending_claim') : null);
    const coupon: CouponItem | null = base
      ? {
          ...base,
          status: 'available',
          claimedAt: this.now().toISOString(),
          requiresVerify: false,
        }
      : null;
    return { confirmed: true, coupon, message: '已领取免费优惠券', failureSignal: false };
  }

  private buildClaimResult(
    status: CouponClaimResult['status'],
    coupon: CouponItem | null,
    message: string,
    startedAt: number,
  ): CouponClaimResult {
    const finishedAt = this.now();
    return {
      taskId: `claim:${coupon?.sourceEntry ?? 'entry'}:${coupon?.id ?? 'unknown'}`,
      status,
      coupon,
      message,
      durationMs: Math.max(0, finishedAt.getTime() - startedAt),
      finishedAt: finishedAt.toISOString(),
    };
  }

  async readCouponWallet(): Promise<AdapterResult<UserCouponWallet>> {
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        const { browser, page } = await this.ensureBrowser();
        await page.goto(COUPON_WALLET_URL, { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
        this.assertNotGuidancePage(page.url());
        await this.warmUpSpaPage(page);
        await this.assertNoVerification(page);

        const cookies = await this.readCookies(browser);
        if (!this.hasLoginCookie(cookies)) throw new NotLoggedInError();
        let bodyText = await this.readBodyText(page);
        bodyText = await this.hydrateSpaPageText(page, bodyText);
        if (LOGIN_REQUIRED_PATTERN.test(bodyText)) throw new NotLoggedInError();

        const raw = await this.readCouponCards(page);
        await this.assertNoVerification(page);
        const parsed = parseCouponCardsFromText(raw, 'coupon_center', this.now());
        // 合法空券包（页面已渲染、只是没有可用券）必须返回空列表，不误报错；
        // 只有完全空白壳才说明页面结构变了。
        if (parsed.length === 0 && raw.length === 0 && bodyText.trim().length === 0) {
          throw new PageShapeChangedError('券包页未识别到券卡片');
        }

        const now = this.now();
        const seen = new Set<string>();
        const items: CouponItem[] = [];
        for (const item of parsed) {
          if (item.status !== 'available') continue;
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        const countsByType = Object.fromEntries(COUPON_TYPES.map((type) => [type, 0])) as Record<
          CouponType,
          number
        >;
        for (const item of items) countsByType[item.type] += 1;
        const soon = now.getTime() + 24 * 3_600_000;
        const expiringSoonIds = items
          .filter((item) => {
            const expiresAt = Date.parse(item.validTo);
            return Number.isFinite(expiresAt) && expiresAt >= now.getTime() && expiresAt <= soon;
          })
          .map((item) => item.id);
        const accountLabel =
          this.accountLabelFromCookies(cookies) ?? this.machine.snapshot.accountLabel ?? 'pdd***xx';
        return {
          ok: true,
          value: {
            accountLabel,
            updatedAt: now.toISOString(),
            items,
            countsByType,
            expiringSoonIds,
          },
        };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async readActivityPrice(goodsId: string): Promise<AdapterResult<PriceBaseline>> {
    return this.runExclusive(async () => {
      try {
        this.assertLockAlive();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(goodsId)) {
          return {
            ok: false,
            error: { code: 'UNSUPPORTED', message: '商品 id 格式不合法', retryable: false },
          };
        }
        const { page } = await this.ensureBrowser();
        await page.goto(`https://mobile.yangkeduo.com/goods.html?goods_id=${encodeURIComponent(goodsId)}`, {
          waitUntil: 'domcontentloaded',
          timeout: this.pageTimeoutMs,
        });
        await this.assertNoVerification(page);
        const raw = await page.evaluate(cardradarReadPriceBaseline);
        await this.assertNoVerification(page);
        if (!raw || (raw.listPrice === null && raw.subsidyPrice === null)) {
          throw new PageShapeChangedError('商品详情页未识别到价格');
        }
        return {
          ok: true,
          value: {
            listPrice: raw.listPrice,
            subsidyPrice: raw.subsidyPrice,
            observedAt: this.now().toISOString(),
            source: 'pdd_goods_detail',
            variantKey: raw.variantKey,
          },
        };
      } catch (error) {
        return this.toErrorResult(error);
      }
    });
  }

  async notify(payload: LocalNotification): Promise<AdapterResult<void>> {
    this.lastNotification = payload;
    this.options.onNotify?.(payload);
    return { ok: true, value: undefined };
  }

  async dispose(): Promise<void> {
    return this.runExclusive(async () => {
      await this.closeBrowserResources();
      await this.releaseLock();
    });
  }
}

/** 类型层红线：桌面适配器不允许出现任何支付 / 下单 / 加购 / 积分兑换成员。 */
export const DESKTOP_ADAPTER_IS_PAYMENT_FREE: NoForbiddenMembers<DesktopChromiumAdapter> = true;
