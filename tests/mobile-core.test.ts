/**
 * 移动端纯 TS 核心层离线单测：不联网、不启动浏览器、不需要 Android 设备。
 *
 * 覆盖：叠券估算互斥池、页面安全护栏与自包含注入脚本、48h 报价时效与快照同步
 * （ETag 304 + 瞬时失败重试）、心愿单降价提醒与脱敏 Webhook、JSON 备份往返与
 * 凭证剥离、APK 更新检查与国内镜像优先。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { Game, PriceObservationInput } from '../packages/shared/src/index.ts';
import {
  MOBILE_ESTIMATE_DISCLAIMER,
  estimateMobilePrice,
  type MobileAppliedCoupon,
} from '../apps/mobile/src/core/estimator.ts';
import {
  CLAIM_SUCCESS_PATTERN,
  UNSAFE_CLAIM_PATTERN,
  buildClaimOneFreeCouponScript,
  buildMaskedAccountLabel,
  buildScanCouponsScript,
  buildVerifyCheckScript,
  detectVerificationPage,
  isCaptchaText,
  isSafeFreeClaimButton,
  isUnsafeClaimButton,
  parseCouponCardsFromText,
} from '../apps/mobile/src/core/pdd-guardrails.ts';
import {
  OFFER_MAX_AGE_MS,
  OFFER_STALE_MS,
  buildMobileGameSummaries,
  clearMobileStorage,
  computeFreshBestOffers,
  exportSanitizedBackup,
  importSanitizedBackup,
  isUsingMemoryFallback,
  readAlertConfig,
  readClaimLogs,
  readCollection,
  readSnapshotState,
  readWallet,
  readWishlist,
  serializeBackup,
  stripSensitiveFields,
  syncSnapshotFromCloud,
  writeCollection,
  writeSnapshotPayload,
  writeWallet,
  writeWishlist,
  type FetchLike,
  type FetchResponseLike,
} from '../apps/mobile/src/core/storage.ts';
import {
  buildWebhookPayload,
  evaluateWishlistAlerts,
  sendWebhookNotification,
  validateWebhookUrl,
} from '../apps/mobile/src/core/alerts.ts';
import {
  MOBILE_APK_ASSET_PLATFORM,
  checkMobileUpdate,
  normalizeMobileReleaseManifest,
} from '../apps/mobile/src/core/updater.ts';
import type {
  MobileAlertHit,
  MobileCouponItem,
  MobileGameSummary,
  MobileSnapshotPayload,
  MobileWallet,
  MobileWebhookFormat,
  MobileWishlistItem,
} from '../apps/mobile/src/core/types.ts';

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-29T08:00:00.000Z');

function coupon(overrides: Partial<MobileCouponItem> = {}): MobileCouponItem {
  return {
    id: 'c1',
    type: 'promo_general',
    title: '全场通用券',
    discountKind: 'fixed_amount',
    amount: 20,
    percent: null,
    maxDiscount: null,
    threshold: 0,
    scope: 'all',
    scopeRefs: [],
    regionCode: null,
    shopId: null,
    validFrom: '2026-12-01T00:00:00.000Z',
    validTo: '2026-12-31T00:00:00.000Z',
    claimedAt: '2026-12-20T00:00:00.000Z',
    status: 'available',
    sourceEntry: 'coupon_center',
    stackable: true,
    requiresVerify: false,
    ...overrides,
  };
}

function wallet(items: MobileCouponItem[]): MobileWallet {
  return { accountLabel: 'pdd***01', updatedAt: '2026-12-28T00:00:00.000Z', items };
}

function appliedTypes(applied: MobileAppliedCoupon[]): string[] {
  return applied.map((entry) => entry.type);
}

function makeGame(id: string, slug: string, titleZh: string): Game {
  return {
    id,
    slug,
    titleZh,
    titleOriginal: titleZh,
    aliases: [],
    platform: 'switch',
    genres: [],
    media: { cover: `https://cdn.example.com/${slug}.jpg` },
  };
}

function observation(overrides: Partial<PriceObservationInput> = {}): PriceObservationInput {
  return {
    goodsId: 'g1',
    gameId: 'game-1',
    title: '塞尔达传说',
    listPrice: 320,
    finalPrice: 268,
    observedAt: NOW.toISOString(),
    source: 'search',
    cardType: 'ns1',
    region: 'HK',
    ...overrides,
  };
}

function snapshot(overrides: Partial<MobileSnapshotPayload> = {}): MobileSnapshotPayload {
  return {
    version: 1,
    exportedAt: NOW.toISOString(),
    games: [makeGame('game-1', 'zelda', '塞尔达传说'), makeGame('game-2', 'mario', '超级马力欧')],
    observations: [
      observation({ goodsId: 'g1', finalPrice: 268 }),
      observation({ goodsId: 'g2', gameId: 'game-2', title: '超级马力欧', finalPrice: 255 }),
    ],
    dailyBest: [
      {
        gameId: 'game-1',
        regionKey: 'HK',
        editionKey: 'standard',
        cardTypeKey: 'ns1',
        day: '2026-12-20',
        listPrice: 330,
        finalPrice: 289,
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        gameId: 'game-1',
        regionKey: 'HK',
        editionKey: 'standard',
        cardTypeKey: 'ns1',
        day: '2026-12-25',
        listPrice: 320,
        finalPrice: 261,
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
    ],
    fxRates: { HKD: 0.92 },
    eshopPrices: [
      { gameId: 'game-1', country: 'HK', salesStatus: 'on_sale', discountPrice: 268, observedAt: NOW.toISOString() },
      { gameId: 'game-1', country: 'JP', salesStatus: 'on_sale', discountPrice: 290, observedAt: NOW.toISOString() },
      { gameId: 'game-1', country: 'US', salesStatus: 'on_sale', discountPrice: 300, observedAt: NOW.toISOString() },
      { gameId: 'game-1', country: 'EU', salesStatus: 'on_sale', discountPrice: 310, observedAt: NOW.toISOString() },
      { gameId: 'game-1', country: 'BR', salesStatus: 'on_sale', discountPrice: 200, observedAt: NOW.toISOString() },
    ],
    ...overrides,
  };
}

function summary(slug: string, price: number, titleZh = slug): MobileGameSummary {
  return {
    id: `game-${slug}`,
    slug,
    titleZh,
    titleOriginal: titleZh,
    platform: 'switch',
    cardType: 'ns1',
    cardTypes: ['ns1'],
    cover: null,
    releaseDate: null,
    price: null,
    bestOffer: {
      gameId: `game-${slug}`,
      slug,
      title: titleZh,
      goodsId: 'g1',
      finalPrice: price,
      listPrice: price + 50,
      url: null,
      imageUrl: null,
      cardType: 'ns1',
      region: 'HK',
      observedAt: NOW.toISOString(),
      isStale: false,
      ageMs: 10 * 60 * 1000,
    },
    offers: [],
    eshop: [],
    dailyHistory: [],
  };
}

function response(status: number, body: unknown, etag: string | null = null): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? etag : null) },
    json: async () => body,
  };
}

function hit(overrides: Partial<MobileAlertHit> = {}): MobileAlertHit {
  return {
    slug: 'zelda',
    date: '2026-12-29',
    titleZh: '塞尔达传说',
    targetPrice: 300,
    price: 268,
    basis: 'quote',
    hitAt: NOW.toISOString(),
    ...overrides,
  };
}

// Node 环境没有 IndexedDB 时走内存回退；这里显式移除，保证单测始终离线。
before(() => {
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

after(() => {
  delete (globalThis as { document?: unknown }).document;
  delete (globalThis as { location?: unknown }).location;
});

beforeEach(async () => {
  await clearMobileStorage();
});

// ---------------------------------------------------------------------------
// 1. 叠券估算
// ---------------------------------------------------------------------------

test('叠券估算：三类平台主券同池互斥，只生效抵扣最高的一张', () => {
  const result = estimateMobilePrice(
    300,
    wallet([
      coupon({ id: 's', type: 'platform_subsidy', amount: 20, title: '百亿消费券', threshold: 100 }),
      coupon({ id: 'p', type: 'promo_general', amount: 30, title: '大促通用券' }),
      coupon({ id: 'r', type: 'regional', amount: 50, title: '地区消费券' }),
    ]),
    NOW,
  );
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]?.couponId, 'r');
  assert.equal(result.finalPrice, 250);
  assert.equal(result.savings, 50);
  assert.equal(result.blockedReason, null);
  assert.equal(result.disclaimer, MOBILE_ESTIMATE_DISCLAIMER);
  assert.match(result.applied[0]?.reason ?? '', /同池互斥已自动择优/);
});

test('叠券估算：同额主券按 platform_subsidy > promo_general > regional 择优', () => {
  const result = estimateMobilePrice(
    300,
    wallet([
      coupon({ id: 'r', type: 'regional', amount: 20 }),
      coupon({ id: 'p', type: 'promo_general', amount: 20 }),
      coupon({ id: 's', type: 'platform_subsidy', amount: 20 }),
    ]),
    NOW,
  );
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]?.type, 'platform_subsidy');
  assert.equal(result.finalPrice, 280);
});

test('叠券估算：可叠加的签到/砸蛋小额券只在 stackable=true 时跨层叠加', () => {
  const stacked = estimateMobilePrice(
    300,
    wallet([
      coupon({ id: 'p', type: 'promo_general', amount: 20 }),
      coupon({ id: 'c', type: 'checkin', amount: 5, stackable: true }),
      coupon({ id: 'e', type: 'egg_smash', amount: 3, stackable: true }),
    ]),
    NOW,
  );
  assert.equal(stacked.applied.length, 3);
  assert.equal(stacked.finalPrice, 272);
  assert.equal(stacked.savings, 28);
  assert.deepEqual(appliedTypes(stacked.applied).slice(0, 1), ['promo_general']);

  const notStackable = estimateMobilePrice(
    300,
    wallet([
      coupon({ id: 'p', type: 'promo_general', amount: 20 }),
      coupon({ id: 'c', type: 'checkin', amount: 30, stackable: false }),
    ]),
    NOW,
  );
  assert.equal(notStackable.applied.length, 1);
  assert.equal(notStackable.applied[0]?.type, 'checkin');
  assert.equal(notStackable.finalPrice, 270);
});

test('叠券估算：严格忽略 scope=shop 与 type=shop/payment_instant', () => {
  const result = estimateMobilePrice(
    300,
    wallet([
      coupon({ id: 'shop-scope', type: 'promo_general', amount: 100, scope: 'shop' }),
      coupon({ id: 'shop-type', type: 'shop', amount: 100 }),
      coupon({ id: 'pay', type: 'payment_instant', amount: 100 }),
      coupon({ id: 'ok', type: 'platform_subsidy', amount: 20 }),
    ]),
    NOW,
  );
  assert.deepEqual(
    result.applied.map((entry) => entry.couponId),
    ['ok'],
  );
  assert.equal(result.finalPrice, 280);
});

test('叠券估算：门槛、有效期与状态不符的券不参与计算', () => {
  const result = estimateMobilePrice(
    100,
    wallet([
      coupon({ id: 'threshold', amount: 50, threshold: 200 }),
      coupon({ id: 'expired', amount: 50, validTo: '2026-12-01T00:00:00.000Z' }),
      coupon({ id: 'future', amount: 50, validFrom: '2027-01-01T00:00:00.000Z' }),
      coupon({ id: 'used', amount: 50, status: 'used' }),
      coupon({ id: 'percent', discountKind: 'percent', amount: null, percent: 10, maxDiscount: 15 }),
    ]),
    NOW,
  );
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]?.couponId, 'percent');
  assert.equal(result.applied[0]?.discount, 10);
  assert.equal(result.finalPrice, 90);
});

test('叠券估算：无券包 / 无基数时给出明确原因且不臆造价格', () => {
  const noBaseline = estimateMobilePrice(null, wallet([coupon()]), NOW);
  assert.equal(noBaseline.blockedReason, 'no_baseline_price');
  assert.equal(noBaseline.finalPrice, null);
  assert.equal(noBaseline.savings, 0);

  const emptyWallet = estimateMobilePrice(300, null, NOW);
  assert.equal(emptyWallet.blockedReason, 'wallet_empty');
  assert.equal(emptyWallet.finalPrice, 300);

  const noEligible = estimateMobilePrice(300, wallet([coupon({ threshold: 400 })]), NOW);
  assert.equal(noEligible.blockedReason, 'no_eligible_coupon');
  assert.equal(noEligible.finalPrice, 300);
});

// ---------------------------------------------------------------------------
// 2. 页面安全护栏
// ---------------------------------------------------------------------------

test('安全护栏：支付 / 下单 / 月卡 / 积分兑换按钮全部拒绝', () => {
  const unsafe = [
    '立即支付',
    '确认付款',
    '立即下单',
    '去结算',
    '开通省钱月卡',
    '月卡续费',
    '自动扣费',
    '充值中心',
    '积分兑换',
    '消耗 100 积分兑换',
    '立即抢购',
    '绑定银行卡',
    '加入购物车',
  ];
  for (const text of unsafe) {
    assert.equal(isUnsafeClaimButton(text), true, `${text} 应命中禁区`);
    assert.equal(isSafeFreeClaimButton(text), false, `${text} 不应被当成免费领券`);
  }
  const safe = ['立即领取', '免费领取', '去领取', '一键领取'];
  for (const text of safe) {
    assert.equal(isSafeFreeClaimButton(text), true, `${text} 应允许点击`);
  }
  // 状态文案不能当成可点击按钮。
  assert.equal(isSafeFreeClaimButton('已领取'), false);
  assert.equal(isSafeFreeClaimButton('去使用'), false);
  assert.equal(isSafeFreeClaimButton('开通月卡领取'), false);
  assert.equal(UNSAFE_CLAIM_PATTERN.test('立即支付'), true);
  assert.equal(CLAIM_SUCCESS_PATTERN.test('领取成功'), true);
});

test('安全护栏：短信登录「发送验证码」不误报，真滑块 / 图形验证码立即熔断', () => {
  const sms = detectVerificationPage(
    'https://mobile.yangkeduo.com/login.html',
    '短信登录\n发送验证码\n获取验证码\n验证码登录\n语音验证码\n手机验证码',
  );
  assert.equal(sms.needVerify, false);

  assert.equal(detectVerificationPage('', '请输入验证码').needVerify, true);
  assert.equal(detectVerificationPage('', '请输入图形验证码').needVerify, true);
  assert.equal(detectVerificationPage('', '请完成验证').needVerify, true);
  assert.equal(detectVerificationPage('', '请拖动滑块完成拼图').reason, 'slider');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/verify.html', '').reason, 'risk_control');
  assert.equal(detectVerificationPage('https://mobile.yangkeduo.com/captcha', '').reason, 'captcha');
  assert.equal(detectVerificationPage('', '操作频繁，请稍后再试').reason, 'unusual_traffic');

  // DOM 控件指纹（运行时扫描到的选择器）也必须立即熔断。
  const widget = detectVerificationPage('', '', ['verification-widget:#nc_1_wrapper']);
  assert.deepEqual(widget, { needVerify: true, reason: 'slider' });
  const captchaWidget = detectVerificationPage('', '', ['verification-widget:[class*="captcha"]']);
  assert.deepEqual(captchaWidget, { needVerify: true, reason: 'captcha' });
});

test('安全护栏：券卡片文本解析（满减 / 折扣 / 无门槛 / 店铺券 / 危险条目）', () => {
  const cards = parseCouponCardsFromText(
    [
      '百亿消费券 满300减50 有效期至2026.12.31',
      '大促通用券 8.5折 最高减50',
      '无门槛减5 立即领取',
      '店铺券 满100减20',
      '积分兑换 满100减99',
      '立即支付 满100减100',
    ],
    'coupon_center',
    NOW,
  );
  assert.equal(cards.length, 4);
  const fixed = cards.find((item) => item.title.includes('百亿'));
  assert.equal(fixed?.discountKind, 'fixed_amount');
  assert.equal(fixed?.amount, 50);
  assert.equal(fixed?.threshold, 300);
  assert.equal(fixed?.validTo, '2026-12-31T23:59:59.999Z');
  assert.equal(fixed?.type, 'promo_general');
  assert.equal(fixed?.id.startsWith('promo_general:coupon_center:'), true);

  const percent = cards.find((item) => item.title.includes('大促'));
  assert.equal(percent?.discountKind, 'percent');
  assert.equal(percent?.percent, 15);
  assert.equal(percent?.maxDiscount, 50);

  const noThreshold = cards.find((item) => item.title.includes('无门槛'));
  assert.equal(noThreshold?.threshold, 0);
  assert.equal(noThreshold?.amount, 5);

  const shop = cards.find((item) => item.title.includes('店铺'));
  assert.equal(shop?.scope, 'shop');

  assert.equal(parseCouponCardsFromText(['暂无可用优惠券'], 'checkin_page', NOW).length, 0);
  assert.equal(buildMaskedAccountLabel('13800138000'), 'pdd***00');
  assert.equal(buildMaskedAccountLabel(''), 'pdd***xx');
});

test('安全护栏：拼多多多样券面（满300-50 / ¥50 满300可用 / 85折封顶 / 立减 / 红包）', () => {
  const NOW_LOCAL = new Date('2026-12-29T08:00:00.000Z');
  const cards = parseCouponCardsFromText(
    ['满300-50 立即领取', '¥50 满300可用', '85折 封顶50', '立减10元', '红包5元'],
    'coupon_center',
    NOW_LOCAL,
  );
  assert.equal(cards.length, 5);

  const dash = cards.find((item) => item.title.includes('满300-50'));
  assert.equal(dash?.discountKind, 'fixed_amount');
  assert.equal(dash?.threshold, 300);
  assert.equal(dash?.amount, 50);

  const amountFirst = cards.find((item) => item.title.includes('¥50'));
  assert.equal(amountFirst?.discountKind, 'fixed_amount');
  assert.equal(amountFirst?.threshold, 300);
  assert.equal(amountFirst?.amount, 50);

  const percent = cards.find((item) => item.title.includes('85折'));
  assert.equal(percent?.discountKind, 'percent');
  assert.equal(percent?.percent, 15);
  assert.equal(percent?.maxDiscount, 50);
  assert.equal(percent?.threshold, 0);

  const direct = cards.find((item) => item.title.includes('立减'));
  assert.equal(direct?.discountKind, 'fixed_amount');
  assert.equal(direct?.amount, 10);
  assert.equal(direct?.threshold, 0);

  const redPacket = cards.find((item) => item.title.includes('红包'));
  assert.equal(redPacket?.discountKind, 'fixed_amount');
  assert.equal(redPacket?.amount, 5);
  assert.equal(redPacket?.threshold, 0);
});

test('安全护栏：会员 / 年卡 / 季卡 / 连续包月 / 免密 / 先用后付全部属于付费禁区', () => {
  const unsafe = [
    '连续包月',
    '先用后付 立即领取',
    '省钱月卡',
    '会员免费领',
    '开通年卡',
    '季卡专享券',
    '免密支付立减',
  ];
  for (const text of unsafe) {
    assert.equal(isUnsafeClaimButton(text), true, `${text} 应命中付费禁区`);
    assert.equal(isSafeFreeClaimButton(text), false, `${text} 不应被当成免费领券`);
  }
});

test('安全护栏：系统繁忙 / 系统开小差与访问频繁同属 unusual_traffic 停手', () => {
  assert.equal(detectVerificationPage('', '系统繁忙，请稍后再试').needVerify, true);
  assert.equal(detectVerificationPage('', '系统繁忙，请稍后再试').reason, 'unusual_traffic');
  assert.equal(detectVerificationPage('', '系统开小差了').reason, 'unusual_traffic');

  installFakePage(fakeDoc('系统繁忙，请稍后再试'));
  assert.deepEqual(JSON.parse(String(runScript(buildVerifyCheckScript()))), {
    needVerify: true,
    reason: 'unusual_traffic',
  });
});

// 页面脚本注入测试：在 Node 里用最小假 DOM 直接执行生成脚本。
interface FakeElement {
  innerText: string;
  textContent: string;
  tagName?: string;
  click?: () => void;
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  parentElement?: FakeElement;
  children?: FakeElement[];
}

interface FakeDocument {
  body: { innerText: string; textContent: string };
  querySelector: (selector: string) => FakeElement | null;
  querySelectorAll: (selector: string) => FakeElement[];
}

function installFakePage(doc: FakeDocument, href = 'https://mobile.yangkeduo.com/coupon_center.html'): void {
  (globalThis as { document?: FakeDocument }).document = doc;
  (globalThis as { location?: { href: string } }).location = { href };
}

function runScript(script: string): unknown {
  // 生成脚本是 100% 自包含的 IIFE，可以直接执行。
  return new Function(`return ${script};`)();
}

function fakeDoc(
  bodyText: string,
  options: { buttons?: FakeElement[]; cards?: FakeElement[]; widgets?: string[] } = {},
): FakeDocument {
  const widgets = new Set(options.widgets ?? []);
  return {
    body: { innerText: bodyText, textContent: bodyText },
    querySelector: (selector: string) => (widgets.has(selector) ? { innerText: '', textContent: '' } : null),
    querySelectorAll: (selector: string) => {
      if (/^button,|\[role="button"\]/.test(selector)) return options.buttons ?? [];
      return options.cards ?? [];
    },
  };
}

test('安全脚本：只读检测脚本命中滑块 / 图形验证码，正常页返回 needVerify=false', () => {
  const verifyScript = buildVerifyCheckScript();
  assert.ok(!/\bimport\b|\brequire\(/.test(verifyScript), '生成脚本必须是自包含的');

  installFakePage(fakeDoc('登录后查看优惠券'));
  assert.deepEqual(JSON.parse(String(runScript(verifyScript))), { needVerify: false, reason: null });

  installFakePage(fakeDoc('拖动滑块完成验证'));
  assert.deepEqual(JSON.parse(String(runScript(verifyScript))), { needVerify: true, reason: 'slider' });

  installFakePage(fakeDoc('请输入验证码'));
  assert.deepEqual(JSON.parse(String(runScript(verifyScript))), { needVerify: true, reason: 'captcha' });

  installFakePage(fakeDoc('领券中心'), 'https://mobile.yangkeduo.com/verify.html');
  assert.deepEqual(JSON.parse(String(runScript(verifyScript))), { needVerify: true, reason: 'risk_control' });

  installFakePage(fakeDoc('领券中心', { widgets: ['#nc_1_wrapper'] }));
  assert.deepEqual(JSON.parse(String(runScript(verifyScript))), { needVerify: true, reason: 'slider' });
});

test('安全脚本：每次最多点 1 个明确免费券按钮，危险按钮与验证页一律不点', () => {
  let clicks = 0;
  const safeButton: FakeElement = { innerText: '立即领取', textContent: '立即领取', click: () => (clicks += 1) };
  const secondSafe: FakeElement = { innerText: '免费领取', textContent: '免费领取', click: () => (clicks += 1) };
  const script = buildClaimOneFreeCouponScript();
  assert.ok(!/\bimport\b|\brequire\(/.test(script));

  installFakePage(fakeDoc('满300减50 立即领取', { buttons: [safeButton, secondSafe] }));
  const first = JSON.parse(String(runScript(script))) as { clicked: boolean; needVerify: boolean };
  assert.equal(first.clicked, true);
  assert.equal(first.needVerify, false);
  assert.equal(clicks, 1, '一次调用只能点 1 个按钮');

  clicks = 0;
  const unsafeButton: FakeElement = { innerText: '开通省钱月卡', textContent: '开通省钱月卡', click: () => (clicks += 1) };
  installFakePage(fakeDoc('省钱月卡', { buttons: [unsafeButton] }));
  const rejected = JSON.parse(String(runScript(script))) as { clicked: boolean; reason: string };
  assert.equal(rejected.clicked, false);
  assert.equal(rejected.reason, 'no_safe_button');
  assert.equal(clicks, 0);

  clicks = 0;
  installFakePage(fakeDoc('请完成验证', { buttons: [safeButton] }));
  const blocked = JSON.parse(String(runScript(script))) as { clicked: boolean; needVerify: boolean; reason: string };
  assert.equal(blocked.clicked, false);
  assert.equal(blocked.needVerify, true);
  assert.equal(clicks, 0);
});

test('安全脚本：div/span 叶子按钮可点，卡片禁区文案与 data-cardradar-tried 都能拦住', () => {
  const clicked: string[] = [];
  let marker = '';
  const leaf: FakeElement = {
    innerText: '立即领取',
    textContent: '立即领取',
    tagName: 'DIV',
    getAttribute: () => marker,
    setAttribute: (_name, value) => {
      marker = value;
    },
    click: () => clicked.push('leaf'),
  };

  installFakePage(fakeDoc('', { cards: [leaf] }));
  const first = JSON.parse(String(runScript(buildClaimOneFreeCouponScript()))) as {
    clicked: boolean;
    reason: string;
  };
  assert.equal(first.clicked, true, '没有 <button> 时也要能点 div/span 叶子节点');
  assert.equal(clicked.length, 1);
  assert.equal(marker, '1', '点击前必须打 data-cardradar-tried=1');

  // 同一元素已打标记后，下一批扫描绝不能再点一次。
  installFakePage(fakeDoc('', { cards: [leaf] }));
  const repeated = JSON.parse(String(runScript(buildClaimOneFreeCouponScript()))) as {
    clicked: boolean;
    reason: string;
  };
  assert.equal(repeated.clicked, false);
  assert.equal(repeated.reason, 'no_safe_button');
  assert.equal(clicked.length, 1, '已点过的元素不得重复点击');

  // 按钮自身文案合法，但父级券卡片带「省钱月卡」时同样不能点。
  let unsafeClicks = 0;
  const safeText: FakeElement = {
    innerText: '立即领取',
    textContent: '立即领取',
    tagName: 'SPAN',
    click: () => (unsafeClicks += 1),
  };
  const card: FakeElement = {
    innerText: '省钱月卡 立即领取',
    textContent: '省钱月卡 立即领取',
    tagName: 'DIV',
    children: [safeText],
  };
  safeText.parentElement = card;
  installFakePage(fakeDoc('', { cards: [card, safeText] }));
  const blocked = JSON.parse(String(runScript(buildClaimOneFreeCouponScript()))) as {
    clicked: boolean;
    reason: string;
  };
  assert.equal(blocked.clicked, false);
  assert.equal(blocked.reason, 'no_safe_button');
  assert.equal(unsafeClicks, 0, '卡片文案命中付费禁区时必须放弃点击');
});

test('安全脚本：只读扫描券卡片，只收集可见文案', () => {
  const cards: FakeElement[] = [
    { innerText: '满300减50 立即领取', textContent: '满300减50 立即领取' },
    { innerText: '8.5折 最高减50 去领取', textContent: '8.5折 最高减50 去领取' },
  ];
  installFakePage(fakeDoc('领券中心', { cards }));
  const scanned = JSON.parse(String(runScript(buildScanCouponsScript()))) as string[];
  assert.equal(scanned.length, 2);
  assert.ok(scanned[0]?.includes('满300减50'));
});

// ---------------------------------------------------------------------------
// 3. 48h 报价时效与快照同步
// ---------------------------------------------------------------------------

test('48h 报价时效：超 48h 丢弃，24–48h 标记临期，价格升序', () => {
  const fresh = snapshot({
    games: [makeGame('game-1', 'zelda', '塞尔达传说')],
    observations: [
      observation({ goodsId: 'old', finalPrice: 100, observedAt: new Date(NOW.getTime() - OFFER_MAX_AGE_MS - 60_000).toISOString() }),
      observation({ goodsId: 'stale', finalPrice: 210, observedAt: new Date(NOW.getTime() - 30 * 3600 * 1000).toISOString() }),
      observation({ goodsId: 'fresh', finalPrice: 268, observedAt: new Date(NOW.getTime() - 2 * 3600 * 1000).toISOString() }),
      observation({ goodsId: 'boundary', finalPrice: 240, observedAt: new Date(NOW.getTime() - OFFER_STALE_MS).toISOString() }),
    ],
  });
  const offers = computeFreshBestOffers(fresh, NOW);
  assert.deepEqual(
    offers.map((offer) => offer.goodsId),
    ['stale', 'boundary', 'fresh'],
  );
  assert.equal(offers[0]?.isStale, true);
  assert.equal(offers[1]?.isStale, false);
  assert.equal(offers[2]?.isStale, false);
  assert.equal(offers.every((offer) => offer.ageMs <= OFFER_MAX_AGE_MS), true);

  const summaries = buildMobileGameSummaries(fresh, NOW);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.bestOffer?.finalPrice, 210);
  assert.equal(summaries[0]?.price?.lowestFinal, 261);
  assert.equal(summaries[0]?.offers.length, 3);
});

test('离线摘要：每日历史与四区 eShop 报价按游戏聚合', () => {
  const summaries = buildMobileGameSummaries(snapshot(), NOW);
  assert.equal(summaries.length, 2);
  const zelda = summaries.find((game) => game.slug === 'zelda');
  assert.equal(zelda?.bestOffer?.finalPrice, 268);
  assert.equal(zelda?.price?.lowestFinal, 261);
  assert.equal(zelda?.price?.lowestAt, '2026-12-25');
  assert.equal(zelda?.dailyHistory.length, 2);
  assert.deepEqual(
    zelda?.eshop.map((quote) => quote.country),
    ['EU', 'HK', 'JP', 'US'],
  );
});

test('快照同步：ETag 304 不清空本地库，瞬时失败自动重试 3 次', async () => {
  // 先写入一份快照，模拟已经同步过。
  const payload = snapshot();
  await writeSnapshotPayload(payload, 'W/"v1"', '2026-12-29T07:00:00.000Z');

  const calls: string[] = [];
  const notModifiedFetch: FetchLike = async (url, init) => {
    calls.push(String(init?.headers?.['If-None-Match'] ?? ''));
    return response(304, null, 'W/"v1"');
  };
  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc/',
    etag: 'W/"v1"',
    fetchImpl: notModifiedFetch,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.notModified, true);
  assert.equal(calls[0], 'W/"v1"');
  const state = await readSnapshotState(NOW);
  assert.equal(state.gameCount, 2, '304 之后本地快照必须保留');
  assert.equal(state.offers.length, 2);

  // 502 / 503 / 504 与网络异常都重试，第 3 次成功。
  const statuses = [503, 504, 200];
  let attempts = 0;
  const flakyFetch: FetchLike = async () => {
    const status = statuses[attempts] ?? 200;
    attempts += 1;
    return response(status, snapshot());
  };
  const retried = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: flakyFetch,
    retryDelayMs: 0,
  });
  assert.equal(retried.ok, true);
  assert.equal(attempts, 3);
  if (retried.ok && !retried.notModified) {
    assert.equal(retried.games, 2);
    assert.equal(retried.etag, null);
  }

  // 网络异常同样重试。
  let networkAttempts = 0;
  const networkFetch: FetchLike = async () => {
    networkAttempts += 1;
    if (networkAttempts < 3) throw new Error('ECONNRESET');
    return response(200, snapshot(), 'W/"v2"');
  };
  const recovered = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: networkFetch,
    retryDelayMs: 0,
  });
  assert.equal(recovered.ok, true);
  assert.equal(networkAttempts, 3);

  // 全部失败时返回中文错误。
  const failing: FetchLike = async () => response(503, null);
  const failed = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: failing,
    retryDelayMs: 0,
    attempts: 3,
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.match(failed.error, /同步失败/);

  // 非瞬时错误（404）不重试：价格接口 404 后按约定回退旧 /api/snapshot，两次 404 后放弃。
  let notFoundAttempts = 0;
  const notFound: FetchLike = async () => {
    notFoundAttempts += 1;
    return response(404, null);
  };
  const missing = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: notFound,
    retryDelayMs: 0,
  });
  assert.equal(missing.ok, false);
  assert.equal(notFoundAttempts, 2, '价格接口 404 后必须且只回退一次旧全量接口');
  assert.equal((await readSnapshotState(NOW)).gameCount, 2, '同步失败时保留旧快照');
});

test('快照同步：结构非法直接拒绝，不污染本地库', async () => {
  const invalid: FetchLike = async () => response(200, { version: 2, games: [] });
  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: invalid,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /版本不受支持/);
  assert.equal((await readSnapshotState(NOW)).payload, null);
});

// ---------------------------------------------------------------------------
// 3.1 v2 低带宽增量同步（价格 38KB + 目录按指纹按需拉取）
// ---------------------------------------------------------------------------

function v2PriceSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    exportedAt: '2026-12-29T08:00:00.000Z',
    catalogVersion: 'cat-v1',
    gameCount: 2,
    incremental: false,
    since: null,
    stats: { games: 2, observations: 1 },
    observations: [observation()],
    dailyBest: [],
    fxRates: { HKD: 0.92 },
    eshopPrices: [],
    ...overrides,
  };
}

function v2CatalogSnapshot(
  games: Game[],
  catalogVersion: string,
  exportedAt = '2026-12-29T08:00:00.000Z',
  since: string | null = null,
): Record<string, unknown> {
  return {
    version: 2,
    exportedAt,
    catalogVersion,
    incremental: since !== null,
    since,
    totalGames: games.length,
    games,
  };
}

test('快照同步 v2：首次同步拉价格 + 目录，写入 catalogVersion 与同步游标', async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) return response(200, v2PriceSnapshot(), 'W/"prices-1"');
    if (url.endsWith('/api/snapshot/catalog')) {
      return response(
        200,
        v2CatalogSnapshot(
          [makeGame('game-1', 'zelda', '塞尔达传说'), makeGame('game-2', 'mario', '超级马力欧')],
          'cat-v1',
        ),
        'W/"catalog-1"',
      );
    }
    return response(404, null);
  };

  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc/',
    fetchImpl,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok || result.notModified) return;
  assert.equal(result.games, 2);
  assert.equal(result.offers, 1);
  assert.equal(result.catalogFetched, true);
  assert.deepEqual(calls, [
    'https://cardradar.cc/api/snapshot/prices',
    'https://cardradar.cc/api/snapshot/catalog',
  ]);

  const state = await readSnapshotState(NOW);
  assert.equal(state.payload?.version, 1, '本机内部结构必须保持 version=1');
  assert.equal(state.gameCount, 2);
  assert.equal(state.offers.length, 1);
  assert.equal(state.catalogVersion, 'cat-v1');
  assert.equal(state.catalogSyncedAt, '2026-12-29T08:00:00.000Z');
  assert.equal(state.pricesSyncedAt, '2026-12-29T08:00:00.000Z');
  assert.equal(state.etag, 'W/"prices-1"');
});

test('快照同步 v2：目录指纹未变时只拉价格，绝不再请求 /api/snapshot/catalog', async () => {
  const firstFetch: FetchLike = async (url) => {
    if (url.endsWith('/api/snapshot/prices')) return response(200, v2PriceSnapshot(), 'W/"prices-1"');
    return response(
      200,
      v2CatalogSnapshot(
        [makeGame('game-1', 'zelda', '塞尔达传说'), makeGame('game-2', 'mario', '超级马力欧')],
        'cat-v1',
      ),
      'W/"catalog-1"',
    );
  };
  const first = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: firstFetch,
    retryDelayMs: 0,
  });
  assert.equal(first.ok, true);

  const calls: string[] = [];
  const secondFetch: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) {
      return response(
        200,
        v2PriceSnapshot({
          exportedAt: '2026-12-29T09:00:00.000Z',
          observations: [observation({ goodsId: 'g9', finalPrice: 250 })],
        }),
        'W/"prices-2"',
      );
    }
    // 目录接口一旦被请求就说明“零目录流量”回归失败。
    return response(500, null);
  };
  const second = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl: secondFetch,
    retryDelayMs: 0,
  });
  assert.equal(second.ok, true);
  if (!second.ok || second.notModified) return;
  assert.equal(second.catalogFetched, false);
  assert.deepEqual(calls, ['https://cardradar.cc/api/snapshot/prices']);

  const state = await readSnapshotState(NOW);
  assert.equal(state.gameCount, 2, '目录指纹一致时保留本机游戏列表');
  assert.equal(state.catalogVersion, 'cat-v1');
  assert.equal(state.catalogSyncedAt, '2026-12-29T08:00:00.000Z', '未拉目录时游标不得前移');
  assert.equal(state.pricesSyncedAt, '2026-12-29T09:00:00.000Z');
  assert.equal(state.offers[0]?.finalPrice, 250);
});

test('快照同步 v2：catalogVersion 变化时只拉增量目录并按 id 幂等合并', async () => {
  await writeSnapshotPayload(snapshot(), 'W/"prices-1"', '2026-12-29T08:00:00.000Z', {
    catalogVersion: 'cat-v1',
    catalogSyncedAt: '2026-12-28T00:00:00.000Z',
    pricesSyncedAt: '2026-12-29T08:00:00.000Z',
  });

  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) {
      return response(
        200,
        v2PriceSnapshot({
          catalogVersion: 'cat-v2',
          gameCount: 3,
          exportedAt: '2026-12-29T10:00:00.000Z',
          observations: [observation({ goodsId: 'g3', gameId: 'game-3', finalPrice: 240 })],
        }),
        'W/"prices-2"',
      );
    }
    if (url.includes('/api/snapshot/catalog?since=')) {
      return response(
        200,
        v2CatalogSnapshot(
          [
            makeGame('game-1', 'zelda', '塞尔达传说 王国之泪'),
            makeGame('game-3', 'splatoon', '斯普拉遁 3'),
          ],
          'cat-v2',
          '2026-12-29T10:00:00.000Z',
          '2026-12-28T00:00:00.000Z',
        ),
        'W/"catalog-2"',
      );
    }
    return response(500, null);
  };

  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok || result.notModified) return;
  assert.equal(result.games, 3);
  assert.deepEqual(calls, [
    'https://cardradar.cc/api/snapshot/prices',
    'https://cardradar.cc/api/snapshot/catalog?since=2026-12-28T00%3A00%3A00.000Z',
  ]);

  const state = await readSnapshotState(NOW);
  assert.deepEqual(
    state.payload?.games.map((game) => game.id),
    ['game-1', 'game-2', 'game-3'],
    '已有游戏原位保留并更新，新游戏追加',
  );
  assert.equal(state.payload?.games[0]?.titleZh, '塞尔达传说 王国之泪');
  assert.equal(state.catalogVersion, 'cat-v2');
  assert.equal(state.catalogSyncedAt, '2026-12-29T10:00:00.000Z');
});

test('快照同步：v2 价格接口 404 时无缝回退旧 /api/snapshot 全量', async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) return response(404, null);
    if (url.endsWith('/api/snapshot')) return response(200, snapshot(), 'W/"legacy-1"');
    return response(500, null);
  };

  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok || result.notModified) return;
  assert.equal(result.games, 2);
  assert.equal(result.etag, 'W/"legacy-1"');
  assert.deepEqual(calls, [
    'https://cardradar.cc/api/snapshot/prices',
    'https://cardradar.cc/api/snapshot',
  ]);

  const state = await readSnapshotState(NOW);
  assert.equal(state.gameCount, 2);
  assert.equal(state.offers.length, 2);
  assert.equal(state.catalogVersion, null, '旧接口没有目录指纹');
});

test('快照同步 v2：价格接口 304 直接返回，不动本地库也不请求目录', async () => {
  await writeSnapshotPayload(snapshot(), 'W/"prices-1"', '2026-12-29T08:00:00.000Z', {
    catalogVersion: 'cat-v1',
    catalogSyncedAt: '2026-12-29T08:00:00.000Z',
    pricesSyncedAt: '2026-12-29T08:00:00.000Z',
  });

  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return response(304, null, 'W/"prices-1"');
  };
  const result = await syncSnapshotFromCloud({
    cloudUrl: 'https://cardradar.cc',
    fetchImpl,
    retryDelayMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.notModified, true);
  assert.deepEqual(calls, ['https://cardradar.cc/api/snapshot/prices']);

  const state = await readSnapshotState(NOW);
  assert.equal(state.gameCount, 2);
  assert.equal(state.catalogVersion, 'cat-v1');
  assert.equal(state.pricesSyncedAt, '2026-12-29T08:00:00.000Z');
});

test('封面永久缓存：CoverImage 走 CacheStorage（命中零网络 / 未命中后台补齐 / 卸载释放）', () => {
  const shared = readRepoFile('apps/mobile/src/views/shared.tsx');
  assert.match(shared, /cardradar-covers-v1/, '缓存名必须固定为 cardradar-covers-v1');
  assert.match(shared, /globalThis as \{ caches\?:/, '必须通过 globalThis 探测 caches，兼容无 CacheStorage 环境');
  assert.match(shared, /cache\.match\(url\)/);
  assert.match(shared, /URL\.createObjectURL\(blob\)/);
  assert.match(shared, /cache\.put\(url, response\)/);
  assert.match(shared, /fetch\(url, \{ mode: 'cors' \}\)/);
  assert.match(shared, /if \(!cached\) void storeCoverInCache\(storage, url\)/, '未命中先直连展示，再后台补齐缓存');
  assert.match(shared, /URL\.revokeObjectURL\(objectUrl\)/, '卸载 / 换图时必须释放 object URL');
  assert.match(shared, /cancelled = true;[\s\S]{0,120}?URL\.revokeObjectURL\(objectUrl\)/);
  assert.match(shared, /src=\{cachedUrl \?\? url\}/, '命中缓存时用 blob URL 渲染，零网络请求');
});

// ---------------------------------------------------------------------------
// 4. 心愿单降价提醒与 Webhook
// ---------------------------------------------------------------------------

test('降价提醒：48h 有效最低价命中目标价，叠加券包估算价取更低者', () => {
  const wishlist: MobileWishlistItem[] = [
    { slug: 'zelda', targetPrice: 300 },
    { slug: 'mario', targetPrice: 200 },
  ];
  const games = [summary('zelda', 268, '塞尔达传说'), summary('mario', 255, '超级马力欧')];
  const hits = evaluateWishlistAlerts({ wishlist, games, wallet: null, now: NOW });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.slug, 'zelda');
  assert.equal(hits[0]?.price, 268);
  assert.equal(hits[0]?.basis, 'quote');
  assert.equal(hits[0]?.date, '2026-12-29');

  const estimated = evaluateWishlistAlerts({
    wishlist: [{ slug: 'zelda', targetPrice: 260 }],
    games,
    wallet: wallet([coupon({ amount: 20 })]),
    now: NOW,
  });
  assert.equal(estimated.length, 1);
  assert.equal(estimated[0]?.price, 248);
  assert.equal(estimated[0]?.basis, 'estimate');

  // 没有 48h 有效报价时跳过。
  const noOffer: MobileGameSummary = { ...summary('zelda', 268), bestOffer: null, offers: [] };
  assert.equal(
    evaluateWishlistAlerts({ wishlist: [{ slug: 'zelda', targetPrice: 999 }], games: [noOffer], now: NOW }).length,
    0,
  );
});

test('降价提醒：按 slug + 当日日期去重，隔天可以再次提醒', () => {
  const wishlist: MobileWishlistItem[] = [{ slug: 'zelda', targetPrice: 300 }];
  const games = [summary('zelda', 268, '塞尔达传说')];
  const existing: MobileAlertHit[] = [hit()];
  assert.equal(evaluateWishlistAlerts({ wishlist, games, existingHits: existing, now: NOW }).length, 0);

  const nextDay = new Date('2026-12-30T08:00:00.000Z');
  const again = evaluateWishlistAlerts({ wishlist, games, existingHits: existing, now: nextDay });
  assert.equal(again.length, 1);
  assert.equal(again[0]?.date, '2026-12-30');
});

test('Webhook：只允许 https 公网地址，SSRF 目标全部拦截', () => {
  const ok = validateWebhookUrl('https://api.day.app/abc/def');
  assert.deepEqual(ok, { ok: true, url: 'https://api.day.app/abc/def' });

  const rejected = [
    'http://api.day.app/abc',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://172.20.1.1/hook',
    'https://192.168.1.10/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/hook',
    'https://intranet/hook',
    'https://foo.internal/hook',
    'https://user:pass@api.day.app/hook',
    '',
  ];
  for (const url of rejected) {
    const result = validateWebhookUrl(url);
    assert.equal(result.ok, false, `${url} 应被拒绝`);
  }
});

test('Webhook：四种格式载荷脱敏且不含任何凭证字段', () => {
  const formats: MobileWebhookFormat[] = ['generic', 'bark', 'feishu', 'dingtalk'];
  for (const format of formats) {
    const payload = buildWebhookPayload(format, hit());
    const text = JSON.stringify(payload);
    assert.equal(/token|cookie|secret|password|authorization/i.test(text), false, `${format} 载荷不应含凭证`);
    assert.ok(text.includes('塞尔达传说'));
    assert.ok(text.includes('268'));
  }
  assert.equal(buildWebhookPayload('generic', hit()).event, 'wishlist_price_drop');
  const bark = buildWebhookPayload('bark', hit());
  assert.equal(bark.group, 'CardRadar');
  const feishu = buildWebhookPayload('feishu', hit()) as { msg_type: string; content: { text: string } };
  assert.equal(feishu.msg_type, 'text');
  assert.ok(feishu.content.text.includes('目标价'));
  const dingtalk = buildWebhookPayload('dingtalk', hit()) as { msgtype: string; text: { content: string } };
  assert.equal(dingtalk.msgtype, 'text');
  assert.ok(dingtalk.text.content.includes('CardRadar'));
});

test('Webhook：非法地址不发请求，合法地址只发一次脱敏 POST', async () => {
  const invalid = await sendWebhookNotification({
    url: 'http://127.0.0.1/hook',
    format: 'generic',
    hit: hit(),
    fetchImpl: async () => {
      throw new Error('不应被调用');
    },
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? '', /https/);

  let captured: { url: string; init?: { body?: string; method?: string } } | null = null;
  const sent = await sendWebhookNotification({
    url: 'https://api.day.app/abc',
    format: 'feishu',
    hit: hit(),
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200 };
    },
  });
  assert.equal(sent.ok, true);
  assert.equal(captured?.init?.method, 'POST');
  const body = JSON.parse(captured?.init?.body ?? '{}') as Record<string, unknown>;
  assert.equal(body.msg_type, 'text');
  assert.equal(/token|cookie|secret|password|authorization/i.test(JSON.stringify(body)), false);
});

// ---------------------------------------------------------------------------
// 5. JSON 备份
// ---------------------------------------------------------------------------

test('备份：往返导入导出保留收藏柜 / 心愿单 / 券包', async () => {
  await writeCollection([
    {
      id: 'zelda:ns1',
      slug: 'zelda',
      purchasePrice: 268,
      purchaseDate: '2026-12-01',
      region: 'HK',
      cardType: 'ns1',
      status: 'playing',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ]);
  await writeWishlist([{ slug: 'zelda', targetPrice: 250, note: '等百亿补贴' }]);
  await writeWallet(
    wallet([
      coupon({
        id: 'platform_subsidy:coupon_center:abc',
        type: 'platform_subsidy',
        title: '百亿消费券',
        amount: 50,
        threshold: 300,
      }),
    ]),
  );

  const backup = await exportSanitizedBackup(NOW);
  assert.equal(backup.version, 1);
  assert.equal(backup.exportedAt, NOW.toISOString());
  assert.equal(backup.collection.length, 1);
  assert.equal(backup.wishlist.length, 1);
  assert.equal(backup.wallet?.items.length, 1);

  await clearMobileStorage();
  const result = await importSanitizedBackup(JSON.parse(serializeBackup(backup)));
  assert.deepEqual(result, { collection: 1, wishlist: 1, wallet: true });
  assert.equal((await readCollection())[0]?.slug, 'zelda');
  assert.equal((await readWishlist())[0]?.targetPrice, 250);
  assert.equal((await readWallet())?.items[0]?.amount, 50);
});

test('备份：递归剥离 token / cookie / secret / password / authorization', async () => {
  const raw = {
    version: 1,
    exportedAt: NOW.toISOString(),
    collection: [
      { slug: 'mario', purchasePrice: 255, cardType: 'ns1', status: 'backlog', authorization: 'Bearer x', cookie: 'a=1' },
    ],
    wishlist: [{ slug: 'mario', targetPrice: 200, secret: 'x' }],
    wallet: {
      accountLabel: 'pdd***01',
      updatedAt: NOW.toISOString(),
      token: 't',
      items: [coupon({ title: '大促通用券', password: 'p' }) as unknown as MobileCouponItem],
    },
  };
  await importSanitizedBackup(raw);
  const backup = await exportSanitizedBackup(NOW);
  const text = JSON.stringify(backup);
  assert.equal(/token|cookie|secret|password|authorization/i.test(text), false);
  assert.equal((await readCollection()).length, 1);
  assert.equal((await readWallet())?.accountLabel, 'pdd***01');

  const nested = stripSensitiveFields({ a: [{ token: 'x', keep: 1 }], authorization: 'y', b: { secret: 'z', ok: true } });
  assert.deepEqual(nested, { a: [{ keep: 1 }], b: { ok: true } });
});

test('备份：结构非法时抛出中文错误且不写入本机数据', async () => {
  await assert.rejects(() => importSanitizedBackup({ version: 2 }), /版本不受支持/);
  await assert.rejects(() => importSanitizedBackup('not json'), /不是合法 JSON/);
  await assert.rejects(() => importSanitizedBackup({ version: 1, wishlist: 'oops' }), /wishlist 不是数组/);
  assert.equal((await readWishlist()).length, 0);
  assert.equal((await readCollection()).length, 0);
});

test('本机数据：默认提醒配置与领券日志可读写', async () => {
  const defaults = await readAlertConfig();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.webhookFormat, 'generic');
  assert.equal(defaults.webhookUrl, '');

  const logs = await readClaimLogs();
  assert.deepEqual(logs, []);
});

// ---------------------------------------------------------------------------
// 6. APK 更新检查
// ---------------------------------------------------------------------------

function releaseManifest(version: string, withApk = true): Record<string, unknown> {
  return {
    version,
    tag: `v${version}`,
    channel: 'stable',
    publishedAt: '2026-12-28T00:00:00.000Z',
    notes: ['离线查价', '心愿单提醒'],
    releaseUrl: `https://github.com/alei37/cardradar-client/releases/tag/v${version}`,
    assets: withApk
      ? [
          {
            platform: MOBILE_APK_ASSET_PLATFORM,
            filename: `cardradar-${version}.apk`,
            url: `https://github.com/alei37/cardradar-client/releases/download/v${version}/cardradar-${version}.apk`,
            mirrorUrl: `https://cardradar.cc/dl/cardradar-${version}.apk`,
            sha256: 'a'.repeat(64),
            size: 12_345_678,
          },
          {
            platform: 'installer-windows-x64',
            filename: `cardradar-${version}.zip`,
            url: `https://github.com/alei37/cardradar-client/releases/download/v${version}/cardradar-${version}.zip`,
            sha256: 'b'.repeat(64),
            size: 45_000_000,
          },
        ]
      : [],
  };
}

test('更新检查：发现新版本时优先国内镜像，并只认 APK 产物', async () => {
  const result = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => response(200, { available: true, channel: 'stable', manifest: releaseManifest('0.2.0') }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.updateAvailable, true);
  assert.equal(result.latestVersion, '0.2.0');
  assert.equal(result.filename, 'cardradar-0.2.0.apk');
  assert.equal(result.downloadUrl, 'https://cardradar.cc/dl/cardradar-0.2.0.apk');
  assert.equal(result.mirrorPreferred, true);
  assert.equal(result.size, 12_345_678);

  const sameVersion = await checkMobileUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () => response(200, releaseManifest('0.2.0')),
  });
  assert.equal(sameVersion.ok, true);
  if (sameVersion.ok) assert.equal(sameVersion.updateAvailable, false);
});

test('更新检查：云端失败回退开源仓库，两个来源都失败才报错', async () => {
  const calls: string[] = [];
  const fallback = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('cardradar.cc')) throw new Error('ECONNREFUSED');
      return response(200, releaseManifest('0.3.0'));
    },
  });
  assert.equal(fallback.ok, true);
  assert.equal(calls.length, 2);
  if (fallback.ok) {
    assert.match(fallback.checkedFrom, /github\.com/);
    assert.equal(fallback.updateAvailable, true);
  }

  const noApk = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => response(200, releaseManifest('0.3.0', false)),
  });
  assert.equal(noApk.ok, false);

  const allFailed = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(allFailed.ok, false);
  if (!allFailed.ok) assert.match(allFailed.error, /检查更新失败/);
});

test('更新检查：清单归一化拒绝非法版本与缺失 APK', () => {
  assert.equal(normalizeMobileReleaseManifest({ version: 'not-semver', assets: [] }), null);
  const manifest = normalizeMobileReleaseManifest(releaseManifest('0.2.0'));
  assert.equal(manifest?.assets.length, 2);
  assert.equal(manifest?.assets[0]?.platform, MOBILE_APK_ASSET_PLATFORM);
});

test('更新检查：APK 资产地址只接受 https，明文 http 产物与镜像都被丢弃', async () => {
  const httpApk = releaseManifest('0.2.0');
  const httpAssets = httpApk.assets as Array<Record<string, unknown>>;
  httpAssets[0] = {
    ...httpAssets[0],
    url: 'http://github.com/alei37/cardradar-client/releases/download/v0.2.0/cardradar-0.2.0.apk',
  };
  assert.equal(normalizeMobileReleaseManifest(httpApk)?.assets.length, 1, 'http APK 产物必须被丢弃');

  const rejected = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => response(200, httpApk),
  });
  assert.equal(rejected.ok, false, '只剩明文 http APK 时不能返回可下载更新');

  const httpMirror = releaseManifest('0.2.0');
  const mirrorAssets = httpMirror.assets as Array<Record<string, unknown>>;
  mirrorAssets[0] = {
    ...mirrorAssets[0],
    mirrorUrl: 'http://cardradar.cc/dl/cardradar-0.2.0.apk',
  };
  const normalized = normalizeMobileReleaseManifest(httpMirror);
  assert.equal(normalized?.assets[0]?.mirrorUrl, undefined, 'http 镜像地址必须忽略');
  assert.equal(normalized?.assets[0]?.url.startsWith('https://'), true);
});

test('更新检查：镜像与原始地址分离为 downloadUrl / fallbackUrl，无镜像时 fallbackUrl 缺省', async () => {
  const mirrored = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => response(200, releaseManifest('0.2.0')),
  });
  assert.equal(mirrored.ok, true);
  if (!mirrored.ok) return;
  assert.equal(mirrored.downloadUrl, 'https://cardradar.cc/dl/cardradar-0.2.0.apk');
  assert.equal(
    mirrored.fallbackUrl,
    'https://github.com/alei37/cardradar-client/releases/download/v0.2.0/cardradar-0.2.0.apk',
  );
  assert.equal(mirrored.mirrorPreferred, true);

  const noMirrorManifest = releaseManifest('0.2.0');
  const noMirrorAssets = noMirrorManifest.assets as Array<Record<string, unknown>>;
  noMirrorAssets[0] = { ...noMirrorAssets[0] };
  delete noMirrorAssets[0].mirrorUrl;
  const noMirror = await checkMobileUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => response(200, noMirrorManifest),
  });
  assert.equal(noMirror.ok, true);
  if (!noMirror.ok) return;
  assert.equal(noMirror.fallbackUrl, undefined);
  assert.equal(
    noMirror.downloadUrl,
    'https://github.com/alei37/cardradar-client/releases/download/v0.2.0/cardradar-0.2.0.apk',
  );
  assert.equal(noMirror.mirrorPreferred, false);
});

// ---------------------------------------------------------------------------
// 7. Android 跨层契约回归（只做静态契约断言，不启动 Gradle / 设备）
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

function nativeSource(name: string): string {
  return readRepoFile(`apps/mobile/android/app/src/main/java/cc/cardradar/mobile/${name}`);
}

test('原生契约：PddCouponActivity 的入口映射与百亿补贴 / 签到 URL 不回退', () => {
  const activity = nativeSource('PddCouponActivity.kt');
  assert.match(activity, /"login" -> "login" to URL_LOGIN/, '传 "login" 必须直达登录页');
  assert.match(activity, /URL_SUBSIDY = "https:\/\/mobile\.yangkeduo\.com\/brand_activity_subsidy\.html"/);
  assert.match(
    activity,
    /URL_CHECKIN =\s*"https:\/\/mobile\.yangkeduo\.com\/havana_mianfei_packet\.html\?_pdd_fs=1&_pdd_tc=676666&_pdd_sbs=1"/,
  );
  assert.match(
    activity,
    /URL_COUPON_CENTER =\s*"https:\/\/mobile\.yangkeduo\.com\/psnl_coupon_center\.html\?scene_group=10&source=18"/,
  );
  assert.match(activity, /URL_LOGIN = "https:\/\/mobile\.yangkeduo\.com\/login\.html"/);
  // 入口映射必须覆盖 "login"，否则会误落后到领券中心。
  assert.match(activity, /"personal_center" -> "login" to URL_LOGIN/);
});

test('原生契约：超级满减入口直达、4 入口巡航与 autoSweep 透传完全对齐', () => {
  const activity = nativeSource('PddCouponActivity.kt');
  assert.match(activity, /EXTRA_AUTO_SWEEP = "autoSweep"/);
  assert.match(
    activity,
    /URL_EGG_SMASH =\s*"https:\/\/mobile\.yangkeduo\.com\/attendance\.html\?type=1&id=192070&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1"/,
  );
  assert.match(activity, /"egg_smash_page" -> "egg_smash_page" to URL_EGG_SMASH/);
  assert.match(activity, /MAX_SWEEP_PER_PAGE = 12/);
  assert.match(activity, /SWEEP_INTERVAL_MS = 1800L/);
  assert.match(activity, /PAGE_RENDER_WAIT_MS = 1200L/);
  assert.match(activity, /CRUISE_ENTRIES = listOf\([\s\S]*?"brand_subsidy_activity"[\s\S]*?"coupon_center"[\s\S]*?"checkin_page"[\s\S]*?"egg_smash_page"[\s\S]*?\)/);
  assert.match(activity, /data-cardradar-tried/);
  assert.match(activity, /cardradarCardText/);
  assert.match(activity, /系统繁忙/);

  const plugin = nativeSource('PddWebViewPlugin.kt');
  assert.match(plugin, /call\.getBoolean\("autoSweep", false\) \?: false/);
  assert.match(plugin, /putExtra\(PddCouponActivity\.EXTRA_AUTO_SWEEP, autoSweep\)/);

  const bridge = readRepoFile('apps/mobile/src/bridge/native.ts');
  assert.match(bridge, /export interface OpenCouponBrowserOptions \{[\s\S]*?autoSweep\?: boolean;[\s\S]*?\}/);
  assert.match(bridge, /openCouponBrowser\(options\?: \{ entry\?: string; autoSweep\?: boolean \}\)/);
  assert.match(bridge, /options\?\.autoSweep === true/);
  assert.match(bridge, /payload\.autoSweep = true/);

  const view = readRepoFile('apps/mobile/src/views/CouponsView.tsx');
  assert.match(view, /handleEntry\('brand_subsidy_activity', \{ autoSweep: true \}\)/);
  assert.match(view, /entry: 'egg_smash_page'/);
  assert.match(view, /label: '超级满减 \/ 互动红包'/);
  assert.match(view, /openCouponBrowser\(entry, options\)/);
});

test('原生契约：省钱月卡加入 URL 级硬护栏，现网免费入口全部 HTTPS 白名单', () => {
  const activity = nativeSource('PddCouponActivity.kt');
  assert.match(activity, /BLOCKED_PATH_FRAGMENTS = listOf\([\s\S]*?"\/hub_monthly_card"[\s\S]*?\)/);
  for (const fragment of ['/monthly_card', '/deposit', '/order_checkout', '/pay', '/cashier', '/confirm_order']) {
    assert.match(activity, new RegExp(`"${fragment}"`), `${fragment} 必须在拦截清单里`);
  }
  // 免费入口只允许官方移动端 HTTPS 页面。
  for (const url of [
    'https://mobile.yangkeduo.com/brand_activity_subsidy.html',
    'https://mobile.yangkeduo.com/psnl_coupon_center.html?scene_group=10&source=18',
    'https://mobile.yangkeduo.com/havana_mianfei_packet.html?_pdd_fs=1&_pdd_tc=676666&_pdd_sbs=1',
    'https://mobile.yangkeduo.com/attendance.html?type=1&id=192070&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1',
  ]) {
    assert.equal(activity.includes(url), true, `${url} 必须出现在原生入口契约里`);
  }
});

test('平板契约：Manifest 全尺寸可调整，CSS 有 600 / 1024 断点与侧边栏、双栏布局', () => {
  const manifest = readRepoFile('apps/mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:resizeableActivity="true"/);
  assert.match(manifest, /<supports-screens[\s\S]*?android:xlargeScreens="true"/);
  assert.match(manifest, /android:anyDensity="true"/);
  assert.equal(/screenOrientation="portrait"/.test(manifest), false, '平板不能被锁死竖屏');

  const css = readRepoFile('apps/mobile/src/styles/mobile.css');
  // Android 官方平板标准是 sw600dp：断点必须对齐 600px，640dp 的小米平板竖屏才能进双列。
  assert.match(css, /@media \(min-width: 600px\)/);
  assert.equal(/@media \(min-width: 720px\)/.test(css), false, '平板竖屏断点已下调至 600px，不能残留 720px');
  assert.match(css, /@media \(min-width: 1024px\)/);
  assert.match(css, /\.sidebar \{/);
  assert.match(css, /grid-template-columns: repeat\(auto-fill, minmax\(310px, 1fr\)\)/);
  assert.match(css, /\.coupons-layout[\s\S]*?grid-template-columns: minmax\(0, 1\.1fr\) minmax\(340px, 0\.9fr\)/);
  assert.match(css, /align-items: center;[\s\S]*?max-height: 86vh/);
  assert.equal(/linear-gradient|backdrop-filter|box-shadow: 0 0 40px/.test(css), false);

  const app = readRepoFile('apps/mobile/src/App.tsx');
  assert.match(app, /className="app-shell"/);
  assert.match(app, /className="sidebar"/);

  const couponsView = readRepoFile('apps/mobile/src/views/CouponsView.tsx');
  assert.match(couponsView, /className="coupons-layout"/);
  const wishlistView = readRepoFile('apps/mobile/src/views/WishlistView.tsx');
  assert.match(wishlistView, /className="wishlist-layout"/);
});

test('领券页契约：未登录先引导登录，退出按钮只在已登录时出现', () => {
  const view = readRepoFile('apps/mobile/src/views/CouponsView.tsx');
  assert.match(view, /const loggedIn = session\?\.state === 'LOGGED_IN';/);

  // 顶部会话行：未登录时是红色的「去登录」主按钮，不再显示退出图标。
  assert.match(view, /className="button button-primary session-action"/);
  assert.match(view, /className="button button-primary session-action"[\s\S]{0,200}?'去登录'/);
  assert.match(view, /'打开中…' : '去登录'/);
  assert.match(view, /disabled=\{busyEntry !== null\}[\s\S]{0,120}?onClick=\{\(\) => void handleEntry\('personal_center'\)\}/);

  const sessionRow = view.slice(
    view.indexOf('className="session-row"'),
    view.indexOf('className="safety-list"'),
  );
  assert.ok(sessionRow.length > 0, '必须能取到顶部会话行代码块');
  assert.match(sessionRow, /\{native && !loggedIn \? \(/, '未登录分支必须存在');
  assert.match(sessionRow, /\{native && loggedIn \? \(/, '退出按钮必须挂在 loggedIn 上');
  assert.equal(/native \? \(/.test(sessionRow), false, '顶部会话行不能无条件渲染退出按钮');

  // 领券入口主按钮：未登录先登录，已登录 / 非原生预览才谈一键巡航。
  assert.match(view, /'先登录拼多多账号'/);
  assert.match(view, /登录拼多多后，即可一键依次巡航百亿补贴 → 领券中心 → 每日签到 → 超级满减/);
  assert.match(view, /void handleEntry\('brand_subsidy_activity', \{ autoSweep: true \}\)/);
  assert.equal(/砸金蛋/.test(view), false, '文案统一为「超级满减」，不能残留砸金蛋');

  const css = readRepoFile('apps/mobile/src/styles/mobile.css');
  assert.match(css, /\.session-action \{[\s\S]{0,240}?white-space: nowrap;/);
  assert.match(css, /\.session-action \{[\s\S]{0,240}?min-height: 36px;/);
});

test('原生契约：PddCouponActivity 平板横屏左右分栏与 onConfigurationChanged 重建外层', () => {
  const activity = nativeSource('PddCouponActivity.kt');
  assert.match(activity, /TABLET_MIN_WIDTH_DP = 600/, '平板断点必须对齐 sw600dp');
  assert.match(activity, /screenWidthDp >= TABLET_MIN_WIDTH_DP/);
  assert.match(activity, /Configuration\.ORIENTATION_LANDSCAPE/);
  assert.match(activity, /override fun onConfigurationChanged\(newConfig: Configuration\)/);
  assert.match(activity, /buildWebColumn\(\)/);
  assert.match(activity, /buildControlColumn\(\)/);
  assert.match(activity, /LinearLayout\.LayoutParams\(dp\(300\), ViewGroup\.LayoutParams\.MATCH_PARENT\)/);
  assert.match(activity, /dp\(500\)/);

  // 登录页跳走且 Cookie 生效后，只提示一次，避免重复弹 toast 打断操作。
  assert.match(activity, /private var loginNotified = false/);
  assert.match(activity, /currentEntry == "login"[\s\S]{0,220}?!loginNotified[\s\S]{0,220}?!url\.contains\("login\.html"\)/);
  assert.match(activity, /loginNotified = true/);
  assert.match(activity, /PddWebViewPlugin\.readSession\(\)\.loggedIn/);
  assert.equal(/砸金蛋/.test(activity.replace(/CARDRADAR_SAFE_PHRASES[^\n]*/, '')), false);
});

test('原生契约：AndroidManifest 关闭备份并禁止明文流量', () => {
  const manifest = readRepoFile('apps/mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:allowBackup="false"/);
  assert.equal(/android:allowBackup="true"/.test(manifest), false);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
});

test('原生契约：AppUpdaterBridge 安装权限、缓存目录、主线程注册与下载安装约束齐全', () => {
  const manifest = readRepoFile('apps/mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /<uses-permission android:name="android\.permission\.REQUEST_INSTALL_PACKAGES" \/>/);

  const filePaths = readRepoFile('apps/mobile/android/app/src/main/res/xml/file_paths.xml');
  assert.match(filePaths, /<external-path name="my_images" path="\." \/>/);
  assert.match(filePaths, /<cache-path name="my_cache_images" path="\." \/>/);
  assert.match(filePaths, /<cache-path name="apk_updates" path="updates\/" \/>/);

  const activity = nativeSource('MainActivity.kt');
  assert.match(
    activity,
    /registerPlugin\(AppUpdaterPlugin::class\.java\)\s*\n\s*super\.onCreate\(savedInstanceState\)/,
    'AppUpdaterPlugin 必须在 super.onCreate 之前注册',
  );

  const plugin = nativeSource('AppUpdaterPlugin.kt');
  assert.match(plugin, /@CapacitorPlugin\(name = "AppUpdaterBridge"\)/);
  assert.match(plugin, /Executors\.newSingleThreadExecutor\(\)/);
  assert.match(plugin, /AtomicBoolean\(false\)/);
  assert.match(plugin, /handleOnDestroy\(\)[\s\S]{0,80}?downloadExecutor\.shutdown\(\)/);
  assert.match(plugin, /EVENT_PROGRESS = "updateProgress"/);
  assert.match(plugin, /notifyListeners\(EVENT_PROGRESS, payload\)/);
  assert.match(plugin, /context\.packageManager\.canRequestPackageInstalls\(\)/);
  assert.match(plugin, /MAX_APK_BYTES = 80L \* 1024L \* 1024L/);
  assert.match(plugin, /MAX_REDIRECTS = 4/);
  assert.match(plugin, /REDIRECT_CODES = setOf\(301, 302, 303, 307, 308\)/);
  assert.match(plugin, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(plugin, /\$\{target\.name\}\.part/);
  assert.match(plugin, /Settings\.ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
  assert.match(plugin, /FileProvider\.getUriForFile\(/);
  assert.match(plugin, /"application\/vnd\.android\.package-archive"/);
  assert.match(plugin, /payload\.put\("status", "permission_required"\)/);
  assert.match(plugin, /payload\.put\("status", "installer_launched"\)/);
  assert.match(plugin, /runOnUiThread \{ notifyListeners/, '进度与安装器回调必须切回主线程');
});

test('原生契约：PriceWatchWorker / PriceWatchPlugin 默认云端地址与 SSRF 校验不回退', () => {
  const worker = nativeSource('PriceWatchWorker.kt');
  assert.match(worker, /const val DEFAULT_CLOUD_URL = "https:\/\/cardradar\.cc"/);
  assert.match(worker, /configuredCloudUrl\.ifEmpty \{ DEFAULT_CLOUD_URL \}/);
  assert.match(worker, /if \(!isSafeWebhookUrl\(cloudUrl\)\)/);

  const plugin = nativeSource('PriceWatchPlugin.kt');
  const validated = plugin.match(/PriceWatchWorker\.isSafeWebhookUrl\(cloudUrl\)/g) ?? [];
  assert.ok(validated.length >= 2, 'syncWatchConfig 与 runCheckNow 都要校验 cloudUrl');
  assert.match(plugin, /KEY_CLOUD_URL, cloudUrl/);
});

test('原生契约：PriceWatchWorker 优先低带宽价格接口、缓存目录指纹并 404 回退旧快照', () => {
  const worker = nativeSource('PriceWatchWorker.kt');
  // 接口路径与轻索引缓存键
  assert.match(worker, /PRICE_SNAPSHOT_PATH = "\/api\/snapshot\/prices"/);
  assert.match(worker, /CATALOG_SNAPSHOT_PATH = "\/api\/snapshot\/catalog"/);
  assert.match(worker, /const val KEY_CATALOG_VERSION = "catalogVersion"/);
  assert.match(worker, /const val KEY_CATALOG_INDEX = "catalogIndex"/);
  assert.match(worker, /GameRef\(val slug: String, val titleZh: String\)/, '轻索引只存 slug / titleZh');

  // 后台盯价先拉 38KB 价格快照；目录只在指纹变化或本机无索引时拉一次
  assert.match(worker, /fetchJson\(priceSnapshotEndpoint\(cloudUrl\), etag\)/);
  assert.match(worker, /bodyCatalogVersion != index\.version/);
  assert.match(worker, /catalogSnapshotEndpoint\(cloudUrl, since\)/);
  assert.match(worker, /mergeCatalogIndex\(cached, catalogGames\)/, '增量目录必须按 id 幂等合并');

  // 老服务端 404 时无缝回退旧 /api/snapshot
  assert.match(worker, /HTTP_NOT_FOUND\)[\s\S]{0,400}?fetchJson\(snapshotEndpoint\(cloudUrl\), etag\)/);

  // 安全契约不回退
  assert.match(worker, /MAX_REDIRECTS = 3/);
  assert.match(worker, /isSafeWebhookUrl\(nextUrl\)/);
  assert.match(worker, /private fun fetchJson\(endpoint: String, etag: String\?\)/);
});

test('跨层契约：PddWebView 结果字段与 CouponsView 消费方式不回退', () => {
  const bridge = readRepoFile('apps/mobile/src/bridge/native.ts');
  assert.match(bridge, /export const DEFAULT_CLOUD_URL = 'https:\/\/cardradar\.cc'/);
  assert.match(bridge, /rawCouponCards\?: string\[\]/);
  assert.match(bridge, /claimResults\?: NativeCouponClaimResult\[\]/);
  assert.match(bridge, /needVerify\?: boolean/);
  assert.match(bridge, /verifyReason\?: string \| null/);
  assert.match(bridge, /loggedIn\?: boolean/);
  assert.match(bridge, /accountLabel\?: string \| null/);
  assert.match(bridge, /cloudUrl\?: string/);
  assert.match(bridge, /wishlist\?: ReadonlyArray<NativeWishlistEntry>/);
  assert.match(bridge, /etag\?: string \| null/);
  assert.match(bridge, /cloudUrl,\s*\n\s*wishlist,\s*\n\s*etag,/, 'syncWatchConfig 必须透传 cloudUrl / wishlist / etag');
  assert.match(bridge, /runCheckNow\(\{ cloudUrl, wishlist \}\)/);

  const view = readRepoFile('apps/mobile/src/views/CouponsView.tsx');
  assert.match(view, /readCouponTexts\(result\.rawCouponCards \?\? runtime\.coupons\)/);
  assert.match(view, /parseCouponCardsFromText\(couponTexts, entry\)/);
  assert.match(view, /result\.claimResults/);
  assert.match(view, /result\.needVerify === true/);
  assert.match(view, /state: 'NEED_VERIFY'/, 'needVerify 时必须把页面会话状态切到 NEED_VERIFY');
  assert.match(view, /appendClaimLog\(log\)/);
  assert.match(view, /'no_coupon_found'/);

  const app = readRepoFile('apps/mobile/src/App.tsx');
  assert.match(app, /syncPriceWatchConfig\(alertConfig, \{\s*\n\s*cloudUrl: DEFAULT_CLOUD_URL,\s*\n\s*wishlist,\s*\n\s*etag,/, 'App 必须注入云端地址 / 心愿单 / ETag');

  const wishlistView = readRepoFile('apps/mobile/src/views/WishlistView.tsx');
  assert.match(wishlistView, /runPriceWatchCheckNow\(\{ cloudUrl: DEFAULT_CLOUD_URL, wishlist \}\)/);
});

// ---------------------------------------------------------------------------
// 8. 四路 Code Review 修复回归
// ---------------------------------------------------------------------------

test('版本号：移动端 package.json 与根版本一致，APP_VERSION 由 Vite define 注入', () => {
  const rootPkg = JSON.parse(readRepoFile('package.json')) as { version?: string };
  const mobilePkg = JSON.parse(readRepoFile('apps/mobile/package.json')) as { version?: string };
  assert.equal(mobilePkg.version, rootPkg.version, '移动端与根 package.json 版本必须一致');
  assert.match(mobilePkg.version ?? '', /^\d+\.\d+\.\d+/);

  const shared = readRepoFile('apps/mobile/src/views/shared.tsx');
  assert.match(shared, /__CARDRADAR_APP_VERSION__/);
  assert.equal(
    /export const APP_VERSION = ['"]\d+\.\d+\.\d+['"]/.test(shared),
    false,
    'APP_VERSION 不能写死字面量',
  );

  const viteConfig = readRepoFile('apps/mobile/vite.config.ts');
  assert.match(viteConfig, /__CARDRADAR_APP_VERSION__:\s*JSON\.stringify\(/);
  assert.match(viteConfig, /package\.json/);

  const dts = readRepoFile('apps/mobile/src/vite-env.d.ts');
  assert.match(dts, /declare const __CARDRADAR_APP_VERSION__: string \| undefined;/);
});

test('安全脚本：注入脚本不使用 ES2018 后行断言，老 WebView 可执行且验证码判定不回退', () => {
  const scripts = [buildVerifyCheckScript(), buildScanCouponsScript(), buildClaimOneFreeCouponScript()];
  for (const script of scripts) {
    assert.equal(/\(\?<[=!]/.test(script), false, '注入脚本不能含后行断言，否则老 WebView 直接 SyntaxError');
  }
  const activity = nativeSource('PddCouponActivity.kt');
  assert.equal(/\(\?<[=!]/.test(activity), false, 'Kotlin 注入脚本不能含后行断言');
  assert.match(activity, /cardradarIsCaptchaText/);
  assert.match(activity, /验证码登录/);
  assert.equal(
    /\(\?<[=!]/.test(readRepoFile('apps/mobile/src/core/pdd-guardrails.ts')),
    false,
    '护栏模块源码也不应残留后行断言',
  );

  // 正常短信登录按钮文案不误报，真实图形 / 安全验证码仍然熔断。
  assert.equal(isCaptchaText('发送验证码'), false);
  assert.equal(isCaptchaText('获取验证码'), false);
  assert.equal(isCaptchaText('重发验证码'), false);
  assert.equal(isCaptchaText('短信验证码'), false);
  assert.equal(isCaptchaText('语音验证码'), false);
  assert.equal(isCaptchaText('手机验证码'), false);
  assert.equal(isCaptchaText('验证码登录'), false);
  assert.equal(isCaptchaText('请输入验证码'), true);
  assert.equal(isCaptchaText('请输入图形验证码'), true);
  assert.equal(isCaptchaText('请完成验证'), true);

  installFakePage(fakeDoc('短信登录\n发送验证码\n获取验证码\n验证码登录'));
  assert.deepEqual(JSON.parse(String(runScript(buildVerifyCheckScript()))), {
    needVerify: false,
    reason: null,
  });
  installFakePage(fakeDoc('请输入验证码'));
  assert.deepEqual(JSON.parse(String(runScript(buildVerifyCheckScript()))), {
    needVerify: true,
    reason: 'captcha',
  });
});

test('离线摘要：脏快照字段强制归一化（含 cardTypes / media / releaseDate），单条坏数据不崩白屏', () => {
  const dirty = snapshot({
    games: [
      {
        id: 'dirty-1',
        slug: { bad: true },
        titleZh: 123,
        titleOriginal: null,
        platform: 'windows',
        cardType: 'unknown_card',
        cardTypes: 'ns1',
        media: 'not-an-object',
        releaseDate: 20250605,
      },
      {
        id: 'dirty-2',
        slug: 'ok',
        titleZh: null,
        titleOriginal: 'Original Title',
        platform: 'switch2',
        cardType: 'ns2_full',
        cardTypes: ['ns2_full', 42, 'bogus', 'ns2_full'],
        media: { coverSmall: 999, cover: 'https://cardradar.cc/media/ok.webp' },
        releaseDate: '2025-06-05',
      },
    ] as unknown as Game[],
  });
  const summaries = buildMobileGameSummaries(dirty, NOW);
  assert.equal(summaries.length, 2);
  for (const item of summaries) {
    assert.equal(typeof item.slug, 'string');
    assert.equal(typeof item.titleZh, 'string');
    assert.equal(typeof item.titleOriginal, 'string');
    assert.equal(typeof item.platform, 'string');
    assert.ok(Array.isArray(item.cardTypes));
  }
  assert.equal(summaries[0]?.slug, '');
  assert.equal(summaries[0]?.titleZh, '');
  assert.equal(summaries[0]?.platform, 'switch');
  assert.equal(summaries[0]?.cardType, null);
  assert.deepEqual(summaries[0]?.cardTypes, ['ns1']);
  assert.equal(summaries[0]?.cover, null);
  assert.equal(summaries[0]?.releaseDate, null);
  assert.equal(summaries[1]?.titleZh, 'Original Title');
  assert.equal(summaries[1]?.platform, 'switch2');
  assert.equal(summaries[1]?.cardType, 'ns2_full');
  assert.deepEqual(summaries[1]?.cardTypes, ['ns2_full']);
  assert.equal(summaries[1]?.cover, 'https://cardradar.cc/media/ok.webp');
  assert.equal(summaries[1]?.releaseDate, '2025-06-05');
});

test('IndexedDB：首次打开失败不永久锁死，下一次可重试成功；失败时暴露内存回退状态', async () => {
  let openCount = 0;
  const factory = {
    open: () => {
      openCount += 1;
      const request: {
        result?: unknown;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
        onblocked?: () => void;
      } = {};
      if (openCount === 1) {
        setTimeout(() => request.onerror?.(), 0);
        return request;
      }
      request.result = {
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const getRequest: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
              setTimeout(() => getRequest.onsuccess?.(), 0);
              return getRequest;
            },
          }),
        }),
      };
      setTimeout(() => request.onsuccess?.(), 0);
      return request;
    },
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = factory;
  try {
    await readSnapshotState(NOW);
    assert.equal(isUsingMemoryFallback(), true, '第一次打开失败应回退内存');
    await readSnapshotState(NOW);
    assert.equal(openCount, 2, '失败后必须允许重新打开 IndexedDB');
    assert.equal(isUsingMemoryFallback(), false, '重试成功后不应继续标记内存回退');
  } finally {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
});

test('原生契约：Release 前校验前端资源，移除多余权限与错误包名模板测试', () => {
  const gradle = readRepoFile('apps/mobile/android/app/build.gradle');
  assert.match(gradle, /tasks\.register\('verifyReleaseWebAssets'\)/);
  assert.match(gradle, /src\/main\/assets\/public\/index\.html/);
  assert.match(gradle, /缺少前端资源 assets\/public\/index\.html，请先执行 pnpm build && npx cap sync android/);
  assert.match(gradle, /preReleaseBuild/);
  assert.match(gradle, /mergeReleaseAssets/);
  assert.match(gradle, /dependsOn 'verifyReleaseWebAssets'/);

  const manifest = readRepoFile('apps/mobile/android/app/src/main/AndroidManifest.xml');
  assert.equal(manifest.includes('RECEIVE_BOOT_COMPLETED'), false);

  assert.equal(
    fs.existsSync(
      path.join(REPO_ROOT, 'apps/mobile/android/app/src/test/java/com/getcapacitor/myapp/ExampleUnitTest.java'),
    ),
    false,
    '错误包名的 Capacitor 模板单测必须删除',
  );
  assert.equal(
    fs.existsSync(
      path.join(
        REPO_ROOT,
        'apps/mobile/android/app/src/androidTest/java/com/getcapacitor/myapp/ExampleInstrumentedTest.java',
      ),
    ),
    false,
    '错误包名的 Capacitor 模板仪器测试必须删除',
  );
});

test('原生契约：PriceWatchPlugin 后台线程校验、默认关闭、原生 testWebhook 与哨兵时间过滤', () => {
  const plugin = nativeSource('PriceWatchPlugin.kt');
  assert.match(plugin, /call\.getBoolean\("enabled", false\) \?: false/);
  assert.match(plugin, /@PluginMethod\s*\n\s*fun testWebhook\(call: PluginCall\)/);
  assert.match(plugin, /workerExecutor\.execute/);
  assert.match(plugin, /PriceWatchWorker\.sendTestWebhook\(/);
  assert.match(plugin, /next in 1L until Long\.MAX_VALUE/);
  assert.match(plugin, /PriceWatchWorker\.runCheck\(appContext, manual = true\)/);
  assert.equal(/next > 0L/.test(plugin), false, '必须过滤 WorkManager Long.MAX_VALUE 哨兵');

  const worker = nativeSource('PriceWatchWorker.kt');
  assert.match(worker, /fun runCheck\(context: Context, manual: Boolean = false\): Outcome/);
  assert.match(worker, /if \(!manual && !preferences\.getBoolean\(KEY_ENABLED, false\)\)/);
  assert.match(worker, /endsWith\(SNAPSHOT_PATH\)/);
  assert.match(worker, /fun sendTestWebhook\(context: Context, format: String, url: String\): Pair<Boolean, String>/);
  assert.match(worker, /MAX_REDIRECTS = 3/);
  assert.match(worker, /307/);
  assert.match(worker, /308/);
  assert.match(worker, /isSafeWebhookUrl\(nextUrl\)/);
});

test('原生契约：领券注入脚本 fail-closed、延迟复查生命周期守卫、WebView 销毁前先解绑', () => {
  const activity = nativeSource('PddCouponActivity.kt');
  assert.match(activity, /val detect = parseJsonObject\(raw\)/);
  assert.match(activity, /if \(detect == null\)/);
  assert.match(activity, /markNeedVerify\("unknown"\)/);
  assert.match(activity, /if \(isFinishing \|\| isDestroyed\) return/);
  assert.match(activity, /webView\.postDelayed\(\{[\s\S]*?isFinishing \|\| isDestroyed/);
  assert.match(activity, /\(webView\.parent as\? ViewGroup\)\?\.removeView\(webView\)/);
  assert.match(activity, /return@evaluateScript/);

  const webPlugin = nativeSource('PddWebViewPlugin.kt');
  assert.match(webPlugin, /removeAllCookies \{ _ ->/);
  assert.match(webPlugin, /removeAllCookies \{ _ ->[\s\S]*?CookieManager\.getInstance\(\)\.flush\(\)/);
});

test('跨层契约：Webhook 测试走原生桥接（零 CORS），WishlistView 不再直接 fetch', () => {
  const bridge = readRepoFile('apps/mobile/src/bridge/native.ts');
  assert.match(bridge, /testWebhook\(options:\s*\{/);
  assert.match(bridge, /webhookFormat: MobileAlertConfig\['webhookFormat'\];/);
  assert.match(bridge, /webhookUrl: string;/);
  assert.match(bridge, /\}\): Promise<\{ ok: boolean; message: string \}>/);
  assert.match(bridge, /export async function testPriceWatchWebhook/);
  assert.match(bridge, /PriceWatchBridge\.testWebhook\(/);
  assert.match(bridge, /sendWebhookNotification\(/);

  const view = readRepoFile('apps/mobile/src/views/WishlistView.tsx');
  assert.match(view, /testPriceWatchWebhook\(webhookFormat, validation\.url\)/);
  assert.equal(
    /sendWebhookNotification\(/.test(view),
    false,
    'WishlistView 不再直接用浏览器 fetch 发 Webhook',
  );
});

test('崩溃自愈：ErrorBoundary 清空缓存并重载，storage 暴露内存回退', () => {
  const app = readRepoFile('apps/mobile/src/App.tsx');
  assert.match(app, /export class ErrorBoundary extends Component/);
  assert.match(app, /getDerivedStateFromError/);
  assert.match(app, /clearMobileStorage\(\)/);
  assert.match(app, /window\.location\.reload\(\)/);
  assert.match(app, /<ErrorBoundary>\s*\n\s*<MobileApp \/>/);

  const storage = readRepoFile('apps/mobile/src/core/storage.ts');
  assert.match(storage, /export function isUsingMemoryFallback\(\): boolean/);
  assert.match(storage, /if \(!db\) dbPromise = null/);
});
