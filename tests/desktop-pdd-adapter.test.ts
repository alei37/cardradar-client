import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ClaimEntry, LocalNotification } from '@cardradar/pdd-core';
import {
  BROWSER_NOT_FOUND_MESSAGE,
  DesktopChromiumAdapter,
  buildMaskedAccountLabel,
  detectVerificationPage,
  findBrowserExecutable,
  forceKillDesktopBrowsers,
  isSafeDynamicActivityUrl,
  isSafeFreeClaimButton,
  isUnsafeClaimButton,
  parseCouponCardsFromText,
  type BrowserLauncher,
  type DesktopBrowser,
  type DesktopBrowserProcess,
  type DesktopBrowserCookie,
  type DesktopBrowserLaunchOptions,
  type DesktopElementHandle,
  type DesktopPage,
} from '../apps/desktop/src/pdd-browser-adapter.ts';

// ---------------------------------------------------------------------------
// 离线假浏览器（绝不启动真实 Chrome）
// ---------------------------------------------------------------------------

interface FakeClaimCandidate {
  text: string;
  cardText: string;
  selector: string;
  cardSelector?: string;
}

interface FakeClickEffect {
  buttonText?: string;
  cardSelector?: string;
  cardText?: string;
  bodyText?: string;
  /** 模拟真实 XHR / toast 延迟出现（毫秒）。 */
  delayMs?: number;
}

class FakeFrame {
  constructor(public textValue = '') {}

  async text(): Promise<string> {
    return this.textValue;
  }

  async content(): Promise<string> {
    return `<body>${this.textValue}</body>`;
  }
}

class FakePage implements DesktopPage {
  urlValue = 'about:blank';
  bodyText = '';
  qrBase64: string | null = 'ZmFrZS1xci1wbmc=';
  /** 页面上是否已经渲染出二维码（模拟「手机登录」页签下 `imgs: []`）。 */
  qrVisible = true;
  /** 页面上「扫码登录」页签的文案（空字符串表示没有这个页签）。 */
  qrTabLabel = '扫码登录';
  /** 点击「扫码登录」页签的次数（由真实 DOM 切换函数触发）。 */
  qrTabClicks = 0;
  /** 模拟 `handle.screenshot()` 不可用。 */
  screenshotFails = false;
  /** 二维码 `<img src>` 的 data URL（截图失败时的兜底来源）。 */
  qrImageSrc: string | null = null;
  /** 模拟 `handle.boundingBox()`；null 表示假 handle 不实现该方法。 */
  qrBox: { width: number; height: number } | null = null;
  /** 记录 `setViewport` 调用，验证移动端视口。 */
  viewportCalls: Array<{ width: number; height: number; deviceScaleFactor?: number }> = [];
  couponCards: string[] = [];
  candidates: FakeClaimCandidate[] = [];
  price: { listPrice: number | null; subsidyPrice: number | null; variantKey: string | null } | null = null;
  clicks: string[] = [];
  gotoCalls: string[] = [];
  /** 模拟入口失效后 302 到引导页 / 离线页。 */
  gotoRedirectUrl: string | null = null;
  /** 元素选择器 → 实时 innerText（模拟 DOM 复用导致文案变化）。 */
  elementTexts: Record<string, string> = {};
  /** 点击后的 DOM 变化（模拟按钮 / 卡片被替换成已领取状态或弹失败 toast）。 */
  clickEffects: Record<string, FakeClickEffect> = {};
  framesList: FakeFrame[] = [];
  verificationWidgets: string[] = [];
  gotoDelayMs = 0;
  activeGotos = 0;
  maxConcurrentGotos = 0;
  closed = false;

  async goto(url: string): Promise<void> {
    this.activeGotos += 1;
    this.maxConcurrentGotos = Math.max(this.maxConcurrentGotos, this.activeGotos);
    if (this.gotoDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.gotoDelayMs));
    this.urlValue = this.gotoRedirectUrl ?? url;
    this.gotoCalls.push(url);
    this.activeGotos -= 1;
  }

  url(): string {
    return this.urlValue;
  }

  async content(): Promise<string> {
    return this.bodyText;
  }

  async evaluate<T>(fn: (...args: any[]) => T | Promise<T>, ..._args: any[]): Promise<T> {
    const name = (fn as { name?: string }).name;
    // 二维码页签切换 / data URL 兜底读取：用真实函数跑在假 DOM 上，验证的是生产代码本身。
    if (name === 'cardradarSwitchToQrLoginTab' || name === 'cardradarExtractQrDataUrl') {
      const holder = globalThis as unknown as { document?: unknown };
      const previous = holder.document;
      holder.document = this.buildFakeDocument();
      try {
        return (await fn(..._args)) as T;
      } finally {
        holder.document = previous;
      }
    }
    let value: unknown = undefined;
    if (name === 'cardradarReadBodyText') value = this.bodyText;
    else if (name === 'cardradarCollectCouponCards') value = this.couponCards;
    else if (name === 'cardradarCollectClaimCandidates') value = this.candidates;
    else if (name === 'cardradarReadPriceBaseline') value = this.price;
    else if (name === 'cardradarDetectVerificationWidgets') value = this.verificationWidgets;
    else if (name === 'cardradarReadElementText') value = this.elementTexts[String(_args[0])] ?? '';
    return value as T;
  }

  /** 极简假 DOM：只提供二维码页签与二维码 `<img>` 两种节点。 */
  buildFakeDocument(): { querySelectorAll(selector: string): unknown[] } {
    const nodes: unknown[] = [];
    if (this.qrTabLabel) {
      nodes.push({
        tagName: 'SPAN',
        innerText: this.qrTabLabel,
        textContent: this.qrTabLabel,
        children: [],
        getBoundingClientRect: () => ({ width: 64, height: 24 }),
        click: () => {
          this.qrTabClicks += 1;
          this.qrVisible = true;
        },
      });
    }
    if (this.qrVisible && this.qrImageSrc) {
      const src = this.qrImageSrc;
      nodes.push({
        tagName: 'IMG',
        children: [],
        naturalWidth: 196,
        naturalHeight: 196,
        getAttribute: (attribute: string) => (attribute === 'src' ? src : null),
      });
    }
    return {
      querySelectorAll: (_selector: string) => nodes,
    };
  }

  async $(_selector: string): Promise<DesktopElementHandle | null> {
    if (this.qrBase64 === null || !this.qrVisible) return null;
    const handle: DesktopElementHandle = {
      screenshot: async () => {
        if (this.screenshotFails) throw new Error('Node is either not clickable or not an HTMLElement');
        return this.qrBase64 ?? '';
      },
    };
    if (this.qrBox) {
      const box = this.qrBox;
      handle.boundingBox = async () => box;
    }
    return handle;
  }

  async click(selector: string): Promise<void> {
    this.clicks.push(selector);
    const effect = this.clickEffects[selector];
    if (!effect) return;
    const apply = () => {
      if (effect.buttonText !== undefined) this.elementTexts[selector] = effect.buttonText;
      if (effect.cardSelector && effect.cardText !== undefined) {
        this.elementTexts[effect.cardSelector] = effect.cardText;
      }
      if (effect.bodyText !== undefined) this.bodyText = effect.bodyText;
    };
    if (effect.delayMs && effect.delayMs > 0) {
      setTimeout(apply, effect.delayMs);
      return;
    }
    apply();
  }

  setDefaultTimeout(_timeout: number): void {}

  async setViewport(viewport: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
  }): Promise<void> {
    this.viewportCalls.push(viewport);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async waitForSelector(_selector: string): Promise<unknown> {
    return true;
  }

  frames(): FakeFrame[] {
    return this.framesList;
  }
}

class FakeBrowser implements DesktopBrowser {
  readonly page = new FakePage();
  cookieJar: DesktopBrowserCookie[] = [];
  deletedCookieNames: string[] = [];
  closed = false;
  failCookies = false;
  closeFails = false;
  processChild: DesktopBrowserProcess | null = null;

  process(): DesktopBrowserProcess | null {
    return this.processChild;
  }

  async newPage(): Promise<DesktopPage> {
    return this.page;
  }

  async cookies(): Promise<DesktopBrowserCookie[]> {
    if (this.failCookies) throw new Error('CDP session closed');
    return [...this.cookieJar];
  }

  async deleteCookie(...cookies: DesktopBrowserCookie[]): Promise<void> {
    for (const cookie of cookies) {
      this.deletedCookieNames.push(cookie.name);
      this.cookieJar = this.cookieJar.filter(
        (current) => !(current.name === cookie.name && current.value === cookie.value),
      );
    }
  }

  async close(): Promise<void> {
    if (this.closeFails) throw new Error('browser close failed');
    this.closed = true;
  }
}

function createFakeLauncher(): {
  launcher: BrowserLauncher;
  launches: DesktopBrowserLaunchOptions[];
  getBrowser: () => FakeBrowser;
} {
  const launches: DesktopBrowserLaunchOptions[] = [];
  let browser: FakeBrowser | null = null;
  const launcher: BrowserLauncher = async (options) => {
    launches.push(options);
    browser = new FakeBrowser();
    return browser;
  };
  return {
    launcher,
    launches,
    getBrowser: () => {
      if (!browser) throw new Error('fake browser 尚未启动');
      return browser;
    },
  };
}

function tmpProfileDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cardradar-pdd-adapter-'));
}

// ---------------------------------------------------------------------------
// 纯函数：浏览器路径、安全按钮、验证页、脱敏、券文本解析
// ---------------------------------------------------------------------------

test('findBrowserExecutable honors env overrides and platform default locations', () => {
  assert.equal(
    findBrowserExecutable(
      { PDD_CHROME_PATH: '/opt/custom/chrome' },
      'linux',
      (candidate) => candidate === '/opt/custom/chrome',
    ),
    '/opt/custom/chrome',
  );
  assert.equal(
    findBrowserExecutable(
      { CHROME_PATH: 'C:\\Tools\\chrome.exe' },
      'win32',
      (candidate) => candidate === 'C:\\Tools\\chrome.exe',
    ),
    'C:\\Tools\\chrome.exe',
  );
  assert.equal(
    findBrowserExecutable({}, 'linux', (candidate) => candidate === '/usr/bin/chromium'),
    '/usr/bin/chromium',
  );

  const windowsPath = findBrowserExecutable(
    {
      ProgramFiles: 'C:\\PF',
      'ProgramFiles(x86)': 'C:\\PF86',
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    },
    'win32',
    (candidate) => candidate.endsWith('msedge.exe'),
  );
  assert.match(windowsPath, /Microsoft\\Edge\\Application\\msedge\.exe$/);

  const macPath = findBrowserExecutable({}, 'darwin', (candidate) =>
    candidate.includes('Google Chrome.app'),
  );
  assert.match(macPath, /Google Chrome\.app\/Contents\/MacOS\/Google Chrome$/);

  assert.throws(
    () => findBrowserExecutable({}, 'linux', () => false),
    (error: unknown) =>
      error instanceof Error && error.message === BROWSER_NOT_FOUND_MESSAGE && /未找到本机 Chrome/.test(error.message),
  );
  assert.throws(
    () => findBrowserExecutable({ PDD_CHROME_PATH: '/missing/chrome' }, 'linux', () => false),
    /PDD_CHROME_PATH \/ CHROME_PATH 指定的浏览器不存在/,
  );
});

test('unsafe payment / order / cart / points buttons are rejected and free claim buttons are allowlisted', () => {
  const unsafeTexts = [
    '立即支付',
    '去付款',
    '立即下单',
    '购买',
    '去结算',
    '月卡开通',
    '续费',
    '充值',
    '积分兑换',
    '兑换',
    '消耗 20 积分',
    '立即抢购',
    '去支付',
    '绑定银行卡',
    '实付 9.9',
    '加入购物车',
  ];
  for (const text of unsafeTexts) {
    assert.equal(isUnsafeClaimButton(text), true, `应拦截：${text}`);
    assert.equal(isSafeFreeClaimButton(text), false, `不应放行：${text}`);
  }

  const safeTexts = [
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
  ];
  for (const text of safeTexts) {
    assert.equal(isUnsafeClaimButton(text), false, `不应拦截：${text}`);
    assert.equal(isSafeFreeClaimButton(text), true, `应放行：${text}`);
  }

  assert.equal(isSafeFreeClaimButton('已领取'), false);
  assert.equal(isSafeFreeClaimButton('去使用'), false);
  assert.equal(isSafeFreeClaimButton('立即领取 支付'), false);
  assert.equal(isSafeFreeClaimButton('立即领取并下单'), false);
  // P0-2：付费会员 / 订阅类入口即使在「领取」语境里也必须拦掉。
  for (const text of [
    '开通省钱月卡',
    '立即开通',
    '免费试用 7 天',
    '领取体验卡',
    '自动扣费 9.9',
    '月卡专享 立即领取',
    '续费享 8 折',
    '会员专享 立即领取',
    '年卡 5 折',
    '季卡开通',
    '连续包月 首月 1 元',
    '免密支付 立减 10 元',
    '先用后付 领取',
  ]) {
    assert.equal(isUnsafeClaimButton(text), true, `订阅类入口应拦截：${text}`);
    assert.equal(isSafeFreeClaimButton(text), false, `订阅类入口不应放行：${text}`);
  }
  assert.equal(isSafeFreeClaimButton('立即领取'), true, '普通免费券不应被订阅规则误伤');
  assert.equal(isSafeFreeClaimButton(''), false);

  // P1：免费互动 / 无门槛入口的文案必须放行，且不包含任何付费入口。
  for (const text of [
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
  ]) {
    assert.equal(isSafeFreeClaimButton(text), true, `免费入口应放行：${text}`);
    assert.equal(isUnsafeClaimButton(text), false, `免费入口不应拦截：${text}`);
  }
});

test('detectVerificationPage recognizes verification URLs and texts', () => {
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/psnl_verification.html', ''), {
    needVerify: true,
    reason: 'risk_control',
  });
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '请完成滑块验证').reason, 'slider');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '请输入验证码').reason, 'captcha');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '请完成验证').reason, 'captcha');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '操作频繁').reason, 'unusual_traffic');
  // P1：系统繁忙 / 操作过于频繁同样是风控信号，必须稳定触发 unusual_traffic 停手。
  for (const text of ['系统繁忙', '操作过于频繁', '访问频繁', '请求过于频繁', '系统繁忙，请稍后再试']) {
    assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/coupon_center.html', text).reason, 'unusual_traffic');
  }
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '风险验证').reason, 'risk_control');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '安全验证').reason, 'risk_control');
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/', '满300减50 立即领取'), {
    needVerify: false,
    reason: null,
  });
  // “验证码登录”与登录页短信按钮（发送/获取/短信验证码）是正常登录入口，不应误判为风控图形验证码。
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/', '验证码登录'), {
    needVerify: false,
    reason: null,
  });
  assert.deepEqual(
    detectVerificationPage(
      'https://mobile.yangkeduo.com/login.html',
      '手机登录\n扫码登录\n发送验证码\n登录\n返回',
    ),
    { needVerify: false, reason: null },
  );
  assert.deepEqual(
    detectVerificationPage('https://mobile.yangkeduo.com/login.html', '获取验证码 / 重新发送验证码 / 短信验证码'),
    { needVerify: false, reason: null },
  );
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/login.html', '请输入图形验证码').reason, 'captcha');
  // P0-3 第一层：覆盖 /verify、/captcha、/risk 三类路由。
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/verify.html', '').needVerify, true);
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/verify.html', '').reason, 'risk_control');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/captcha', '').reason, 'captcha');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/risk/check', '').reason, 'risk_control');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/psnl_verification', '').reason, 'risk_control');
  // 第二 / 三层：子 frame 文本与 DOM 指纹。
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/coupon_center.html', '', ['请拖动滑块完成拼贴']), {
    needVerify: true,
    reason: 'slider',
  });
  assert.equal(
    detectVerificationPage('https://mobile.yangkeduo.com/coupon_center.html', '', ['verification-widget:#nc_1_wrapper']).reason,
    'slider',
  );
  assert.equal(
    detectVerificationPage('https://mobile.yangkeduo.com/coupon_center.html', '', ['verification-widget:[class*="captcha"]'])
      .reason,
    'captcha',
  );
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/coupon_center.html', '暂无优惠券', []), {
    needVerify: false,
    reason: null,
  });
});

test('buildMaskedAccountLabel masks phones and account identifiers', () => {
  assert.equal(buildMaskedAccountLabel('13800138000'), 'pdd***00');
  assert.equal(buildMaskedAccountLabel('user-abcdef'), 'pdd***ef');
  assert.equal(buildMaskedAccountLabel(''), 'pdd***xx');
  assert.equal(buildMaskedAccountLabel('a'), 'pdd***xx');
  assert.equal(buildMaskedAccountLabel('13800138000').includes('13800138000'), false);
});

test('parseCouponCardsFromText parses thresholds, percent discounts, validity and statuses', () => {
  const now = new Date('2026-12-28T00:00:00.000Z');
  const rawItems = [
    '满300减50\n有效期至2026-01-31\n去使用',
    '满200减30 已领取',
    '8.5折 最高减50',
    '无门槛减5',
    '积分兑换 满100减10',
    '付费购买 满100减10',
    '满50减5 13800138000',
  ];
  const items = parseCouponCardsFromText(rawItems, 'brand_subsidy_activity', now);

  assert.equal(items.length, 5);
  for (const item of items) {
    assert.equal(item.type, 'platform_subsidy');
    assert.equal(item.sourceEntry, 'brand_subsidy_activity');
    assert.match(item.id, /^platform_subsidy:brand_subsidy_activity:[0-9a-f]{12}$/);
    assert.equal(item.requiresVerify, false);
  }
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);

  const full = items[0];
  assert.ok(full);
  assert.equal(full.discountKind, 'fixed_amount');
  assert.equal(full.amount, 50);
  assert.equal(full.threshold, 300);
  assert.equal(full.status, 'available');
  assert.equal(full.claimedAt !== null, true);
  assert.equal(full.validTo.startsWith('2026-01-31'), true);

  const claimed = items[1];
  assert.ok(claimed);
  assert.equal(claimed.amount, 30);
  assert.equal(claimed.threshold, 200);
  assert.equal(claimed.status, 'available');

  const percent = items[2];
  assert.ok(percent);
  assert.equal(percent.discountKind, 'percent');
  assert.equal(percent.percent, 15);
  assert.equal(percent.maxDiscount, 50);
  assert.equal(percent.amount, null);
  assert.equal(percent.threshold, 0);
  assert.equal(percent.status, 'pending_claim');

  const noThreshold = items[3];
  assert.ok(noThreshold);
  assert.equal(noThreshold.discountKind, 'fixed_amount');
  assert.equal(noThreshold.amount, 5);
  assert.equal(noThreshold.threshold, 0);

  const masked = items[4];
  assert.ok(masked);
  assert.equal(masked.title.includes('13800138000'), false);
  assert.equal(masked.title.includes('pdd***xx'), true);

  for (const item of items) {
    assert.equal(/积分兑换|付费购买/.test(item.title), false);
  }

  const again = parseCouponCardsFromText(rawItems, 'brand_subsidy_activity', now);
  assert.deepEqual(
    again.map((item) => item.id),
    items.map((item) => item.id),
  );

  const statuses = parseCouponCardsFromText(
    ['满100减10 已使用', '满200减20 已过期', '满300减30 未领取'],
    'coupon_center',
    now,
  );
  assert.deepEqual(
    statuses.map((item) => item.status),
    ['used', 'expired', 'pending_claim'],
  );

  // P1-4：同面额同标题但券种（scope）不同的券，id 必须区分，不能互相覆盖。
  const scoped = parseCouponCardsFromText(
    ['满100减20\n店铺券', '满100减20\n平台券'],
    'coupon_center',
    now,
  );
  assert.equal(scoped[0]?.scope, 'shop');
  assert.equal(scoped[1]?.scope, 'all');
  assert.notEqual(scoped[0]?.id, scoped[1]?.id);

  // P1-4：同面额同标题但有效期不同的券，id 也必须区分。
  const dated = parseCouponCardsFromText(
    ['满100减20\n有效期至2026-01-31', '满100减20\n有效期至2026-02-28'],
    'coupon_center',
    now,
  );
  assert.equal(dated[0]?.validTo.startsWith('2026-01-31'), true);
  assert.equal(dated[1]?.validTo.startsWith('2026-02-28'), true);
  assert.notEqual(dated[0]?.id, dated[1]?.id);
});

test('parseCouponCardsFromText 支持拼多多现网券面写法：满300-50 / ¥50 满300可用 / 85折封顶 / 立减红包', () => {
  const now = new Date('2026-12-28T00:00:00.000Z');
  const byTitle = (rawItems: string[]) =>
    new Map(parseCouponCardsFromText(rawItems, 'coupon_center', now).map((item) => [item.title, item]));

  // 1) 门槛在前，短横线 / 带「元」写法。
  const dashed = byTitle(['满300-50 立即领取', '满300元-50元 可用']);
  for (const [title, item] of dashed) {
    assert.equal(item.discountKind, 'fixed_amount', title);
    assert.equal(item.amount, 50, title);
    assert.equal(item.threshold, 300, title);
  }
  assert.equal(dashed.size, 2);

  // 2) 金额在前、门槛在后。
  const amountFirst = byTitle(['¥50 满300可用', '50元 满300元使用', '减50 满300可用']);
  assert.equal(amountFirst.size, 3);
  for (const [title, item] of amountFirst) {
    assert.equal(item.discountKind, 'fixed_amount', title);
    assert.equal(item.amount, 50, title);
    assert.equal(item.threshold, 300, title);
  }

  // 3) 两位整数折扣 + 封顶 / 最高减。
  const circled = byTitle(['85折 封顶50元', '95折', '8.5折 最高减50']);
  assert.equal(circled.get('85折 封顶50元')?.discountKind, 'percent');
  assert.equal(circled.get('85折 封顶50元')?.percent, 15);
  assert.equal(circled.get('85折 封顶50元')?.maxDiscount, 50);
  assert.equal(circled.get('85折 封顶50元')?.threshold, 0);
  assert.equal(circled.get('95折')?.percent, 5);
  assert.equal(circled.get('95折')?.maxDiscount, null);
  assert.equal(circled.get('8.5折 最高减50')?.percent, 15);
  assert.equal(circled.get('8.5折 最高减50')?.maxDiscount, 50);

  // 4) 无门槛立减 / 红包。
  const instant = byTitle(['立减10元', '红包5元']);
  assert.equal(instant.get('立减10元')?.discountKind, 'fixed_amount');
  assert.equal(instant.get('立减10元')?.amount, 10);
  assert.equal(instant.get('立减10元')?.threshold, 0);
  assert.equal(instant.get('红包5元')?.amount, 5);
  assert.equal(instant.get('红包5元')?.threshold, 0);

  // 5) 新写法与付费入口同时出现时，付费文案仍被整条丢弃。
  const mixed = parseCouponCardsFromText(
    ['开通会员 满300-50', '省钱月卡 ¥50 满300可用', '满300-50 立即领取'],
    'coupon_center',
    now,
  );
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0]?.amount, 50);
});

// ---------------------------------------------------------------------------
// 适配器：完整离线闭环
// ---------------------------------------------------------------------------

test('desktop adapter completes offline login, wallet sync, safe claim, verification stop, logout and lock release', async () => {
  const profileDir = tmpProfileDir();
  const favoritesFile = path.join(profileDir, 'favorites.json');
  fs.writeFileSync(favoritesFile, JSON.stringify({ items: ['wish-1'] }), 'utf8');
  const fake = createFakeLauncher();
  const notifications: LocalNotification[] = [];
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
    lockHeartbeatMs: 1_000,
    onNotify: (notification) => notifications.push(notification),
  });

  try {
    // 1. 扫码登录：无头启动、二维码截图、进入 QR_READY
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error('startQrLogin 应成功');
    assert.equal(started.value.state, 'QR_READY');
    assert.match(started.value.qrImage, /^data:image\/png;base64,/);
    assert.equal(fake.launches.length, 1);
    assert.equal(fake.launches[0]?.headless, true);
    assert.equal(fake.launches[0]?.profileDir, profileDir);
    assert.equal(fake.launches[0]?.executablePath, 'injected-browser');
    assert.equal(fs.existsSync(path.join(profileDir, 'profile.lock')), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(profileDir).mode & 0o777, 0o700);
    }

    const browser = fake.getBrowser();
    const page = browser.page;

    // 2. 轮询：扫码 → 已扫码，等待手机确认
    page.bodyText = '已扫码，请在手机上确认';
    const scanned = await adapter.pollQrLogin(started.value.sessionId);
    assert.equal(scanned.ok, true);
    if (!scanned.ok) throw new Error('pollQrLogin 应成功');
    assert.equal(scanned.value.state, 'SCANNING');

    // 3. 轮询：出现登录 Cookie + 离开登录页 → LOGGED_IN（返回值不得泄露 Cookie / 手机号）
    page.bodyText = '';
    page.urlValue = 'https://mobile.yangkeduo.com/';
    browser.cookieJar.push({
      name: 'PDDAccessToken',
      value: 'secret-token-123456',
      domain: '.yangkeduo.com',
      path: '/',
    });
    browser.cookieJar.push({
      name: 'pdd_user_id',
      value: '13800138000',
      domain: '.yangkeduo.com',
      path: '/',
    });
    const loggedIn = await adapter.pollQrLogin(started.value.sessionId);
    assert.equal(loggedIn.ok, true);
    if (!loggedIn.ok) throw new Error('登录应成功');
    assert.equal(loggedIn.value.state, 'LOGGED_IN');
    assert.match(loggedIn.value.accountLabel ?? '', /^pdd\*\*\*/);
    const loginJson = JSON.stringify(loggedIn.value);
    assert.equal(loginJson.includes('secret-token-123456'), false);
    assert.equal(loginJson.includes('13800138000'), false);

    // 4. 读取领券入口：过滤积分兑换 / 付费购买，保留免费券
    page.couponCards = ['满300减50 立即领取', '积分兑换 满100减10', '付费购买 满200减30'];
    page.bodyText = '优惠券';
    const entryResult = await adapter.readCouponEntry('brand_subsidy_activity');
    assert.equal(entryResult.ok, true);
    if (!entryResult.ok) throw new Error('readCouponEntry 应成功');
    assert.equal(entryResult.value.length, 1);
    const coupon = entryResult.value[0];
    assert.ok(coupon);
    assert.equal(coupon.amount, 50);
    assert.equal(coupon.threshold, 300);
    assert.equal(coupon.status, 'pending_claim');
    assert.equal(coupon.sourceEntry, 'brand_subsidy_activity');

    // 5. 安全领取免费券：只点击通过白名单且不在禁区内的按钮
    page.couponCards = [];
    page.candidates = [
      {
        text: '立即领取',
        cardText: '满300减50 立即领取',
        selector: 'button.claim-safe',
        cardSelector: '[data-cardradar-card-0="1"]',
      },
    ];
    page.bodyText = '优惠券';
    page.elementTexts['button.claim-safe'] = '立即领取';
    page.elementTexts['[data-cardradar-card-0="1"]'] = '满300减50 立即领取';
    page.clickEffects['button.claim-safe'] = {
      buttonText: '已领取',
      cardSelector: '[data-cardradar-card-0="1"]',
      cardText: '满300减50 去使用',
    };
    const claimResult = await adapter.claimCoupon('brand_subsidy_activity', coupon.id);
    assert.equal(claimResult.ok, true);
    if (!claimResult.ok) throw new Error('claimCoupon 应成功');
    assert.equal(claimResult.value.status, 'claimed');
    assert.equal(claimResult.value.coupon?.amount, 50);
    assert.equal(claimResult.value.coupon?.status, 'available');
    assert.deepEqual(page.clicks, ['button.claim-safe']);

    // 6. 支付 / 积分兑换按钮绝不点击
    page.candidates = [
      { text: '立即领取 支付', cardText: '满300减50 立即领取', selector: 'button.unsafe' },
    ];
    const unsafeClaim = await adapter.claimCoupon('brand_subsidy_activity', coupon.id);
    assert.equal(unsafeClaim.ok, false);
    if (!unsafeClaim.ok) {
      assert.equal(unsafeClaim.error.code, 'INTERNAL');
      assert.match(unsafeClaim.error.message, /安全校验/);
    }
    assert.deepEqual(page.clicks, ['button.claim-safe']);

    // 7. 同步券包：只保留可用券，账号脱敏，不含 Cookie / 手机号
    page.couponCards = ['满300减50 去使用', '满200减30 已过期', '积分兑换 满100减10'];
    page.bodyText = '优惠券';
    const wallet = await adapter.readCouponWallet();
    assert.equal(wallet.ok, true);
    if (!wallet.ok) throw new Error('readCouponWallet 应成功');
    assert.equal(wallet.value.items.length, 1);
    assert.equal(wallet.value.items[0]?.amount, 50);
    assert.equal(wallet.value.items[0]?.status, 'available');
    assert.equal(wallet.value.countsByType.promo_general, 1);
    assert.equal(wallet.value.countsByType.platform_subsidy, 0);
    assert.match(wallet.value.accountLabel, /^pdd\*\*\*/);
    const walletJson = JSON.stringify(wallet.value);
    assert.equal(walletJson.includes('secret-token-123456'), false);
    assert.equal(walletJson.includes('13800138000'), false);

    // 8. 读取公开价格
    page.price = { listPrice: 299, subsidyPrice: 249, variantKey: null };
    page.bodyText = '百亿补贴';
    const price = await adapter.readActivityPrice('123456');
    assert.equal(price.ok, true);
    if (!price.ok) throw new Error('readActivityPrice 应成功');
    assert.equal(price.value.listPrice, 299);
    assert.equal(price.value.subsidyPrice, 249);
    assert.equal(price.value.source, 'pdd_goods_detail');

    // 9. 遇到安全验证立即停手：会话进入 NEED_VERIFY，返回 NEED_VERIFY，不再点击
    page.bodyText = '请完成滑块验证';
    page.candidates = [
      { text: '立即领取', cardText: '满300减50 立即领取', selector: 'button.after-verify' },
    ];
    const verifyEntry = await adapter.readCouponEntry('brand_subsidy_activity');
    assert.equal(verifyEntry.ok, false);
    if (!verifyEntry.ok) {
      assert.equal(verifyEntry.error.code, 'NEED_VERIFY');
      assert.equal(verifyEntry.error.retryable, false);
    }
    const verifySnapshot = await adapter.getSessionSnapshot();
    assert.equal(verifySnapshot.ok, true);
    if (verifySnapshot.ok) {
      assert.equal(verifySnapshot.value.state, 'NEED_VERIFY');
      assert.equal(verifySnapshot.value.verifyReason, 'slider');
    }
    const verifyClaim = await adapter.claimCoupon('brand_subsidy_activity', coupon.id);
    assert.equal(verifyClaim.ok, false);
    if (!verifyClaim.ok) {
      assert.equal(verifyClaim.error.code, 'NEED_VERIFY');
      assert.equal(verifyClaim.error.retryable, false);
    }
    assert.deepEqual(page.clicks, ['button.claim-safe']);
    assert.equal(
      notifications.some((notification) => notification.title.includes('验证')),
      true,
    );

    // 10. 登出：清理 Cookie、重置状态机，但绝不删除本机收藏 / 心愿单
    const logout = await adapter.logout();
    assert.equal(logout.ok, true);
    assert.equal(browser.deletedCookieNames.includes('PDDAccessToken'), true);
    assert.equal(browser.cookieJar.length, 0);
    // P1：登出必须关掉无头浏览器并释放 ProfileLock，避免残留进程占着 Profile。
    assert.equal(browser.closed, true);
    assert.equal(fs.existsSync(path.join(profileDir, 'profile.lock')), false);
    const afterLogout = await adapter.getSessionSnapshot();
    assert.equal(afterLogout.ok, true);
    if (afterLogout.ok) assert.equal(afterLogout.value.state, 'IDLE');
    assert.equal(fs.existsSync(favoritesFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(favoritesFile, 'utf8')), { items: ['wish-1'] });

    // 11. dispose：关闭浏览器并释放 ProfileLock
    await adapter.dispose();
    assert.equal(browser.closed, true);
    assert.equal(fs.existsSync(path.join(profileDir, 'profile.lock')), false);
    assert.equal(fs.existsSync(profileDir), true);
    assert.equal(fs.existsSync(favoritesFile), true);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('pollQrLogin switches to NEED_VERIFY and never clicks when verification appears', async () => {
  const profileDir = tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error('startQrLogin 应成功');

    const browser = fake.getBrowser();
    browser.page.bodyText = '安全验证：请拖动滑块';
    const polled = await adapter.pollQrLogin(started.value.sessionId);
    assert.equal(polled.ok, false);
    if (!polled.ok) {
      assert.equal(polled.error.code, 'NEED_VERIFY');
      assert.equal(polled.error.retryable, false);
    }
    const snapshot = await adapter.getSessionSnapshot();
    assert.equal(snapshot.ok, true);
    if (snapshot.ok) {
      assert.equal(snapshot.value.state, 'NEED_VERIFY');
      assert.equal(snapshot.value.verifyReason, 'slider');
    }
    assert.deepEqual(browser.page.clicks, []);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('pollQrLogin marks the session EXPIRED when the QR code expires', async () => {
  const profileDir = tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error('startQrLogin 应成功');
    fake.getBrowser().page.bodyText = '二维码已过期，请点击刷新';
    const polled = await adapter.pollQrLogin(started.value.sessionId);
    assert.equal(polled.ok, true);
    if (!polled.ok) throw new Error('pollQrLogin 应成功返回过期快照');
    assert.equal(polled.value.state, 'EXPIRED');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-1 pollQrLogin never treats chrome-error / about:blank as LOGGED_IN without a login cookie', async () => {
  const profileDir = tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error('startQrLogin 应成功');
    const page = fake.getBrowser().page;
    page.bodyText = '';
    for (const nonLoginUrl of ['chrome-error://chromewebdata/', 'about:blank']) {
      page.urlValue = nonLoginUrl;
      const polled = await adapter.pollQrLogin(started.value.sessionId);
      assert.equal(polled.ok, true, `${nonLoginUrl} 轮询本身应成功返回快照`);
      if (!polled.ok) throw new Error('pollQrLogin 应成功');
      assert.notEqual(polled.value.state, 'LOGGED_IN', `${nonLoginUrl} 无登录 Cookie 绝不能判为已登录`);
      assert.equal(polled.value.state, 'QR_READY');
    }
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('startQrLogin enters LOGGED_IN directly when a login cookie already exists', async () => {
  const profileDir = tmpProfileDir();
  const browser = new FakeBrowser();
  browser.cookieJar.push({
    name: 'PDDAccessToken',
    value: 'already-logged-in-token',
    domain: '.yangkeduo.com',
    path: '/',
  });
  const launches: DesktopBrowserLaunchOptions[] = [];
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: async (options) => {
      launches.push(options);
      return browser;
    },
    env: {},
  });
  try {
    const result = await adapter.startQrLogin();
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('startQrLogin 应成功');
    assert.equal(result.value.state, 'LOGGED_IN');
    assert.match(result.value.accountLabel ?? '', /^pdd\*\*\*/);
    assert.equal(JSON.stringify(result.value).includes('already-logged-in-token'), false);
    assert.equal(launches.length, 1);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('adapter reports PROFILE_LOCKED when another adapter holds the profile lock', async () => {
  const profileDir = tmpProfileDir();
  const first = createFakeLauncher();
  const second = createFakeLauncher();
  const adapterA = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: first.launcher,
    env: {},
  });
  const adapterB = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: second.launcher,
    env: {},
  });
  try {
    const started = await adapterA.startQrLogin();
    assert.equal(started.ok, true);
    const blocked = await adapterB.startQrLogin();
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.error.code, 'PROFILE_LOCKED');
      assert.equal(blocked.error.retryable, true);
    }
    assert.equal(second.launches.length, 0);
  } finally {
    await adapterA.dispose();
    await adapterB.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

/**
 * 建一个已登录（含登录 Cookie）的离线适配器，供 P0-1 / P0-2 / P0-3 / P0-6 测试复用。
 */
async function createLoggedInHarness(
  options: {
    profileDir?: string;
    lockHeartbeatMs?: number;
    claimOutcomePollIntervalMs?: number;
    claimOutcomeMaxPolls?: number;
  } = {},
) {
  const profileDir = options.profileDir ?? tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
    ...(options.lockHeartbeatMs !== undefined ? { lockHeartbeatMs: options.lockHeartbeatMs } : {}),
    // 离线单测默认零延迟；专属异步轮询用例显式注入短间隔。
    claimOutcomePollIntervalMs: options.claimOutcomePollIntervalMs ?? 0,
    claimOutcomeMaxPolls: options.claimOutcomeMaxPolls ?? 4,
  });
  const started = await adapter.startQrLogin();
  if (!started.ok) throw new Error('startQrLogin 应成功');
  const browser = fake.getBrowser();
  browser.cookieJar.push({ name: 'PDDAccessToken', value: 'harness-token', domain: '.yangkeduo.com', path: '/' });
  browser.page.bodyText = '优惠券';
  return { adapter, fake, browser, page: browser.page, profileDir, sessionId: started.value.sessionId };
}

function claimCandidate(text: string, cardText: string, selector: string, cardSelector: string) {
  return { text, cardText, selector, cardSelector };
}

test('P0-1 concurrent browser operations never drive the same page in parallel', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    page.gotoDelayMs = 15;
    page.couponCards = ['满300减50 立即领取'];
    const [first, second] = await Promise.all([
      adapter.readCouponEntry('coupon_center'),
      adapter.readCouponWallet(),
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(page.maxConcurrentGotos, 1, '同一时刻只允许一个操作驱动 page');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-2 refuses to click when the live button text changed or turned into a paid entry', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const couponId =
      parseCouponCardsFromText(
        ['满300减50 立即领取'],
        'coupon_center',
        new Date('2026-12-28T00:00:00.000Z'),
      )[0]?.id ?? '';
    assert.ok(couponId);
    page.candidates = [
      claimCandidate('立即领取', '满300减50 立即领取', 'button.reused', '[data-cardradar-card-0="1"]'),
    ];
    page.elementTexts['button.reused'] = '开通省钱月卡';
    const unsafeLive = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(unsafeLive.ok, false);
    if (!unsafeLive.ok) {
      assert.equal(unsafeLive.error.code, 'PAGE_SHAPE_CHANGED');
      assert.match(unsafeLive.error.message, /点击前/);
    }
    assert.deepEqual(page.clicks, [], '实时文案命中付费入口时绝不点击');

    // 已领取 / DOM 被复用成别的状态同样拒绝点击。
    page.elementTexts['button.reused'] = '已领取';
    const reusedLive = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(reusedLive.ok, false);
    if (!reusedLive.ok) assert.equal(reusedLive.error.code, 'PAGE_SHAPE_CHANGED');

    // 元素直接消失（列表重建）也拒绝点击。
    delete page.elementTexts['button.reused'];
    const missingLive = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(missingLive.ok, false);
    if (!missingLive.ok) assert.equal(missingLive.error.code, 'PAGE_SHAPE_CHANGED');
    assert.deepEqual(page.clicks, []);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-6 post-click recheck returns failed (never claimed) on failure toast or missing success signal', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const couponId =
      parseCouponCardsFromText(
        ['满100减20 立即领取'],
        'coupon_center',
        new Date('2026-12-28T00:00:00.000Z'),
      )[0]?.id ?? '';
    const selector = 'button.post-click';
    const cardSelector = '[data-cardradar-card-0="1"]';
    page.candidates = [claimCandidate('立即领取', '满100减20 立即领取', selector, cardSelector)];
    page.elementTexts[selector] = '立即领取';
    page.elementTexts[cardSelector] = '满100减20 立即领取';

    // 失败 toast：即使点击成功执行，也必须判定 failed 且不返回券。
    page.clickEffects[selector] = { bodyText: '优惠券 活动太火爆，请稍后再试' };
    const failedByToast = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(failedByToast.ok, true);
    if (!failedByToast.ok) throw new Error('claimCoupon 应返回结果对象');
    assert.equal(failedByToast.value.status, 'failed');
    assert.equal(failedByToast.value.coupon, null);
    assert.match(failedByToast.value.message, /活动太火爆/);
    assert.deepEqual(page.clicks, [selector]);

    // 没有成功信号（按钮文案原样不动）：同样按失败处理。
    page.clickEffects[selector] = { bodyText: '优惠券' };
    const noSignal = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(noSignal.ok, true);
    if (!noSignal.ok) throw new Error('claimCoupon 应返回结果对象');
    assert.equal(noSignal.value.status, 'failed');
    assert.equal(noSignal.value.coupon, null);

    // 出现「已领取 / 去使用」成功信号才允许 claimed。
    page.clickEffects[selector] = {
      buttonText: '已领取',
      cardSelector,
      cardText: '满100减20 去使用',
      bodyText: '优惠券 领取成功',
    };
    const confirmed = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(confirmed.ok, true);
    if (!confirmed.ok) throw new Error('claimCoupon 应返回结果对象');
    assert.equal(confirmed.value.status, 'claimed');
    assert.equal(confirmed.value.coupon?.status, 'available');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-2 claimCoupon polls briefly for delayed XHR success/failure signals', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness({
    claimOutcomePollIntervalMs: 5,
    claimOutcomeMaxPolls: 6,
  });
  try {
    const couponId =
      parseCouponCardsFromText(
        ['满100减20 立即领取'],
        'coupon_center',
        new Date('2026-12-28T00:00:00.000Z'),
      )[0]?.id ?? '';
    const selector = 'button.delayed';
    const cardSelector = '[data-cardradar-card-0="1"]';
    page.candidates = [claimCandidate('立即领取', '满100减20 立即领取', selector, cardSelector)];
    page.elementTexts[selector] = '立即领取';
    page.elementTexts[cardSelector] = '满100减20 立即领取';

    // 成功信号延迟出现：短轮询窗口内捕获，不能误判 failed。
    page.clickEffects[selector] = {
      buttonText: '已领取',
      cardSelector,
      cardText: '满100减20 去使用',
      bodyText: '优惠券 领取成功',
      delayMs: 12,
    };
    const delayedSuccess = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(delayedSuccess.ok, true);
    if (!delayedSuccess.ok) throw new Error('claimCoupon 应返回结果对象');
    assert.equal(delayedSuccess.value.status, 'claimed');
    assert.equal(delayedSuccess.value.coupon?.status, 'available');
    assert.deepEqual(page.clicks, [selector]);

    // 明确失败提示延迟出现：轮询捕获后按失败返回。
    page.clickEffects[selector] = {
      bodyText: '优惠券 已抢光，请稍后再试',
      delayMs: 12,
    };
    page.bodyText = '优惠券';
    page.elementTexts[selector] = '立即领取';
    page.elementTexts[cardSelector] = '满100减20 立即领取';
    const delayedFailure = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(delayedFailure.ok, true);
    if (!delayedFailure.ok) throw new Error('claimCoupon 应返回结果对象');
    assert.equal(delayedFailure.value.status, 'failed');
    assert.match(delayedFailure.value.message, /已抢光/);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-3 sub-frame / captcha widget fingerprints trigger NEED_VERIFY without clicking', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const couponId =
      parseCouponCardsFromText(
        ['满300减50 立即领取'],
        'coupon_center',
        new Date('2026-12-28T00:00:00.000Z'),
      )[0]?.id ?? '';
    page.candidates = [claimCandidate('立即领取', '满300减50 立即领取', 'button.verify', '[data-cardradar-card-0="1"]')];
    page.elementTexts['button.verify'] = '立即领取';
    page.framesList = [new FakeFrame('请拖动滑块完成验证')];
    const framed = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(framed.ok, false);
    if (!framed.ok) assert.equal(framed.error.code, 'NEED_VERIFY');
    assert.deepEqual(page.clicks, []);

    const snapshot = await adapter.getSessionSnapshot();
    if (snapshot.ok) {
      assert.equal(snapshot.value.state, 'NEED_VERIFY');
      assert.equal(snapshot.value.verifyReason, 'slider');
    }

    page.framesList = [];
    page.bodyText = '优惠券';
    page.verificationWidgets = ['#nc_1_wrapper'];
    const widget = await adapter.readCouponEntry('coupon_center');
    assert.equal(widget.ok, false);
    if (!widget.ok) assert.equal(widget.error.code, 'NEED_VERIFY');
    assert.deepEqual(page.clicks, []);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-3 cookie read failures are retryable and never misreported as NOT_LOGGED_IN', async () => {
  const { adapter, browser, profileDir, sessionId } = await createLoggedInHarness();
  try {
    browser.failCookies = true;
    const polled = await adapter.pollQrLogin(sessionId);
    assert.equal(polled.ok, false);
    if (!polled.ok) {
      assert.equal(polled.error.code, 'NETWORK');
      assert.equal(polled.error.retryable, true);
      assert.match(polled.error.message, /Cookie/);
    }
    const wallet = await adapter.readCouponWallet();
    assert.equal(wallet.ok, false);
    if (!wallet.ok) {
      assert.equal(wallet.error.code, 'NETWORK');
      assert.notEqual(wallet.error.code, 'NOT_LOGGED_IN');
    }
    browser.failCookies = false;
    const recovered = await adapter.pollQrLogin(sessionId);
    assert.equal(recovered.ok, true);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P0-4 heartbeat lock loss closes the browser and blocks every later operation', async () => {
  const profileDir = tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    lockHeartbeatMs: 20,
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    const browser = fake.getBrowser();
    browser.cookieJar.push({ name: 'PDDAccessToken', value: 'lost-lock-token', domain: '.yangkeduo.com', path: '/' });

    // 模拟锁被其它进程抢走：改写锁文件的 token，心跳续租必然失败。
    const lockPath = path.join(profileDir, 'profile.lock');
    const lockInfo = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token: string };
    lockInfo.token = 'another-process-token';
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo), 'utf8');

    for (let attempt = 0; attempt < 100 && !browser.closed; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(browser.closed, true, '失锁后必须立刻关闭浏览器释放资源');

    const wallet = await adapter.readCouponWallet();
    assert.equal(wallet.ok, false);
    if (!wallet.ok) {
      assert.equal(wallet.error.code, 'PROFILE_LOCKED');
      assert.equal(wallet.error.retryable, true);
    }
    const entry = await adapter.readCouponEntry('coupon_center');
    assert.equal(entry.ok, false);
    if (!entry.ok) assert.equal(entry.error.code, 'PROFILE_LOCKED');
    assert.equal(fake.launches.length, 1, '失锁后绝不允许重新拉起 Chromium');
    assert.deepEqual(browser.page.clicks, []);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1-5 failed browser.close keeps the process handle for forceKillDesktopBrowsers', async () => {
  const profileDir = tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true);
    const browser = fake.getBrowser();
    const signals: string[] = [];
    browser.processChild = {
      pid: 424242,
      kill: (signal?: NodeJS.Signals | string) => {
        signals.push(String(signal ?? ''));
        return true;
      },
    };
    browser.closeFails = true;
    await adapter.dispose();
    assert.deepEqual(signals, [], 'close 失败前绝不应误判已关闭 / 提前丢弃句柄');
    const killed = forceKillDesktopBrowsers();
    assert.ok(killed >= 1);
    assert.deepEqual(signals, ['SIGKILL']);
  } finally {
    forceKillDesktopBrowsers();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('logout closes the headless browser and releases the profile lock', async () => {
  const { adapter, browser, profileDir } = await createLoggedInHarness();
  try {
    assert.equal(fs.existsSync(path.join(profileDir, 'profile.lock')), true);
    const logout = await adapter.logout();
    assert.equal(logout.ok, true);
    assert.equal(browser.closed, true);
    assert.equal(browser.cookieJar.length, 0);
    assert.equal(fs.existsSync(path.join(profileDir, 'profile.lock')), false);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('登录页默认停在「手机登录」：点击「扫码登录」页签后抓到 img.qr-code-box 二维码', async () => {
  const profileDir = tmpProfileDir();
  let browser: FakeBrowser | null = null;
  const launcher: BrowserLauncher = async () => {
    const created = new FakeBrowser();
    // 实机结构：默认手机登录页签下 imgs: []、canvases: 0，二维码要切页签后才出现。
    created.page.qrVisible = false;
    created.page.qrTabLabel = '扫码登录';
    created.page.qrImageSrc = null;
    browser = created;
    return created;
  };
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: launcher,
    env: {},
    pageTimeoutMs: 1_200,
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true, started.ok ? '' : started.error.message);
    if (!started.ok) throw new Error('startQrLogin 应成功');
    assert.equal(started.value.state, 'QR_READY');
    assert.match(started.value.qrImage, /^data:image\/png;base64,/);

    const page = (browser as FakeBrowser | null)?.page;
    assert.ok(page, '浏览器必须已启动');
    assert.equal(page.qrTabClicks, 1, '默认手机登录页签下必须点一次「扫码登录」');
    // 移动端视口：避免默认 800×600 把页签与二维码裁到首屏外。
    assert.deepEqual(page.viewportCalls[0], { width: 430, height: 860, deviceScaleFactor: 2 });
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('screenshot 不可用时从二维码 img 的 data:image/png;base64 src 兜底提取', async () => {
  const profileDir = tmpProfileDir();
  const fallbackDataUrl = 'data:image/png;base64,ZmFsbGJhY2stcXItcG5n';
  let browser: FakeBrowser | null = null;
  const launcher: BrowserLauncher = async () => {
    const created = new FakeBrowser();
    // 页面本身就有二维码（默认页签），但截图拿不到：必须走 <img src> 的 data URL 兜底。
    created.page.screenshotFails = true;
    created.page.qrImageSrc = fallbackDataUrl;
    browser = created;
    return created;
  };
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: launcher,
    env: {},
    pageTimeoutMs: 1_200,
  });
  try {
    const started = await adapter.startQrLogin();
    assert.equal(started.ok, true, started.ok ? '' : started.error.message);
    if (!started.ok) throw new Error('startQrLogin 应成功');
    assert.equal(started.value.qrImage, fallbackDataUrl);
    const page = (browser as FakeBrowser | null)?.page;
    assert.ok(page, '浏览器必须已启动');
    assert.equal(page.qrTabClicks, 0, '页面已有二维码时不应多切一次页签');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 真实 Puppeteer 序列化隔离回归
//
// 真实环境里 `page.evaluate(fn, ...args)` 只把 `fn.toString()` 送进浏览器隔离上下文，
// Node 模块作用域里的辅助函数 / 常量全部不存在。这里用 `new Function` 复刻该语义：
// 任何回调只要偷偷引用了外层闭包，就会在调用时抛 ReferenceError。
// ---------------------------------------------------------------------------

interface MockDomNodeLike {
  tagName: string;
  innerText: string;
  textContent: string;
  children: MockDomNodeLike[];
  selectors: string[];
  naturalWidth?: number;
  naturalHeight?: number;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
  click?(): void;
  closest?(): MockDomNodeLike | null;
  parentElement?: MockDomNodeLike | null;
}

interface MockDomOptions {
  innerText?: string;
  selectors?: string[];
  children?: MockDomNodeLike[];
  attrs?: Record<string, string>;
  box?: { width: number; height: number };
  card?: MockDomNodeLike;
  parentElement?: MockDomNodeLike;
  naturalWidth?: number;
  naturalHeight?: number;
  onClick?: () => void;
}

function makeMockDomNode(tagName: string, options: MockDomOptions = {}): MockDomNodeLike {
  const attrs: Record<string, string> = { ...(options.attrs ?? {}) };
  const node: MockDomNodeLike = {
    tagName,
    innerText: options.innerText ?? '',
    textContent: options.innerText ?? '',
    children: options.children ?? [],
    selectors: options.selectors ?? [],
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? (attrs[name] ?? null) : null;
    },
    getBoundingClientRect() {
      return options.box ?? { width: 0, height: 0 };
    },
  };
  if (options.naturalWidth !== undefined) node.naturalWidth = options.naturalWidth;
  if (options.naturalHeight !== undefined) node.naturalHeight = options.naturalHeight;
  if (options.onClick) node.click = options.onClick;
  if (options.card) node.closest = () => options.card ?? null;
  if (options.parentElement) {
    node.parentElement = options.parentElement;
  }
  return node;
}

/** 极简假 document：按选择器字符串 / data-* 属性精确匹配节点。 */
function makeMockDocument(bodyText: string, nodes: MockDomNodeLike[]) {
  const attributePattern = /^\[([A-Za-z0-9_-]+)="([^"]*)"\]$/;
  const findByAttribute = (selector: string): MockDomNodeLike | null => {
    const match = attributePattern.exec(selector);
    if (!match) return null;
    const name = match[1] ?? '';
    const value = match[2] ?? '';
    return nodes.find((node) => node.getAttribute(name) === value) ?? null;
  };
  return {
    body: { innerText: bodyText, textContent: bodyText },
    querySelectorAll(selector: string): MockDomNodeLike[] {
      const attributeHit = findByAttribute(selector);
      if (attributeHit) return [attributeHit];
      return nodes.filter((node) => node.selectors.includes(selector));
    },
    querySelector(selector: string): MockDomNodeLike | null {
      return findByAttribute(selector) ?? nodes.find((node) => node.selectors.includes(selector)) ?? null;
    },
  };
}

class IsolatedPage extends FakePage {
  domNodes: MockDomNodeLike[] = [];
  clickHook: ((selector: string) => void) | null = null;

  /** 复刻真实 Puppeteer：回调序列化后在隔离上下文执行，模块闭包一律不可见。 */
  override async evaluate<T>(fn: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> {
    // tsx/esbuild 的 keepNames 会在函数体内注入 `__name(...)`，那只是测试运行时的转译产物
    // （生产构建 `tsc` 不注入）。这里只把 `__name` 作为隔离作用域的唯一注入口，
    // 其余自由变量仍然必须由回调自己解决——闭包泄露依旧会抛 ReferenceError。
    const detached = new Function('__name', `return (${fn.toString()});`)((target: unknown) => target) as (
      ...rest: any[]
    ) => T;
    const holder = globalThis as unknown as { document?: unknown };
    const previous = holder.document;
    holder.document = makeMockDocument(this.bodyText, this.domNodes);
    try {
      return await detached(...args);
    } finally {
      holder.document = previous;
    }
  }

  override async click(selector: string): Promise<void> {
    this.clicks.push(selector);
    this.clickHook?.(selector);
  }
}

function createIsolatedRuntime(setup: (page: IsolatedPage, cookies: DesktopBrowserCookie[]) => void): {
  launcher: BrowserLauncher;
  page: IsolatedPage;
  cookies: DesktopBrowserCookie[];
} {
  const page = new IsolatedPage();
  const cookies: DesktopBrowserCookie[] = [];
  setup(page, cookies);
  const launcher: BrowserLauncher = async () =>
    ({
      newPage: async () => page,
      cookies: async () => [...cookies],
      deleteCookie: async (...targets: DesktopBrowserCookie[]) => {
        for (const target of targets) {
          const index = cookies.findIndex(
            (cookie) => cookie.name === target.name && cookie.value === target.value,
          );
          if (index >= 0) cookies.splice(index, 1);
        }
      },
      close: async () => undefined,
    }) as DesktopBrowser;
  return { launcher, page, cookies };
}

async function withIsolatedAdapter(
  setup: (page: IsolatedPage, cookies: DesktopBrowserCookie[]) => void,
  run: (
    adapter: DesktopChromiumAdapter,
    page: IsolatedPage,
    cookies: DesktopBrowserCookie[],
  ) => Promise<void>,
): Promise<void> {
  const profileDir = tmpProfileDir();
  const runtime = createIsolatedRuntime(setup);
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: runtime.launcher,
    env: {},
    pageTimeoutMs: 1_200,
  });
  try {
    await run(adapter, runtime.page, runtime.cookies);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

test('全部 page.evaluate 回调在真实序列化隔离作用域内可独立运行（防闭包泄露回归）', async () => {
  const qrDataUrl = 'data:image/png;base64,UkVBTC1RUi1QTkc=';
  let spanClicks = 0;
  let outerClicks = 0;

  // A. 登录页默认「手机登录」：父 div 包着 span 页签，只点子元素；点完出现 img.qr-code-box。
  await withIsolatedAdapter(
    (page) => {
      page.qrBase64 = null; // 没有 screenshot handle，只能走 <img src> 兜底
      page.bodyText = '';
      const qrImage = makeMockDomNode('IMG', {
        selectors: ['img.qr-code-box'],
        attrs: { src: qrDataUrl },
        naturalWidth: 196,
        naturalHeight: 196,
      });
      const span = makeMockDomNode('SPAN', {
        innerText: '扫码登录',
        selectors: ['button, a, span, div'],
        box: { width: 64, height: 24 },
        onClick: () => {
          spanClicks += 1;
          page.domNodes.push(qrImage);
        },
      });
      const outer = makeMockDomNode('DIV', {
        innerText: '扫码登录',
        children: [span],
        selectors: ['button, a, span, div'],
        box: { width: 120, height: 40 },
        onClick: () => {
          outerClicks += 1;
        },
      });
      page.domNodes = [outer, span];
    },
    async (adapter) => {
      const started = await adapter.startQrLogin();
      assert.equal(started.ok, true, started.ok ? '' : started.error.message);
      if (!started.ok) throw new Error('startQrLogin 应成功');
      assert.equal(started.value.qrImage, qrDataUrl);
      assert.equal(spanClicks, 1, '必须点到最内层 span 页签');
      assert.equal(outerClicks, 0, '外层 div 只承载文案，不应被点');
    },
  );

  // B. captureQrImage 的 >=80px 过滤：40×40 图标跳过，196×196 正常截图。
  await withIsolatedAdapter(
    (page) => {
      page.qrBase64 = 'U0NSRUVOU0hPVC1QTkc=';
      page.qrBox = { width: 40, height: 40 };
    },
    async (adapter) => {
      const started = await adapter.startQrLogin();
      assert.equal(started.ok, false, '40×40 的图标不能当二维码截图');
      if (!started.ok) assert.equal(started.error.code, 'PAGE_SHAPE_CHANGED');
    },
  );

  await withIsolatedAdapter(
    (page) => {
      page.qrBase64 = 'U0NSRUVOU0hPVC1QTkc=';
      page.qrBox = { width: 196, height: 196 };
    },
    async (adapter) => {
      const started = await adapter.startQrLogin();
      assert.equal(started.ok, true, started.ok ? '' : started.error.message);
      if (!started.ok) throw new Error('startQrLogin 应成功');
      assert.match(started.value.qrImage, /^data:image\/png;base64,/);
    },
  );

  // C. assertNoVerification 第三层 DOM 指纹：选择器靠参数传入，验证码控件必须能命中。
  await withIsolatedAdapter(
    (page) => {
      page.bodyText = '';
      page.domNodes = [makeMockDomNode('DIV', { selectors: ['#nc_1_wrapper'] })];
    },
    async (adapter) => {
      const started = await adapter.startQrLogin();
      assert.equal(started.ok, false);
      if (!started.ok) {
        assert.equal(started.error.code, 'NEED_VERIFY');
        assert.match(started.error.message, /安全验证/);
      }
    },
  );

  // D. 领券入口 / 领券 / 券包：readBodyText、CollectCouponCards、CollectClaimCandidates、
  //    ReadElementText 四条回调都在隔离作用域里跑通。
  await withIsolatedAdapter(
    (page, cookies) => {
      cookies.push({
        name: 'PDDAccessToken',
        value: 'isolated-token',
        domain: '.yangkeduo.com',
        path: '/',
      });
      page.bodyText = '优惠券 满300减50 立即领取';
      const card = makeMockDomNode('LI', {
        innerText: '满300减50 立即领取',
        selectors: ['[class*="coupon"], [class*="Coupon"], [class*="voucher"], [class*="card"], li'],
      });
      const button = makeMockDomNode('BUTTON', {
        innerText: '立即领取',
        selectors: [
          'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="coupon"] [class*="btn"]',
        ],
        card,
      });
      page.domNodes = [card, button];
      page.clickHook = () => {
        button.innerText = '已领取';
        button.textContent = '已领取';
        card.innerText = '满300减50 已领取';
        card.textContent = '满300减50 已领取';
        page.bodyText = '优惠券 领取成功';
      };
    },
    async (adapter) => {
      const entry = await adapter.readCouponEntry('brand_subsidy_activity');
      assert.equal(entry.ok, true, entry.ok ? '' : entry.error.message);
      if (!entry.ok) throw new Error('readCouponEntry 应成功');
      assert.equal(entry.value.length, 1);
      const coupon = entry.value[0];
      assert.ok(coupon);
      assert.equal(coupon.amount, 50);

      const claimed = await adapter.claimCoupon('brand_subsidy_activity', coupon.id);
      assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message);
      if (!claimed.ok) throw new Error('claimCoupon 应成功');
      assert.equal(claimed.value.status, 'claimed');

      const wallet = await adapter.readCouponWallet();
      assert.equal(wallet.ok, true, wallet.ok ? '' : wallet.error.message);
      if (!wallet.ok) throw new Error('readCouponWallet 应成功');
      assert.equal(wallet.value.items.length, 1);
      assert.match(wallet.value.accountLabel, /^pdd\*\*\*/);
    },
  );

  // E. readActivityPrice：ReadPriceBaseline 在隔离作用域里读 body 文本。
  await withIsolatedAdapter(
    (page) => {
      page.bodyText = '原价 329 元 百亿补贴价 268 元';
    },
    async (adapter) => {
      const price = await adapter.readActivityPrice('goods-isolated-1');
      assert.equal(price.ok, true, price.ok ? '' : price.error.message);
      if (!price.ok) throw new Error('readActivityPrice 应成功');
      assert.equal(price.value.listPrice, 329);
      assert.equal(price.value.subsidyPrice, 268);
    },
  );

  // F. 主 frame 内嵌 <script> i18n 文案不误报 NEED_VERIFY，子 iframe 真实滑块提示仍严格拦截。
  await withIsolatedAdapter(
    (page) => {
      page.bodyText = '手机登录\n扫码登录\n发送验证码\n登录';
      page.qrSelector = 'img.qr-code-box';
      page.qrBox = { width: 196, height: 196 };
      const mainFrame = {
        content: async () =>
          '<html><body><script>window.__I18N__={"zh":"请输入验证码","risk":"安全验证"};</script><button>发送验证码</button></body></html>',
      };
      (page as unknown as { mainFrame: () => typeof mainFrame }).mainFrame = () => mainFrame;
      page.framesList = [mainFrame];
    },
    async (adapter, page) => {
      const qr = await adapter.startQrLogin();
      assert.equal(qr.ok, true, qr.ok ? '' : qr.error.message);
      if (!qr.ok) throw new Error('主 frame 脚本不应误报 NEED_VERIFY');
      assert.equal(qr.value.state, 'QR_READY');

      // 子 iframe 出现真实可见滑块验证文本时仍必须立刻停手。
      page.framesList.push({
        content: async () => '<html><body><script>var x=1;</script><div>请拖动滑块完成验证</div></body></html>',
      });
      const polled = await adapter.pollQrLogin(qr.value.sessionId);
      assert.equal(polled.ok, false);
      if (!polled.ok) assert.equal(polled.error.code, 'NEED_VERIFY');
    },
  );
});

// ---------------------------------------------------------------------------
// P1：全渠道免费领券 —— 双层安全过滤、无面额互动入口、真实 H5 叶子节点
// ---------------------------------------------------------------------------

test('P1 外层卡片含「省钱月卡 / 开通会员」时绝不点击其中的免费领取按钮', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const couponId =
      parseCouponCardsFromText(
        ['满300减50 立即领取'],
        'coupon_center',
        new Date('2026-12-28T00:00:00.000Z'),
      )[0]?.id ?? '';
    assert.ok(couponId);

    // 付费月卡卡片里的「免费领取」：按钮文案干净，但外层卡片命中禁区。
    page.candidates = [
      claimCandidate('免费领取', '省钱月卡 满300减50 免费领取', 'button.monthly-card', '[data-cardradar-card-0="1"]'),
    ];
    page.elementTexts['button.monthly-card'] = '免费领取';
    page.elementTexts['[data-cardradar-card-0="1"]'] = '省钱月卡 满300减50 免费领取';
    const monthlyCard = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(monthlyCard.ok, true);
    if (monthlyCard.ok) {
      assert.notEqual(monthlyCard.value.status, 'claimed');
      assert.equal(monthlyCard.value.coupon, null);
    }
    assert.deepEqual(page.clicks, [], '付费卡片里的按钮绝不能被点');

    // 同一页面同时存在付费卡与真免费卡时，只能点免费卡那张。
    page.candidates = [
      claimCandidate('免费领取', '开通会员 满300减50 免费领取', 'button.member-card', '[data-cardradar-card-0="1"]'),
      claimCandidate('立即领取', '满300减50 立即领取', 'button.free-card', '[data-cardradar-card-1="1"]'),
    ];
    page.elementTexts['button.free-card'] = '立即领取';
    page.elementTexts['[data-cardradar-card-1="1"]'] = '满300减50 立即领取';
    page.clickEffects['button.free-card'] = {
      buttonText: '已领取',
      cardSelector: '[data-cardradar-card-1="1"]',
      cardText: '满300减50 去使用',
      bodyText: '优惠券 领取成功',
    };
    const picked = await adapter.claimCoupon('coupon_center', couponId);
    assert.equal(picked.ok, true);
    if (picked.ok) assert.equal(picked.value.status, 'claimed');
    assert.deepEqual(page.clicks, ['button.free-card'], '只能点通过双层安全校验的免费券');

    const snapshot = await adapter.getSessionSnapshot();
    if (snapshot.ok) assert.notEqual(snapshot.value.state, 'NEED_VERIFY');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 checkin_page / egg_smash_page 无面额免费按钮可入队并按确定性 id 领取', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    // 每日签到：页面上没有券面，只有「立即签到」按钮。
    page.couponCards = [];
    page.bodyText = '每日签到 领取红包';
    page.candidates = [
      claimCandidate('立即签到', '每日签到 领取红包', 'div.checkin-btn', '[data-cardradar-card-0="1"]'),
    ];
    page.elementTexts['div.checkin-btn'] = '立即签到';
    page.elementTexts['[data-cardradar-card-0="1"]'] = '每日签到 领取红包';

    const checkin = await adapter.readCouponEntry('checkin_page');
    assert.equal(checkin.ok, true, checkin.ok ? '' : checkin.error.message);
    if (!checkin.ok) throw new Error('签到入口应放行');
    assert.equal(checkin.value.length, 1);
    const checkinCoupon = checkin.value[0];
    assert.ok(checkinCoupon);
    assert.match(checkinCoupon.id, /^checkin:checkin_page:[0-9a-f]{12}$/);
    assert.equal(checkinCoupon.status, 'pending_claim');
    assert.equal(checkinCoupon.amount, null);
    assert.match(checkinCoupon.title, /签到/);

    // 同一入口两次读取必须得到同一个确定性 id（否则编排器会重复入队）。
    const checkinAgain = await adapter.readCouponEntry('checkin_page');
    if (!checkinAgain.ok) throw new Error('签到入口二次读取应成功');
    assert.equal(checkinAgain.value[0]?.id, checkinCoupon.id);

    page.clickEffects['div.checkin-btn'] = {
      buttonText: '已签到',
      cardSelector: '[data-cardradar-card-0="1"]',
      cardText: '每日签到 领取红包 已签到',
      bodyText: '签到成功',
    };
    const checkinClaim = await adapter.claimCoupon('checkin_page', checkinCoupon.id);
    assert.equal(checkinClaim.ok, true, checkinClaim.ok ? '' : checkinClaim.error.message);
    if (!checkinClaim.ok) throw new Error('签到领取应成功');
    assert.equal(checkinClaim.value.status, 'claimed');
    assert.equal(checkinClaim.value.coupon?.id, checkinCoupon.id);
    assert.equal(checkinClaim.value.coupon?.status, 'available');
    assert.deepEqual(page.clicks, ['div.checkin-btn']);

    // 砸金蛋：同样没有面额，按钮与卡片都必须不命中禁区才放行。
    page.couponCards = [];
    page.bodyText = '砸金蛋 免费红包';
    page.candidates = [
      claimCandidate('开通会员 免费砸蛋', '开通会员 砸金蛋', 'div.member-egg', '[data-cardradar-card-0="1"]'),
      claimCandidate('砸金蛋', '砸金蛋 免费红包', 'div.egg-btn', '[data-cardradar-card-1="1"]'),
    ];
    page.elementTexts['div.egg-btn'] = '砸金蛋';
    page.elementTexts['[data-cardradar-card-1="1"]'] = '砸金蛋 免费红包';

    const egg = await adapter.readCouponEntry('egg_smash_page');
    assert.equal(egg.ok, true, egg.ok ? '' : egg.error.message);
    if (!egg.ok) throw new Error('砸金蛋入口应放行');
    assert.equal(egg.value.length, 1);
    const eggCoupon = egg.value[0];
    assert.ok(eggCoupon);
    assert.match(eggCoupon.id, /^egg_smash:egg_smash_page:[0-9a-f]{12}$/);
    assert.match(eggCoupon.title, /砸金蛋/);
    assert.equal(eggCoupon.status, 'pending_claim');

    page.clickEffects['div.egg-btn'] = {
      buttonText: '已砸开',
      cardSelector: '[data-cardradar-card-1="1"]',
      cardText: '砸金蛋 免费红包 已砸开',
      bodyText: '砸蛋成功',
    };
    const eggClaim = await adapter.claimCoupon('egg_smash_page', eggCoupon.id);
    assert.equal(eggClaim.ok, true, eggClaim.ok ? '' : eggClaim.error.message);
    if (!eggClaim.ok) throw new Error('砸金蛋领取应成功');
    assert.equal(eggClaim.value.status, 'claimed');
    assert.equal(eggClaim.value.coupon?.id, eggCoupon.id);
    assert.deepEqual(page.clicks, ['div.checkin-btn', 'div.egg-btn'], '付费砸蛋入口绝不能被点');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 真实 H5：裸 div 券面与 span 叶子按钮都能被收集并完成安全领取', async () => {
  // A. 常规 class 选择器失效时，补扫含券面关键词的块级文本。
  await withIsolatedAdapter(
    (page, cookies) => {
      cookies.push({ name: 'PDDAccessToken', value: 'isolated-token', domain: '.yangkeduo.com', path: '/' });
      page.bodyText = '领券中心';
      const block = makeMockDomNode('DIV', {
        innerText: '满300-50 领券',
        selectors: ['div, span', 'div, span, p, section, li'],
      });
      page.domNodes = [block];
      page.clickHook = () => {
        block.innerText = '已领取';
        block.textContent = '已领取';
        page.bodyText = '优惠券 领取成功';
      };
    },
    async (adapter, page) => {
      const entry = await adapter.readCouponEntry('coupon_center');
      assert.equal(entry.ok, true, entry.ok ? '' : entry.error.message);
      if (!entry.ok) throw new Error('块级文本券面应被收集');
      assert.equal(entry.value.length, 1);
      const coupon = entry.value[0];
      assert.ok(coupon);
      assert.equal(coupon.amount, 50);
      assert.equal(coupon.threshold, 300);

      const claimed = await adapter.claimCoupon('coupon_center', coupon.id);
      assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message);
      if (!claimed.ok) throw new Error('块级 div 按钮应可领取');
      assert.equal(claimed.value.status, 'claimed');
      assert.equal(page.clicks.length, 1);
    },
  );

  // B. span 叶子按钮 + 向上找最近券卡片容器（无 coupon/card 类名）。
  await withIsolatedAdapter(
    (page, cookies) => {
      cookies.push({ name: 'PDDAccessToken', value: 'isolated-token', domain: '.yangkeduo.com', path: '/' });
      page.bodyText = '领券中心';
      const card = makeMockDomNode('DIV', {
        innerText: '满300减50 免费领取',
        selectors: ['[class*="coupon"], [class*="Coupon"], [class*="voucher"], [class*="card"], li'],
        box: { width: 320, height: 96 },
      });
      const span = makeMockDomNode('SPAN', {
        innerText: '免费领取',
        selectors: ['div, span'],
        box: { width: 64, height: 24 },
        parentElement: card,
      });
      page.domNodes = [card, span];
      page.clickHook = () => {
        span.innerText = '已领取';
        span.textContent = '已领取';
        card.innerText = '满300减50 已领取';
        card.textContent = '满300减50 已领取';
        page.bodyText = '优惠券 领取成功';
      };
    },
    async (adapter, page) => {
      const entry = await adapter.readCouponEntry('coupon_center');
      assert.equal(entry.ok, true, entry.ok ? '' : entry.error.message);
      if (!entry.ok) throw new Error('券卡片应被收集');
      assert.equal(entry.value.length, 1);
      const coupon = entry.value[0];
      assert.ok(coupon);
      assert.equal(coupon.amount, 50);

      const claimed = await adapter.claimCoupon('coupon_center', coupon.id);
      assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message);
      if (!claimed.ok) throw new Error('span 叶子按钮应可领取');
      assert.equal(claimed.value.status, 'claimed');
      assert.match(page.clicks[0] ?? '', /^\[data-cardradar-claim-x\d+="1"\]$/, '必须点到叶子 span 节点');
    },
  );
});

// ---------------------------------------------------------------------------
// 现网真实入口 URL / 动态活动清单 / 引导页重定向 / SPA 水合
// ---------------------------------------------------------------------------

const REAL_ENTRY_URLS: Record<string, string> = {
  brand_subsidy_activity: 'https://mobile.yangkeduo.com/brand_activity_subsidy.html',
  coupon_center: 'https://mobile.yangkeduo.com/psnl_coupon_center.html?scene_group=10&source=18',
  checkin_page:
    'https://mobile.yangkeduo.com/havana_mianfei_packet.html?_pdd_fs=1&_pdd_tc=676666&_pdd_sbs=1',
  egg_smash_page:
    'https://mobile.yangkeduo.com/attendance.html?type=1&id=192070&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1',
};

test('P1 四个免费入口直达现网真实地址，券包走 coupons.html，空券返回空数组不崩溃', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    page.bodyText = '优惠券 今日暂无可领取的免费券，明天再来看看';
    page.couponCards = [];
    page.candidates = [];
    for (const [entry, expectedUrl] of Object.entries(REAL_ENTRY_URLS)) {
      page.gotoCalls.length = 0;
      const result = await adapter.readCouponEntry(entry as ClaimEntry);
      assert.equal(result.ok, true, result.ok ? '' : result.error.message);
      if (!result.ok) throw new Error('真实入口应可读取');
      assert.deepEqual(result.value, [], '今天没券也必须正常返回空列表');
      assert.deepEqual(page.gotoCalls, [expectedUrl], `${entry} 必须使用现网真实地址`);
    }

    page.gotoCalls.length = 0;
    const wallet = await adapter.readCouponWallet();
    assert.equal(wallet.ok, true, wallet.ok ? '' : wallet.error.message);
    if (!wallet.ok) throw new Error('空券包不应报错');
    assert.deepEqual(wallet.value.items, []);
    assert.deepEqual(page.gotoCalls, ['https://mobile.yangkeduo.com/coupons.html']);
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 isSafeDynamicActivityUrl 拦下付费 / 引导页 / 站外地址并放行真实免费活动页', () => {
  for (const url of [...Object.values(REAL_ENTRY_URLS), 'https://mobile.yangkeduo.com/coupons.html']) {
    assert.equal(isSafeDynamicActivityUrl(url), true, `${url} 应放行`);
  }
  const rejected = [
    'https://mobile.yangkeduo.com/hub_monthly_card.html',
    'https://mobile.yangkeduo.com/monthly_card.html?from=home',
    'https://mobile.yangkeduo.com/portal.html?redirect_from=checkin_page',
    'https://mobile.yangkeduo.com/offline.html',
    'https://mobile.yangkeduo.com/order_checkout.html',
    'https://mobile.yangkeduo.com/pay.html?order_id=1',
    'https://mobile.yangkeduo.com/cashier.html',
    'https://mobile.yangkeduo.com/confirm_order.html',
    'https://mobile.yangkeduo.com/deposit.html',
    'http://mobile.yangkeduo.com/attendance.html?type=1&id=192070',
    'https://evil.example.com/attendance.html?type=1&id=192070',
    'javascript:alert(1)',
    '',
  ];
  for (const url of rejected) {
    assert.equal(isSafeDynamicActivityUrl(url), false, `${url} 必须被拦截`);
  }
});

test('P1 入口 302 到 portal / offline 时明确报「已下线」，券包页同样不误报', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    page.bodyText = '优惠券 今日暂无可用券';
    page.gotoRedirectUrl = 'https://mobile.yangkeduo.com/portal.html?redirect_from=checkin_page';
    const entry = await adapter.readCouponEntry('checkin_page');
    assert.equal(entry.ok, false);
    if (!entry.ok) {
      assert.equal(entry.error.code, 'PAGE_SHAPE_CHANGED');
      assert.match(entry.error.message, /已下线或跳转引导页/);
    }

    page.gotoRedirectUrl = 'https://mobile.yangkeduo.com/offline.html';
    const wallet = await adapter.readCouponWallet();
    assert.equal(wallet.ok, false);
    if (!wallet.ok) assert.equal(wallet.error.code, 'PAGE_SHAPE_CHANGED');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 setEntryUrlOverrides 只采纳安全免费入口，绝不覆盖 monthly_card', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const dynamicUrl = 'https://mobile.yangkeduo.com/brand_activity_subsidy.html?scene=cloud';
    adapter.setEntryUrlOverrides({
      brand_subsidy_activity: dynamicUrl,
      coupon_center: 'https://mobile.yangkeduo.com/hub_monthly_card.html',
      egg_smash_page: 'https://evil.example.com/attendance.html',
      monthly_card: 'https://mobile.yangkeduo.com/attendance.html?type=1&id=192070',
    });

    page.bodyText = '优惠券';
    page.couponCards = ['满300减50 立即领取'];
    page.gotoCalls.length = 0;
    const overridden = await adapter.readCouponEntry('brand_subsidy_activity');
    assert.equal(overridden.ok, true, overridden.ok ? '' : overridden.error.message);
    assert.deepEqual(page.gotoCalls, [dynamicUrl], '云端安全覆盖必须生效');

    page.couponCards = [];
    page.gotoCalls.length = 0;
    const rejected = await adapter.readCouponEntry('coupon_center');
    assert.equal(rejected.ok, true, rejected.ok ? '' : rejected.error.message);
    assert.deepEqual(
      page.gotoCalls,
      [REAL_ENTRY_URLS.coupon_center],
      '付费月卡 URL 覆盖必须被忽略，回落到真实免费入口',
    );

    page.gotoCalls.length = 0;
    const monthly = await adapter.claimCoupon('monthly_card', 'anything');
    assert.equal(monthly.ok, false);
    if (!monthly.ok) assert.equal(monthly.error.code, 'PAGE_SHAPE_CHANGED');
    assert.deepEqual(page.gotoCalls, [], '省钱月卡入口绝不导航');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 正常渲染但今日无新券返回空数组，完全空白壳才报结构变化', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    page.bodyText = '领券中心 今天可领的券已经领完了，明天 0 点更新';
    page.couponCards = [];
    page.candidates = [];
    const empty = await adapter.readCouponEntry('coupon_center');
    assert.equal(empty.ok, true, '今天没新券不能被误报成崩溃错误');
    if (empty.ok) assert.deepEqual(empty.value, []);

    page.bodyText = '';
    const blank = await adapter.readCouponEntry('coupon_center');
    assert.equal(blank.ok, false);
    if (!blank.ok) {
      assert.equal(blank.error.code, 'PAGE_SHAPE_CHANGED');
      assert.match(blank.error.message, /未识别到券卡片/);
    }
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('P1 真实 SPA 页正文过短时补等水合，最多 2 次 × 700ms', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    let waits = 0;
    page.bodyText = '券';
    page.couponCards = [];
    page.candidates = [];
    (page as unknown as { waitForTimeout?: (delay: number) => Promise<void> }).waitForTimeout =
      async () => {
        waits += 1;
        if (waits >= 2) {
          page.bodyText =
            '优惠券 今日暂无可领取的免费券，活动规则与常见问题都在页面底部说明里，明天零点更新。';
        }
      };
    const result = await adapter.readCouponEntry('coupon_center');
    assert.equal(result.ok, true, result.ok ? '' : result.error.message);
    if (result.ok) assert.deepEqual(result.value, []);
    assert.equal(waits, 2, '首屏过短时必须补等一次让 SPA 水合');
  } finally {
    await adapter.dispose();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
