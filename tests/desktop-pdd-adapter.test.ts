import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LocalNotification } from '@cardradar/pdd-core';
import {
  BROWSER_NOT_FOUND_MESSAGE,
  DesktopChromiumAdapter,
  buildMaskedAccountLabel,
  detectVerificationPage,
  findBrowserExecutable,
  isSafeFreeClaimButton,
  isUnsafeClaimButton,
  parseCouponCardsFromText,
  type BrowserLauncher,
  type DesktopBrowser,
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
  couponCards: string[] = [];
  candidates: FakeClaimCandidate[] = [];
  price: { listPrice: number | null; subsidyPrice: number | null; variantKey: string | null } | null = null;
  clicks: string[] = [];
  gotoCalls: string[] = [];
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
    this.urlValue = url;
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
    let value: unknown = undefined;
    if (name === 'cardradarReadBodyText') value = this.bodyText;
    else if (name === 'cardradarCollectCouponCards') value = this.couponCards;
    else if (name === 'cardradarCollectClaimCandidates') value = this.candidates;
    else if (name === 'cardradarReadPriceBaseline') value = this.price;
    else if (name === 'cardradarDetectVerificationWidgets') value = this.verificationWidgets;
    else if (name === 'cardradarReadElementText') value = this.elementTexts[String(_args[0])] ?? '';
    return value as T;
  }

  async $(_selector: string): Promise<DesktopElementHandle | null> {
    if (this.qrBase64 === null) return null;
    return { screenshot: async () => this.qrBase64 ?? '' };
  }

  async click(selector: string): Promise<void> {
    this.clicks.push(selector);
    const effect = this.clickEffects[selector];
    if (!effect) return;
    if (effect.buttonText !== undefined) this.elementTexts[selector] = effect.buttonText;
    if (effect.cardSelector && effect.cardText !== undefined) {
      this.elementTexts[effect.cardSelector] = effect.cardText;
    }
    if (effect.bodyText !== undefined) this.bodyText = effect.bodyText;
  }

  setDefaultTimeout(_timeout: number): void {}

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
  ]) {
    assert.equal(isUnsafeClaimButton(text), true, `订阅类入口应拦截：${text}`);
    assert.equal(isSafeFreeClaimButton(text), false, `订阅类入口不应放行：${text}`);
  }
  assert.equal(isSafeFreeClaimButton('立即领取'), true, '普通免费券不应被订阅规则误伤');
  assert.equal(isSafeFreeClaimButton(''), false);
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
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '风险验证').reason, 'risk_control');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/', '安全验证').reason, 'risk_control');
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/', '满300减50 立即领取'), {
    needVerify: false,
    reason: null,
  });
  // “验证码登录”是登录方式，不应误判为需要人工完成验证码。
  assert.deepEqual(detectVerificationPage('https://mobile.yangkeduo.com/', '验证码登录'), {
    needVerify: false,
    reason: null,
  });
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
async function createLoggedInHarness(options: { profileDir?: string; lockHeartbeatMs?: number } = {}) {
  const profileDir = options.profileDir ?? tmpProfileDir();
  const fake = createFakeLauncher();
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: fake.launcher,
    env: {},
    now: () => new Date('2026-12-28T00:00:00.000Z'),
    ...(options.lockHeartbeatMs !== undefined ? { lockHeartbeatMs: options.lockHeartbeatMs } : {}),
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
    const couponId = parseCouponCardsFromText(['满300减50 立即领取'], 'coupon_center')[0]?.id ?? '';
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
    const couponId = parseCouponCardsFromText(['满100减20 立即领取'], 'coupon_center')[0]?.id ?? '';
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

test('P0-3 sub-frame / captcha widget fingerprints trigger NEED_VERIFY without clicking', async () => {
  const { adapter, page, profileDir } = await createLoggedInHarness();
  try {
    const couponId = parseCouponCardsFromText(['满300减50 立即领取'], 'coupon_center')[0]?.id ?? '';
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
