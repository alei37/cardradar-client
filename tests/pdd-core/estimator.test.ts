import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ESTIMATE_DISCLAIMER,
  estimatePersonalizedPrice,
  walletFingerprint,
  type CouponItem,
  type PriceBaseline,
  type UserCouponWallet,
} from '../../packages/pdd-core/src/index.ts';

const NOW = new Date('2026-12-24T08:00:00.000Z');

const BASELINE: PriceBaseline = {
  listPrice: 299,
  subsidyPrice: 268,
  observedAt: '2026-12-24T07:00:00.000Z',
  source: 'brand_subsidy_activity',
  variantKey: '港版|标准版|ns1',
};

function coupon(overrides: Partial<CouponItem>): CouponItem {
  return {
    id: 'c1',
    type: 'platform_subsidy',
    title: '百亿消费券',
    discountKind: 'fixed_amount',
    amount: 20,
    percent: null,
    maxDiscount: null,
    threshold: 200,
    scope: 'all',
    scopeRefs: [],
    regionCode: null,
    shopId: null,
    validFrom: '2026-12-01T00:00:00.000Z',
    validTo: '2026-12-31T00:00:00.000Z',
    claimedAt: '2026-12-20T00:00:00.000Z',
    status: 'available',
    sourceEntry: 'brand_subsidy_activity',
    stackable: true,
    requiresVerify: false,
    ...overrides,
  };
}

function wallet(items: CouponItem[], updatedAt = '2026-12-24T07:30:00.000Z'): UserCouponWallet {
  const counts = {
    platform_subsidy: 0,
    promo_general: 0,
    regional: 0,
    checkin: 0,
    egg_smash: 0,
    shop: 0,
    payment_instant: 0,
  };
  for (const item of items) counts[item.type] += 1;
  return { accountLabel: 'pdd***01', updatedAt, items, countsByType: counts, expiringSoonIds: [] };
}

function estimate(over: Partial<Parameters<typeof estimatePersonalizedPrice>[0]> = {}) {
  return estimatePersonalizedPrice({
    gameId: 'g1',
    slug: 'zelda-totk',
    title: '塞尔达传说 王国之泪',
    baseline: BASELINE,
    wallet: wallet([coupon({})]),
    sessionState: 'LOGGED_IN',
    now: NOW,
    ...over,
  });
}

test('fixed-amount coupon reduces the subsidy price', () => {
  const result = estimate();
  assert.equal(result.blockedReason, null);
  assert.equal(result.isPersonalized, true);
  assert.equal(result.estimatedFinalPrice, 248);
  assert.equal(result.estimatedSavings, 20);
  assert.equal(result.applied.length, 1);
  assert.match(result.applied[0]!.reason, /满 200 减 20/);
  assert.equal(result.disclaimer, ESTIMATE_DISCLAIMER);
  assert.equal(result.baseline.subsidyPrice, 268, '公开基线价保持不变');
});

test('percent coupon respects the discount cap', () => {
  const result = estimate({
    wallet: wallet([coupon({ discountKind: 'percent', amount: null, percent: 10, maxDiscount: 20, threshold: 0 })]),
  });
  assert.equal(result.applied[0]!.discount, 20);
  assert.equal(result.estimatedFinalPrice, 248);
});

test('percent coupon without cap uses the raw percentage', () => {
  const result = estimate({
    wallet: wallet([coupon({ discountKind: 'percent', amount: null, percent: 5, maxDiscount: null, threshold: 0 })]),
  });
  assert.equal(result.applied[0]!.discount, 13.4);
  assert.equal(result.estimatedFinalPrice, 254.6);
});

test('stackable platform coupons apply together in priority order', () => {
  const result = estimate({
    wallet: wallet([
      coupon({ id: 'checkin-1', type: 'checkin', title: '签到红包', amount: 5, threshold: 0 }),
      coupon({ id: 'platform-1', type: 'platform_subsidy', title: '百亿消费券', amount: 20, threshold: 200 }),
    ]),
  });
  assert.equal(result.applied.length, 2);
  assert.equal(result.applied[0]!.type, 'platform_subsidy');
  assert.equal(result.applied[1]!.type, 'checkin');
  assert.equal(result.estimatedFinalPrice, 243);
  assert.equal(result.estimatedSavings, 25);
});

test('shop coupons and payment discounts are ignored (ADR-4)', () => {
  const result = estimate({
    wallet: wallet([
      coupon({ id: 'shop-1', type: 'shop', title: '店铺券', amount: 30, threshold: 0, scope: 'shop', shopId: 's1' }),
      coupon({ id: 'pay-1', type: 'payment_instant', title: '支付立减', amount: 10, threshold: 0 }),
    ]),
  });
  assert.equal(result.applied.length, 0);
  assert.equal(result.blockedReason, 'no_eligible_coupon');
  assert.equal(result.estimatedFinalPrice, 268);
  assert.equal(result.estimatedSavings, 0);
});

test('scope=shop coupons never enter the estimate even when mislabeled as a platform type (ADR-4)', () => {
  const result = estimate({
    wallet: wallet([
      coupon({
        id: 'mislabeled-shop',
        type: 'platform_subsidy',
        title: '误标成平台券的店铺券',
        amount: 50,
        threshold: 0,
        scope: 'shop',
        shopId: 'shop-9',
      }),
      coupon({ id: 'real-platform', type: 'platform_subsidy', amount: 20, threshold: 200, scope: 'all' }),
    ]),
  });
  assert.equal(result.applied.length, 1, '店铺券一律不计入券后价');
  assert.equal(result.applied[0]!.couponId, 'real-platform');
  assert.equal(result.estimatedFinalPrice, 248);

  const onlyShop = estimate({
    wallet: wallet([coupon({ id: 'shop-only', type: 'promo_general', scope: 'shop', amount: 30, threshold: 0 })]),
  });
  assert.equal(onlyShop.applied.length, 0);
  assert.equal(onlyShop.blockedReason, 'no_eligible_coupon');
  assert.equal(onlyShop.estimatedFinalPrice, 268);
});

test('expired, used and future coupons are filtered out', () => {
  const result = estimate({
    wallet: wallet([
      coupon({ id: 'expired', validTo: '2026-12-01T00:00:00.000Z' }),
      coupon({ id: 'used', status: 'used' }),
      coupon({ id: 'future', validFrom: '2027-01-01T00:00:00.000Z' }),
    ]),
  });
  assert.equal(result.applied.length, 0);
  assert.equal(result.blockedReason, 'no_eligible_coupon');
});

test('coupon below threshold is not applied', () => {
  const result = estimate({ wallet: wallet([coupon({ threshold: 400 })]) });
  assert.equal(result.applied.length, 0);
  assert.equal(result.blockedReason, 'no_eligible_coupon');
});

test('missing baseline price blocks the estimate', () => {
  const result = estimate({ baseline: { ...BASELINE, subsidyPrice: null } });
  assert.equal(result.blockedReason, 'no_baseline_price');
  assert.equal(result.estimatedFinalPrice, null);
  assert.equal(result.applied.length, 0);
});

test('NEED_VERIFY session blocks the estimate', () => {
  const result = estimate({ sessionState: 'NEED_VERIFY' });
  assert.equal(result.blockedReason, 'session_need_verify');
  assert.equal(result.estimatedFinalPrice, null);
});

test('missing or empty wallet is reported as wallet_not_synced', () => {
  assert.equal(estimate({ wallet: null }).blockedReason, 'wallet_not_synced');
  assert.equal(estimate({ wallet: wallet([]) }).blockedReason, 'wallet_not_synced');
});

test('total discount never drops the price below one cent', () => {
  const result = estimate({
    wallet: wallet([
      coupon({ id: 'a', amount: 200, threshold: 0 }),
      coupon({ id: 'b', type: 'checkin', amount: 100, threshold: 0 }),
    ]),
  });
  assert.equal(result.estimatedFinalPrice, 0.01);
  assert.equal(result.estimatedSavings, 267.99);
});

test('wallet fingerprint tracks wallet changes', () => {
  const first = walletFingerprint(wallet([coupon({})]));
  const second = walletFingerprint(wallet([coupon({})]));
  const third = walletFingerprint(wallet([coupon({})], '2026-12-24T08:00:00.000Z'));
  assert.equal(first, second);
  assert.notEqual(first, third);
  assert.equal(walletFingerprint(null), 'empty');
});

test('stackable bonuses stack with the main pool but at most one per bonus type', () => {
  const stackableRes = estimate({
    wallet: wallet([
      coupon({ id: 'chk-1', type: 'checkin', title: '签到券A', amount: 5, threshold: 0, stackable: true }),
      coupon({ id: 'chk-2', type: 'checkin', title: '签到券B', amount: 3, threshold: 0, stackable: true }),
    ]),
  });
  assert.equal(stackableRes.applied.length, 1);
  assert.equal(stackableRes.applied[0]!.couponId, 'chk-1');
  assert.equal(stackableRes.estimatedSavings, 5);

  const exclusiveRes = estimate({
    wallet: wallet([
      coupon({ id: 'sub-1', type: 'platform_subsidy', title: '满200减30', amount: 30, threshold: 200, stackable: false }),
      coupon({ id: 'sub-2', type: 'platform_subsidy', title: '满200减20', amount: 20, threshold: 200, stackable: false }),
    ]),
  });
  assert.equal(exclusiveRes.applied.length, 1);
  assert.equal(exclusiveRes.estimatedSavings, 30);
});

test('百亿会员券（promo_general）与百亿消费券（platform_subsidy）绝不叠加，自动保留省得更多的一张', () => {
  const at320 = estimate({
    baseline: { ...BASELINE, subsidyPrice: 320 },
    wallet: wallet([
      coupon({
        id: 'promo-300-50',
        type: 'promo_general',
        title: 'V3 百亿会员券 满300减50',
        amount: 50,
        threshold: 300,
        stackable: true,
      }),
      coupon({
        id: 'subsidy-90',
        type: 'platform_subsidy',
        title: '百亿消费券 9折',
        discountKind: 'percent',
        amount: null,
        percent: 10,
        maxDiscount: 50,
        threshold: 0,
        stackable: true,
      }),
    ]),
  });
  assert.equal(at320.applied.length, 1, '同池互斥，绝不能两张平台券一起抵扣');
  assert.equal(at320.applied[0]!.couponId, 'promo-300-50');
  assert.equal(at320.applied[0]!.type, 'promo_general');
  assert.equal(at320.estimatedSavings, 50);
  assert.equal(at320.estimatedFinalPrice, 270);
  assert.match(at320.applied[0]!.reason, /同池互斥已自动择优/);
  assert.match(at320.applied[0]!.reason, /未与「百亿消费券 9折」叠加/);

  // 268 元：8.5 折消费券省 40.2，比 30 元大促券省得多，这次保留消费券。
  const at268 = estimate({
    wallet: wallet([
      coupon({
        id: 'promo-200-30',
        type: 'promo_general',
        title: '大促平台券 满200减30',
        amount: 30,
        threshold: 200,
        stackable: true,
      }),
      coupon({
        id: 'subsidy-85',
        type: 'platform_subsidy',
        title: '百亿消费券 8.5折',
        discountKind: 'percent',
        amount: null,
        percent: 15,
        maxDiscount: 50,
        threshold: 0,
        stackable: true,
      }),
    ]),
  });
  assert.equal(at268.applied.length, 1);
  assert.equal(at268.applied[0]!.couponId, 'subsidy-85');
  assert.equal(at268.applied[0]!.type, 'platform_subsidy');
  assert.equal(at268.estimatedSavings, 40.2);
  assert.equal(at268.estimatedFinalPrice, 227.8);
  assert.match(at268.applied[0]!.reason, /未与「大促平台券 满200减30」叠加/);
});

test('同额平台主券按 platform_subsidy > promo_general > regional 优先级择优', () => {
  const result = estimate({
    baseline: { ...BASELINE, subsidyPrice: 500 },
    wallet: wallet([
      coupon({
        id: 'regional-50',
        type: 'regional',
        title: '地区补贴券',
        amount: 50,
        threshold: 0,
        stackable: true,
      }),
      coupon({
        id: 'promo-50',
        type: 'promo_general',
        title: '大促平台券',
        amount: 50,
        threshold: 0,
        stackable: true,
      }),
      coupon({
        id: 'subsidy-50',
        type: 'platform_subsidy',
        title: '百亿消费券 9折',
        discountKind: 'percent',
        amount: null,
        percent: 10,
        maxDiscount: 50,
        threshold: 0,
        stackable: true,
      }),
    ]),
  });
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]!.couponId, 'subsidy-50');
  assert.equal(result.applied[0]!.type, 'platform_subsidy');
  assert.equal(result.estimatedSavings, 50);
  assert.match(result.applied[0]!.reason, /未与「大促平台券」、「地区补贴券」叠加/);
});

test('不可叠加的签到红包也进主券池择优；可叠加红包每类最多 1 张', () => {
  const nonStackable = estimate({
    wallet: wallet([
      coupon({
        id: 'promo-1',
        type: 'promo_general',
        title: '大促平台券',
        amount: 30,
        threshold: 200,
        stackable: false,
      }),
      coupon({
        id: 'chk-1',
        type: 'checkin',
        title: '签到红包',
        amount: 20,
        threshold: 0,
        stackable: false,
      }),
    ]),
  });
  assert.equal(nonStackable.applied.length, 1);
  assert.equal(nonStackable.applied[0]!.couponId, 'promo-1');
  assert.equal(nonStackable.estimatedSavings, 30);
  assert.match(nonStackable.applied[0]!.reason, /同池互斥已自动择优/);

  const checkinWins = estimate({
    wallet: wallet([
      coupon({
        id: 'promo-1',
        type: 'promo_general',
        title: '大促平台券',
        amount: 30,
        threshold: 200,
        stackable: false,
      }),
      coupon({
        id: 'chk-1',
        type: 'checkin',
        title: '签到红包',
        amount: 40,
        threshold: 0,
        stackable: false,
      }),
    ]),
  });
  assert.equal(checkinWins.applied.length, 1);
  assert.equal(checkinWins.applied[0]!.couponId, 'chk-1');
  assert.equal(checkinWins.estimatedSavings, 40);

  const stackable = estimate({
    wallet: wallet([
      coupon({
        id: 'promo-1',
        type: 'promo_general',
        title: '大促平台券',
        amount: 30,
        threshold: 200,
        stackable: true,
      }),
      coupon({ id: 'chk-1', type: 'checkin', amount: 5, threshold: 0, stackable: true }),
      coupon({ id: 'chk-2', type: 'checkin', amount: 8, threshold: 0, stackable: true }),
      coupon({ id: 'egg-1', type: 'egg_smash', amount: 3, threshold: 0, stackable: true }),
    ]),
  });
  assert.deepEqual(
    stackable.applied.map((entry) => entry.couponId),
    ['promo-1', 'chk-2', 'egg-1'],
  );
  assert.equal(stackable.estimatedSavings, 41);
  assert.equal(stackable.estimatedFinalPrice, 227);
});

test('isPersonalized is true only for applied coupons or a bound non-empty wallet', () => {
  assert.equal(estimate({ wallet: null }).isPersonalized, false);
  assert.equal(estimate({ wallet: wallet([]) }).isPersonalized, false);

  const unsynced = { ...wallet([coupon({})]), updatedAt: '' };
  assert.equal(estimate({ wallet: unsynced }).isPersonalized, false);

  const noEligible = estimate({ wallet: wallet([coupon({ type: 'shop' })]) });
  assert.equal(noEligible.applied.length, 0);
  assert.equal(noEligible.blockedReason, 'no_eligible_coupon');
  assert.equal(noEligible.isPersonalized, true);

  assert.equal(estimate().isPersonalized, true);
});
