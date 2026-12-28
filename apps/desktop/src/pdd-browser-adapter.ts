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
const COUPON_WALLET_URL = 'https://mobile.yangkeduo.com/coupon_center.html';

const ENTRY_URLS: Record<ClaimEntry, string> = {
  brand_subsidy_activity: 'https://mobile.yangkeduo.com/brand_subsidy_activity.html',
  coupon_center: 'https://mobile.yangkeduo.com/coupon_center.html',
  checkin_page: 'https://mobile.yangkeduo.com/checkin_page.html',
  egg_smash_page: 'https://mobile.yangkeduo.com/egg_smash_page.html',
  monthly_card: 'https://mobile.yangkeduo.com/monthly_card.html',
  personal_center: 'https://mobile.yangkeduo.com/personal_center.html',
};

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

/** 支付 / 下单 / 加购 / 积分兑换等按钮文案：命中即拒绝点击。 */
const UNSAFE_CLAIM_PATTERN =
  /支付|付款|下单|购买|结算|开通|续费|充值|积分兑换|兑\s*换|消耗\s*\d+\s*积分|立即抢购|去支付|月卡开通|绑定银行卡|实付|加购|加入购物车|购物车/i;

/** 明确的免费领券按钮文案。 */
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
] as const;

/** 已领取 / 已使用等状态文案，不能被当成可点击的免费领券按钮。 */
const NON_CLAIMABLE_STATUS_PATTERN = /已领取|已使用|已核销|已过期|已失效|已抢光|去使用|立即使用|可使用|待领取|未领取/;

const QR_SELECTORS = [
  'img.qr-img',
  '.qr-code img',
  'img[src*="qr"]',
  'canvas.qr-code',
  'img[alt*="二维码"]',
  '[class*="qrcode"] img',
  '[class*="qr"] img',
];

const QR_EXPIRED_PATTERN = /二维码已过期|二维码已失效|二维码失效|重新获取二维码|点击刷新/;
const QR_SCANNED_PATTERN = /已扫码|扫描成功|请在手机上确认|请在手机端确认/;
const LOGIN_REQUIRED_PATTERN = /请先登录|请登录|扫码登录|立即登录|登录后(?:查看|领取|使用)/;
const COUPON_PAGE_HINT_PATTERN = /优惠券|满\s*\d+\s*减|折扣券|暂无优惠券|领券/;

const VERIFY_STOP_MESSAGE = '检测到拼多多安全验证，已停止自动操作，请在浏览器中手动完成验证';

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
  close?(): Promise<void>;
  isClosed?(): boolean;
  waitForSelector?(selector: string, options?: { timeout?: number; visible?: boolean }): Promise<unknown>;
}

export interface DesktopBrowser {
  newPage(): Promise<DesktopPage>;
  cookies(): Promise<DesktopBrowserCookie[]>;
  deleteCookie(...cookies: DesktopBrowserCookie[]): Promise<void>;
  close(): Promise<void>;
  isConnected?(): boolean;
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
  { pattern: /验证码(?!登录)|请完成验证|请输入验证码/, reason: 'captcha' },
  { pattern: /操作频繁|访问频繁|请求过于频繁/, reason: 'unusual_traffic' },
  { pattern: /安全验证|风险验证|风险校验|账号存在风险/, reason: 'risk_control' },
];

/** 识别安全验证页：命中即返回 `{ needVerify: true, reason }`。 */
export function detectVerificationPage(
  url: string,
  bodyText: string,
): { needVerify: boolean; reason: VerifyReason | null } {
  const urlText = typeof url === 'string' ? url : '';
  const body = typeof bodyText === 'string' ? bodyText : '';
  if (/psnl_verification/i.test(urlText)) {
    return { needVerify: true, reason: 'risk_control' };
  }
  for (const rule of VERIFY_TEXT_RULES) {
    if (rule.pattern.test(body)) {
      return { needVerify: true, reason: rule.reason };
    }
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

function parseDiscount(text: string): ParsedDiscount | null {
  const full = text.match(/满\s*(\d+(?:\.\d+)?)\s*元?\s*(?:可用)?\s*减\s*(\d+(?:\.\d+)?)/);
  if (full) {
    const threshold = toFiniteNumber(full[1]);
    const amount = toFiniteNumber(full[2]);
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
  const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*折(?:\s*(?:最高|最多)?减\s*(\d+(?:\.\d+)?))?/);
  if (percentMatch) {
    const rate = toFiniteNumber(percentMatch[1]);
    if (rate !== null && rate > 0 && rate < 10) {
      const thresholdMatch = text.match(/满\s*(\d+(?:\.\d+)?)/);
      return {
        kind: 'percent',
        amount: null,
        percent: Math.round((10 - rate) * 10 * 100) / 100,
        maxDiscount: toFiniteNumber(percentMatch[2]),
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
    const hash = createHash('sha256')
      .update(
        `${type}|${entry}|${title}|${parsed.kind}|${parsed.amount ?? ''}|${parsed.percent ?? ''}|${parsed.threshold}|${parsed.maxDiscount ?? ''}`,
      )
      .digest('hex')
      .slice(0, 12);
    const id = `${type}:${entry}:${hash}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const scope: CouponScope = /店铺券/.test(text)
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
// 注入到页面里的 DOM 读取函数（不依赖 DOM lib，方便桌面端 tsc 编译）
// ---------------------------------------------------------------------------

interface DomNodeLike {
  innerText?: string;
  textContent?: string | null;
  closest?: (selector: string) => DomNodeLike | null;
  setAttribute?: (name: string, value: string) => void;
}

interface DomDocumentLike {
  body?: { innerText?: string; textContent?: string | null };
  querySelectorAll(selector: string): ArrayLike<DomNodeLike>;
}

function getDomDocument(): DomDocumentLike | null {
  const globalWithDom = globalThis as unknown as { document?: DomDocumentLike };
  return globalWithDom.document ?? null;
}

function cardradarReadBodyText(): string {
  const doc = getDomDocument();
  return doc?.body?.innerText ?? doc?.body?.textContent ?? '';
}

function cardradarCollectCouponCards(): string[] {
  const doc = getDomDocument();
  if (!doc) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string): void => {
    const text = value.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 500) return;
    if (!/券|满|折|减|领/.test(text)) return;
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
}

function cardradarCollectClaimCandidates(): ClaimCandidate[] {
  const doc = getDomDocument();
  if (!doc) return [];
  const nodes = doc.querySelectorAll(
    'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] [class*="btn"]',
  );
  const out: ClaimCandidate[] = [];
  const limit = Math.min(nodes.length, 120);
  for (let index = 0; index < limit; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    const text = (node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const card = node.closest?.('[class*="coupon"], [class*="card"], li') ?? node;
    const cardText = (card.innerText ?? card.textContent ?? text).replace(/\s+/g, ' ').trim();
    const attribute = `data-cardradar-claim-${index}`;
    node.setAttribute?.(attribute, '1');
    out.push({ text, cardText, selector: `[${attribute}="1"]` });
  }
  return out;
}

interface PriceBaselineRaw {
  listPrice: number | null;
  subsidyPrice: number | null;
  variantKey: string | null;
}

function cardradarReadPriceBaseline(): PriceBaselineRaw {
  const doc = getDomDocument();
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
  private browser: DesktopBrowser | null = null;
  private page: DesktopPage | null = null;
  private lock: ProfileLock | null = null;
  private stopHeartbeat: (() => void) | null = null;
  private lastNotification: LocalNotification | null = null;

  constructor(options: DesktopChromiumAdapterOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.profileDir =
      options.profileDir ?? path.join(os.homedir(), '.cardradar', 'pdd-profile');
    this.pageTimeoutMs = options.pageTimeoutMs ?? 15_000;
    this.lockStaleMs = options.lockStaleMs ?? 90_000;
    this.lockHeartbeatMs =
      options.lockHeartbeatMs ?? Math.max(1_000, Math.floor(this.lockStaleMs / 3));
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
    this.stopHeartbeat = lock.startHeartbeat(this.lockHeartbeatMs, () => {
      this.stopHeartbeat = null;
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

  private resolveExecutablePath(hasCustomLauncher: boolean): string {
    if (this.options.executablePath) return this.options.executablePath;
    const env = this.options.env ?? process.env;
    const explicit = env.PDD_CHROME_PATH?.trim() || env.CHROME_PATH?.trim();
    if (hasCustomLauncher) return explicit || 'injected-browser';
    return findBrowserExecutable(env, this.options.platform ?? process.platform);
  }

  private async ensureBrowser(): Promise<{ browser: DesktopBrowser; page: DesktopPage }> {
    if (!this.browser) {
      await this.acquireLock();
      try {
        const launcher = this.options.browserLauncher ?? defaultBrowserLauncher;
        const executablePath = this.resolveExecutablePath(Boolean(this.options.browserLauncher));
        const browser = await launcher({
          executablePath,
          profileDir: this.profileDir,
          headless: this.options.headless ?? true,
          args: DESKTOP_CHROMIUM_ARGS,
        });
        this.browser = browser;
      } catch (error) {
        await this.releaseLock();
        throw error;
      }
    }
    if (this.page && !(this.page.isClosed?.() ?? false)) {
      return { browser: this.browser, page: this.page };
    }
    try {
      const page = await this.browser.newPage();
      page.setDefaultTimeout?.(this.pageTimeoutMs);
      this.page = page;
      return { browser: this.browser, page };
    } catch (error) {
      // 页面创建失败同样属于启动异常：关闭浏览器并释放 ProfileLock。
      const broken = this.browser;
      this.browser = null;
      if (broken) {
        try {
          await broken.close();
        } catch {
          // 忽略关闭失败，继续释放锁。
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

  private async readBodyText(page: DesktopPage): Promise<string> {
    const text = await page.evaluate(cardradarReadBodyText);
    return typeof text === 'string' ? text : '';
  }

  private async assertNoVerification(page: DesktopPage): Promise<void> {
    const detection = detectVerificationPage(page.url(), await this.readBodyText(page));
    if (detection.needVerify) {
      const reason = detection.reason ?? 'unknown';
      this.enterNeedVerify(reason);
      throw new NeedVerifyError(reason);
    }
  }

  private async readCookies(browser: DesktopBrowser): Promise<DesktopBrowserCookie[]> {
    try {
      return await browser.cookies();
    } catch {
      return [];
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

  private async captureQrImage(page: DesktopPage): Promise<string | null> {
    if (page.waitForSelector) {
      try {
        await page.waitForSelector(QR_SELECTORS.join(', '), {
          timeout: Math.min(this.pageTimeoutMs, 8_000),
          visible: true,
        });
      } catch {
        // 继续按选择器逐个查找；找不到时由调用方返回 PAGE_SHAPE_CHANGED。
      }
    }
    for (const selector of QR_SELECTORS) {
      let handle: DesktopElementHandle | null = null;
      try {
        handle = await page.$(selector);
      } catch {
        handle = null;
      }
      if (!handle) continue;
      try {
        const base64 = await handle.screenshot({ encoding: 'base64', type: 'png' });
        if (typeof base64 === 'string' && base64.length > 0) {
          return `data:image/png;base64,${base64}`;
        }
      } catch {
        // 换下一个候选选择器。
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

  // ---- PddCoreAdapter 实现 ----

  async startQrLogin(): Promise<AdapterResult<QrLoginSession>> {
    try {
      if (this.machine.state !== 'IDLE') this.machine.reset();
      const { browser, page } = await this.ensureBrowser();
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
      await this.assertNoVerification(page);

      const cookies = await this.readCookies(browser);
      if (this.hasLoginCookie(cookies)) {
        const label = this.accountLabelFromCookies(cookies) ?? 'pdd***xx';
        return { ok: true, value: this.enterLoggedIn(label) };
      }

      const qrImage = await this.captureQrImage(page);
      if (!qrImage) throw new PageShapeChangedError('登录页未找到二维码，可能页面结构已变化');
      await this.assertNoVerification(page);
      return { ok: true, value: this.machine.start(qrImage) };
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  async pollQrLogin(sessionId: string): Promise<AdapterResult<QrLoginSession>> {
    try {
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
      const currentUrl = page.url();
      const leftLoginPage = currentUrl.length > 0 && !currentUrl.includes('/login');
      if (this.hasLoginCookie(cookies) || leftLoginPage) {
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
  }

  async getSessionSnapshot(): Promise<AdapterResult<QrLoginSession>> {
    return { ok: true, value: this.machine.snapshot };
  }

  async logout(): Promise<AdapterResult<void>> {
    try {
      if (this.browser) {
        try {
          const cookies = await this.browser.cookies();
          if (cookies.length > 0) await this.browser.deleteCookie(...cookies);
        } catch {
          // Cookie 清理失败也要重置内存会话；绝不删除本机收藏 / 心愿单文件。
        }
      }
      this.machine.reset();
      return { ok: true, value: undefined };
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  async readCouponEntry(entry: ClaimEntry): Promise<AdapterResult<CouponItem[]>> {
    try {
      const { browser, page } = await this.ensureBrowser();
      await page.goto(ENTRY_URLS[entry], { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
      await this.assertNoVerification(page);

      const cookies = await this.readCookies(browser);
      const bodyText = await this.readBodyText(page);
      if (!this.hasLoginCookie(cookies) || LOGIN_REQUIRED_PATTERN.test(bodyText)) {
        throw new NotLoggedInError();
      }

      const raw = await this.readCouponCards(page);
      await this.assertNoVerification(page);
      const items = parseCouponCardsFromText(raw, entry, this.now());
      if (items.length === 0 && raw.length === 0 && !COUPON_PAGE_HINT_PATTERN.test(bodyText)) {
        throw new PageShapeChangedError('领券入口页未识别到券卡片');
      }
      return { ok: true, value: items };
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  async claimCoupon(entry: ClaimEntry, couponId: string): Promise<AdapterResult<CouponClaimResult>> {
    const startedAt = this.now().getTime();
    try {
      if (!couponId) {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: '缺少要领取的券 id', retryable: false },
        };
      }
      const { browser, page } = await this.ensureBrowser();
      await page.goto(ENTRY_URLS[entry], { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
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
      const matching = candidates.filter((candidate) =>
        parseCouponCardsFromText([candidate.cardText], entry, this.now()).some(
          (item) => item.id === couponId,
        ),
      );
      // 只把仍未领取（pending_claim）的卡片纳入可点击候选，避免重复点击已领取券。
      const claimable = matching.filter((candidate) =>
        parseCouponCardsFromText([candidate.cardText], entry, this.now()).some(
          (item) => item.id === couponId && item.status === 'pending_claim',
        ),
      );
      const safeCandidates = claimable.filter(
        (candidate) => isSafeFreeClaimButton(candidate.text) && !isUnsafeClaimButton(candidate.text),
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
      if (!target || !isSafeFreeClaimButton(target.text) || isUnsafeClaimButton(target.text)) {
        return {
          ok: false,
          error: {
            code: 'INTERNAL',
            message: '按钮文案未通过免费领券安全校验，已拒绝点击',
            retryable: false,
          },
        };
      }

      // 点击前最后一次检测；检测到验证立即停手，绝不自动点击。
      await this.assertNoVerification(page);
      await page.click(target.selector);
      // 单次最多点击 1 个按钮；点击后立刻再次检测验证。
      await this.assertNoVerification(page);

      const parsed =
        parseCouponCardsFromText([target.cardText], entry, this.now()).find(
          (item) => item.id === couponId,
        ) ?? null;
      const coupon: CouponItem | null = parsed
        ? {
            ...parsed,
            status: 'available',
            claimedAt: this.now().toISOString(),
            requiresVerify: false,
          }
        : null;
      return {
        ok: true,
        value: this.buildClaimResult('claimed', coupon, '已领取免费优惠券', startedAt),
      };
    } catch (error) {
      return this.toErrorResult(error);
    }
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
    try {
      const { browser, page } = await this.ensureBrowser();
      await page.goto(COUPON_WALLET_URL, { waitUntil: 'domcontentloaded', timeout: this.pageTimeoutMs });
      await this.assertNoVerification(page);

      const cookies = await this.readCookies(browser);
      if (!this.hasLoginCookie(cookies)) throw new NotLoggedInError();
      const bodyText = await this.readBodyText(page);
      if (LOGIN_REQUIRED_PATTERN.test(bodyText)) throw new NotLoggedInError();

      const raw = await this.readCouponCards(page);
      await this.assertNoVerification(page);
      const parsed = parseCouponCardsFromText(raw, 'coupon_center', this.now());
      if (parsed.length === 0 && raw.length === 0 && !COUPON_PAGE_HINT_PATTERN.test(bodyText)) {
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
  }

  async readActivityPrice(goodsId: string): Promise<AdapterResult<PriceBaseline>> {
    try {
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
  }

  async notify(payload: LocalNotification): Promise<AdapterResult<void>> {
    this.lastNotification = payload;
    this.options.onNotify?.(payload);
    return { ok: true, value: undefined };
  }

  async dispose(): Promise<void> {
    const page = this.page;
    this.page = null;
    if (page?.close) {
      try {
        await page.close();
      } catch {
        // 忽略页面关闭失败，继续关闭浏览器与释放锁。
      }
    }
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      try {
        await browser.close();
      } catch {
        // 忽略浏览器关闭失败，继续释放 ProfileLock。
      }
    }
    await this.releaseLock();
  }
}

/** 类型层红线：桌面适配器不允许出现任何支付 / 下单 / 加购 / 积分兑换成员。 */
export const DESKTOP_ADAPTER_IS_PAYMENT_FREE: NoForbiddenMembers<DesktopChromiumAdapter> = true;
