import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PLATFORM_MAIN_POOL_NOTE,
  bestStackPrice,
  couponSaving,
  evaluateCouponSelection,
  SUBSIDY_PLATFORM_COUPONS,
  withStackedFields,
} from '../packages/shared/src/coupons.ts';
import type { AppliedCoupon, PlatformCouponRule } from '../packages/shared/src/coupons.ts';
import { declaredCardTypeSet, pickDefaultVariant } from '../packages/shared/src/variant.ts';
import {
  getGameWithPrice,
  getVariants,
  ingestObservations,
  listGames,
  openDb,
  seedFromCatalog,
} from '../packages/local-db/src/index.ts';

const couponIds = (options: AppliedCoupon[]): string[] => options.map((option) => option.id);

/** 2026-12-28 拼多多 App 实拍核对过的真实券档位。 */
const EXPECTED_COUPONS = [
  {
    id: 'v3-300-50',
    label: 'V3 满300减50',
    threshold: 300,
    amount: 50,
    percent: undefined,
    cap: undefined,
    requirement: 'V3 会员 + 500 积分兑换（每周2次）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'member_v3',
  },
  {
    id: 'v3-300-40',
    label: 'V3 满300减40',
    threshold: 300,
    amount: 40,
    percent: undefined,
    cap: undefined,
    requirement: 'V3 限时大额券包免费领',
    pool: 'platform_main',
    availability: 'universal',
    category: 'member_v3',
  },
  {
    id: 'points-200-30',
    label: '满200减30',
    threshold: 200,
    amount: 30,
    percent: undefined,
    cap: undefined,
    requirement: '300 积分兑换（全员可换，每周2次）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'points',
  },
  {
    id: 'points-100-15',
    label: '满100减15',
    threshold: 100,
    amount: 15,
    percent: undefined,
    cap: undefined,
    requirement: '150 积分兑换（全员可换，每周2次）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'points',
  },
  {
    id: 'points-30-5',
    label: '满30减5',
    threshold: 30,
    amount: 5,
    percent: undefined,
    cap: undefined,
    requirement: '50 积分兑换（全员可换，每周2次）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'points',
  },
  {
    id: 'points-0-5',
    label: '无门槛减5',
    threshold: 0,
    amount: 5,
    percent: undefined,
    cap: undefined,
    requirement: '100 积分兑换（每晚21:00抢）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'points',
  },
  {
    id: 'v3-999-99',
    label: 'V3 满999减99',
    threshold: 999,
    amount: 99,
    percent: undefined,
    cap: undefined,
    requirement: 'V3 会员 + 700 积分兑换（多张合买可用）',
    pool: 'platform_main',
    availability: 'universal',
    category: 'member_v3',
  },
  {
    id: 'subsidy-85',
    label: '百亿消费券 8.5 折',
    threshold: 0,
    amount: 0,
    percent: 0.15,
    cap: 50,
    requirement: '百亿消费券页领取（最高减50，部分指定商品可用）',
    pool: 'platform_main',
    availability: 'partial',
    category: 'consumption',
  },
  {
    id: 'subsidy-90',
    label: '百亿消费券 9 折',
    threshold: 0,
    amount: 0,
    percent: 0.1,
    cap: 50,
    requirement: '百亿消费券页领取（最高减50，部分指定商品可用）',
    pool: 'platform_main',
    availability: 'partial',
    category: 'consumption',
  },
];

test('平台券表与实拍档位一致，且全部是单买直用（prorated: false）', () => {
  assert.deepEqual(
    SUBSIDY_PLATFORM_COUPONS.map((rule) => rule.id),
    EXPECTED_COUPONS.map((expected) => expected.id),
  );
  for (const expected of EXPECTED_COUPONS) {
    const rule = SUBSIDY_PLATFORM_COUPONS.find((item) => item.id === expected.id);
    assert.ok(rule, `缺少券档位 ${expected.id}`);
    assert.equal(rule.label, expected.label);
    assert.equal(rule.threshold, expected.threshold);
    assert.equal(rule.amount, expected.amount);
    assert.equal(rule.percent, expected.percent);
    assert.equal(rule.cap, expected.cap);
    assert.equal(rule.prorated, false);
    assert.equal(rule.requirement, expected.requirement);
    assert.equal(rule.pool, expected.pool);
    assert.equal(rule.availability, expected.availability);
    assert.equal(rule.category, expected.category);
  }
  // 9 张平台券全部属于同一个主券池，一单只能生效 1 张。
  assert.ok(SUBSIDY_PLATFORM_COUPONS.every((rule) => rule.pool === 'platform_main'));
  // 只有百亿消费券是「部分指定商品可用」，会员券与积分券全商品通用。
  assert.deepEqual(
    SUBSIDY_PLATFORM_COUPONS.filter((rule) => rule.availability === 'partial').map((rule) => rule.id),
    ['subsidy-85', 'subsidy-90'],
  );
});

test('couponSaving：没到门槛默认 0，只有 allowProrate 才折算凑单参考', () => {
  const v3 = SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === 'v3-300-50');
  assert.ok(v3);
  assert.equal(couponSaving(v3, 214), 0);
  assert.equal(couponSaving(v3, 305), 50);
  assert.equal(couponSaving(v3, 214, { allowProrate: false }), 0);
  assert.equal(couponSaving(v3, 214, { allowProrate: true }), 35.67);
  assert.equal(couponSaving(v3, 160, { allowProrate: true }), 26.67);

  const p200 = SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === 'points-200-30');
  assert.ok(p200);
  assert.equal(couponSaving(p200, 160), 0);
  assert.equal(couponSaving(p200, 160, { allowProrate: true }), 24);
  assert.equal(couponSaving(p200, 214), 30);

  const p999 = SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === 'v3-999-99');
  assert.ok(p999);
  assert.equal(couponSaving(p999, 998), 0);
  assert.equal(couponSaving(p999, 1200), 99);

  // 券自身 prorated: true 时仍允许折算（保留旧规则兼容口子），amount 为 0 则折算不出钱。
  const proratedRule: PlatformCouponRule = {
    id: 'legacy-prorated',
    label: '旧凑单券',
    threshold: 300,
    amount: 50,
    prorated: true,
    requirement: '测试用',
    pool: 'platform_main',
    availability: 'universal',
    category: 'member_v3',
  };
  assert.equal(couponSaving(proratedRule, 150), 25);
  assert.equal(couponSaving({ ...proratedRule, amount: 0 }, 150), 0);

  // 折扣券不受门槛折算影响：无门槛 8.5 折 / 9 折封顶 50。
  const p85 = SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === 'subsidy-85');
  assert.ok(p85);
  assert.equal(couponSaving(p85, 25), 3.75);
  assert.equal(couponSaving(p85, 214), 32.1);
  assert.equal(couponSaving(p85, 1200), 50);
  const p90 = SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === 'subsidy-90');
  assert.ok(p90);
  assert.equal(couponSaving(p90, 214), 21.4);
  assert.equal(couponSaving(p90, 1200), 50);

  assert.equal(couponSaving(v3, 0), 0);
  assert.equal(couponSaving(v3, Number.NaN), 0);
});

test('¥25：无门槛减5 直接可用，不凑单', () => {
  const price = bestStackPrice(25, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'points-0-5');
  assert.equal(price.coupon?.requiresTopUp, false);
  assert.equal(price.saving, 5);
  assert.equal(price.stackedPrice, 20);
  assert.deepEqual(couponIds(price.directOptions), ['points-0-5', 'subsidy-85', 'subsidy-90']);
  assert.equal(price.topUpOption, null);
});

test('¥80：8.5 折（12 元）优于 9 折与满30减5', () => {
  const price = bestStackPrice(80, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'subsidy-85');
  assert.equal(price.saving, 12);
  assert.equal(price.stackedPrice, 68);
  assert.deepEqual(couponIds(price.directOptions), [
    'subsidy-85',
    'subsidy-90',
    'points-30-5',
    'points-0-5',
  ]);
  assert.equal(price.topUpOption, null);
});

test('¥160：8.5 折领先，¥150–¥299 给可选凑单参考但不覆盖主价', () => {
  const price = bestStackPrice(160, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'subsidy-85');
  assert.equal(price.saving, 24);
  assert.equal(price.stackedPrice, 136);
  assert.equal(price.coupon?.requiresTopUp, false);
  assert.deepEqual(couponIds(price.directOptions), [
    'subsidy-85',
    'subsidy-90',
    'points-100-15',
    'points-30-5',
    'points-0-5',
  ]);

  assert.ok(price.topUpOption);
  assert.equal(price.topUpOption.id, 'v3-300-50');
  assert.equal(price.topUpOption.label, 'V3 满300减50（凑单折算）');
  assert.equal(price.topUpOption.requiresTopUp, true);
  assert.equal(price.topUpOption.saving, 26.67);
  assert.equal(price.topUpOption.topUpGap, 140);
  assert.equal(price.topUpOption.targetThreshold, 300);
  assert.equal(price.topUpOption.stackedPrice, 133.33);
  // 主到手价仍是直用 8.5 折，不被凑单折算覆盖。
  assert.equal(price.stackedPrice, 136);
});

test('¥214：8.5 折省 32.1，不再默认套用 V3 满300减50（凑单折算）', () => {
  const price = bestStackPrice(214, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'subsidy-85');
  assert.equal(price.coupon?.requiresTopUp, false);
  assert.equal(price.saving, 32.1);
  assert.equal(price.stackedPrice, 181.9);
  assert.ok(!price.directOptions.some((option) => option.requiresTopUp));
  assert.deepEqual(couponIds(price.directOptions), [
    'subsidy-85',
    'points-200-30',
    'subsidy-90',
    'points-100-15',
    'points-30-5',
    'points-0-5',
  ]);

  assert.ok(price.topUpOption);
  assert.equal(price.topUpOption.saving, 35.67);
  assert.equal(price.topUpOption.topUpGap, 86);
  assert.equal(price.topUpOption.stackedPrice, 178.33);
});

test('¥289：8.5 折省 43.35，凑单缺口 11 元', () => {
  const price = bestStackPrice(289, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'subsidy-85');
  assert.equal(price.saving, 43.35);
  assert.equal(price.stackedPrice, 245.65);
  assert.ok(price.topUpOption);
  assert.equal(price.topUpOption.saving, 48.17);
  assert.equal(price.topUpOption.topUpGap, 11);
  assert.equal(price.topUpOption.stackedPrice, 240.83);
});

test('门槛边界：¥30 / ¥100 / ¥200 / ¥300 只认真正达到的直用券', () => {
  const p30 = bestStackPrice(30, 'subsidy');
  assert.ok(p30);
  assert.equal(p30.coupon?.id, 'points-30-5');
  assert.equal(p30.stackedPrice, 25);

  const p99 = bestStackPrice(99.99, 'subsidy');
  assert.ok(p99);
  assert.equal(p99.coupon?.id, 'subsidy-85');
  assert.deepEqual(couponIds(p99.directOptions), ['subsidy-85', 'subsidy-90', 'points-30-5', 'points-0-5']);

  const p100 = bestStackPrice(100, 'subsidy');
  assert.ok(p100);
  // 100 元时满100减15 与 8.5 折都省 15，平手按券表顺序取 满100减15。
  assert.equal(p100.coupon?.id, 'points-100-15');
  assert.equal(p100.stackedPrice, 85);

  const p200 = bestStackPrice(200, 'subsidy');
  assert.ok(p200);
  assert.equal(p200.coupon?.id, 'points-200-30');
  assert.equal(p200.saving, 30);
  assert.equal(p200.stackedPrice, 170);

  const p300 = bestStackPrice(300, 'subsidy');
  assert.ok(p300);
  assert.equal(p300.coupon?.id, 'v3-300-50');
  assert.equal(p300.stackedPrice, 250);
  assert.equal(p300.topUpOption, null);

  const p998 = bestStackPrice(998, 'subsidy');
  assert.ok(p998);
  // 798 元以上 8.5 折封顶 50，与 满300减50 平手时按券表顺序取 满300减50。
  assert.equal(p998.coupon?.id, 'v3-300-50');
  assert.equal(p998.stackedPrice, 948);
});

test('≥¥300：¥305 取满300减50，¥340 与 8.5 折封顶 50 平手按券表顺序', () => {
  const p305 = bestStackPrice(305, 'subsidy');
  assert.ok(p305);
  assert.equal(p305.coupon?.id, 'v3-300-50');
  assert.equal(p305.saving, 50);
  assert.equal(p305.stackedPrice, 255);
  assert.equal(p305.topUpOption, null);
  assert.deepEqual(couponIds(p305.directOptions), [
    'v3-300-50',
    'subsidy-85',
    'v3-300-40',
    'subsidy-90',
    'points-200-30',
    'points-100-15',
    'points-30-5',
    'points-0-5',
  ]);

  const p340 = bestStackPrice(340, 'subsidy');
  assert.ok(p340);
  assert.equal(p340.coupon?.id, 'v3-300-50');
  assert.equal(p340.saving, 50);
  assert.equal(p340.stackedPrice, 290);
  assert.equal(p340.directOptions[1]?.id, 'subsidy-85');
  assert.equal(p340.directOptions[1]?.saving, 50);
});

test('¥1200：V3 满999减99 省 99，支配全部折扣券封顶 50', () => {
  const price = bestStackPrice(1200, 'subsidy');
  assert.ok(price);
  assert.equal(price.coupon?.id, 'v3-999-99');
  assert.equal(price.coupon?.requiresTopUp, false);
  assert.equal(price.saving, 99);
  assert.equal(price.stackedPrice, 1101);
  assert.deepEqual(couponIds(price.directOptions), [
    'v3-999-99',
    'v3-300-50',
    'subsidy-85',
    'subsidy-90',
    'v3-300-40',
    'points-200-30',
    'points-100-15',
    'points-30-5',
    'points-0-5',
  ]);
  assert.equal(price.topUpOption, null);
});

test('bestStackPrice：新增 universalCoupon 与互斥说明，不改变既有主价契约', () => {
  const at214 = bestStackPrice(214, 'subsidy');
  assert.ok(at214);
  assert.equal(at214.coupon?.id, 'subsidy-85');
  assert.equal(at214.universalCoupon?.id, 'points-200-30');
  assert.equal(at214.exclusivityNote, PLATFORM_MAIN_POOL_NOTE);
  assert.match(at214.note, /部分指定商品可用/);
  assert.match(at214.exclusivityNote, /一单仅 1 张生效，不可叠加/);

  const at305 = bestStackPrice(305, 'subsidy');
  assert.ok(at305);
  assert.equal(at305.coupon?.id, 'v3-300-50');
  assert.equal(at305.universalCoupon?.id, 'v3-300-50');

  const regular = bestStackPrice(214, 'regular');
  assert.ok(regular);
  assert.equal(regular.universalCoupon, null);
  assert.equal(regular.exclusivityNote, PLATFORM_MAIN_POOL_NOTE);
});

test('evaluateCouponSelection：平台主券池严格互斥，只保留省钱最多的一张', () => {
  // 300 元：V3 满300减50 省 50，8.5 折省 45，保留 V3。
  const at300 = evaluateCouponSelection(300, ['v3-300-50', 'subsidy-85']);
  assert.ok(at300);
  assert.equal(at300.applied?.id, 'v3-300-50');
  assert.equal(at300.applied?.saving, 50);
  assert.equal(at300.bestPrice, 250);
  assert.deepEqual(
    at300.conflicts.map((conflict) => conflict.id),
    ['subsidy-85'],
  );
  assert.match(at300.conflicts[0]!.reason, /同属百亿平台主券池/);
  assert.match(at300.conflicts[0]!.reason, /V3 满300减50/);
  assert.match(at300.conflicts[0]!.reason, /不可叠加/);
  assert.equal(at300.exclusivityNote, PLATFORM_MAIN_POOL_NOTE);

  // 214 元：8.5 折省 32.1，比满200减30（30）省得多，保留消费券。
  const at214 = evaluateCouponSelection(214, ['points-200-30', 'subsidy-85']);
  assert.ok(at214);
  assert.equal(at214.applied?.id, 'subsidy-85');
  assert.equal(at214.applied?.saving, 32.1);
  assert.equal(at214.bestPrice, 181.9);
  assert.deepEqual(
    at214.conflicts.map((conflict) => conflict.id),
    ['points-200-30'],
  );
  assert.match(at214.conflicts[0]!.reason, /百亿消费券 8.5 折/);

  // 同额时按券表顺序：满100减15 排在 8.5 折之前。
  const at100 = evaluateCouponSelection(100, ['subsidy-85', 'points-100-15']);
  assert.ok(at100);
  assert.equal(at100.applied?.id, 'points-100-15');
  assert.equal(at100.applied?.saving, 15);
  assert.deepEqual(
    at100.conflicts.map((conflict) => conflict.id),
    ['subsidy-85'],
  );
});

test('evaluateCouponSelection：主券只能 1 张，但可与店铺立减、支付立减跨层叠加', () => {
  const result = evaluateCouponSelection(214, ['subsidy-85', 'points-200-30'], {
    shopDiscount: 10,
    paymentDiscount: 5,
  });
  assert.ok(result);
  assert.equal(result.applied?.id, 'subsidy-85');
  assert.equal(result.shopDiscount, 10);
  assert.equal(result.paymentDiscount, 5);
  assert.equal(result.bestPrice, 166.9);
  assert.equal(result.saving, 47.1);
  // 冲突仍然只有另一张平台主券，不会因为跨层叠加而变化。
  assert.deepEqual(
    result.conflicts.map((conflict) => conflict.id),
    ['points-200-30'],
  );

  // 店铺立减 + 支付立减超过页面价时，不会算成负数。
  const floored = evaluateCouponSelection(30, ['points-0-5'], {
    shopDiscount: 20,
    paymentDiscount: 20,
  });
  assert.ok(floored);
  assert.equal(floored.bestPrice, 0);
  assert.equal(floored.saving, 30);
});

test('evaluateCouponSelection：普通店铺拦截百亿补贴券，但允许店铺立减与支付立减', () => {
  const regular = evaluateCouponSelection(214, ['subsidy-85', 'v3-300-50'], {
    shopKind: 'regular',
    shopDiscount: 8,
    paymentDiscount: 2,
  });
  assert.ok(regular);
  assert.equal(regular.applied, null);
  assert.equal(regular.conflicts.length, 0);
  assert.deepEqual(
    regular.unavailable.map((item) => item.id),
    ['v3-300-50', 'subsidy-85'],
  );
  assert.ok(regular.unavailable.every((item) => /普通店铺/.test(item.reason)));
  assert.equal(regular.bestPrice, 204);
  assert.equal(regular.saving, 10);
});

test('evaluateCouponSelection：通用券保底价与指定商品消费券价分开呈现', () => {
  const result = evaluateCouponSelection(214, ['points-200-30', 'subsidy-85']);
  assert.ok(result);
  assert.equal(result.universalCoupon?.id, 'points-200-30');
  assert.equal(result.universalPrice, 184);
  assert.equal(result.consumptionCoupon?.id, 'subsidy-85');
  assert.equal(result.consumptionPrice, 181.9);
  assert.equal(result.applied?.id, 'subsidy-85');
  assert.equal(result.bestPrice, 181.9);

  const universalOnly = evaluateCouponSelection(214, ['points-200-30']);
  assert.ok(universalOnly);
  assert.equal(universalOnly.consumptionCoupon, null);
  assert.equal(universalOnly.consumptionPrice, null);
  assert.equal(universalOnly.universalPrice, 184);
});

test('evaluateCouponSelection：未达门槛的勾选进入 unavailable 而不是互斥冲突', () => {
  const result = evaluateCouponSelection(214, ['v3-300-50', 'points-200-30']);
  assert.ok(result);
  assert.equal(result.applied?.id, 'points-200-30');
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(
    result.unavailable.map((item) => item.id),
    ['v3-300-50'],
  );
  assert.match(result.unavailable[0]!.reason, /未达到满 300 元门槛/);
});

test('evaluateCouponSelection：非法价格返回 null', () => {
  assert.equal(evaluateCouponSelection(0, ['subsidy-85']), null);
  assert.equal(evaluateCouponSelection(-1, ['subsidy-85']), null);
  assert.equal(evaluateCouponSelection(Number.NaN, ['subsidy-85']), null);
});

test('普通店铺不套用百亿补贴平台券', () => {
  const regular = bestStackPrice(214, 'regular');
  assert.ok(regular);
  assert.equal(regular.stackedPrice, 214);
  assert.equal(regular.saving, 0);
  assert.equal(regular.coupon, null);
  assert.deepEqual(regular.directOptions, []);
  assert.equal(regular.topUpOption, null);

  const regularLow = bestStackPrice(160, 'regular');
  assert.ok(regularLow);
  assert.equal(regularLow.topUpOption, null);
});

test('非法输入返回 null', () => {
  assert.equal(bestStackPrice(null, 'subsidy'), null);
  assert.equal(bestStackPrice(undefined, 'subsidy'), null);
  assert.equal(bestStackPrice(0, 'subsidy'), null);
  assert.equal(bestStackPrice(-10, 'subsidy'), null);
  assert.equal(bestStackPrice(Number.NaN, 'subsidy'), null);
});

test('withStackedFields 保持原返回字段兼容', () => {
  const wrapped = withStackedFields({ finalPrice: 214, subsidyVerified: true });
  assert.equal(wrapped.stackedPrice, 181.9);
  assert.equal(wrapped.stackedSaving, 32.1);
  assert.equal(wrapped.stackedCoupon, '百亿消费券 8.5 折');
  assert.equal(wrapped.finalPrice, 214);
  assert.equal(wrapped.subsidyVerified, true);

  const regularWrapped = withStackedFields({ finalPrice: 214, subsidyVerified: false });
  assert.equal(regularWrapped.stackedPrice, 214);
  assert.equal(regularWrapped.stackedSaving, 0);
  assert.equal(regularWrapped.stackedCoupon, null);

  const verifiedAlias = withStackedFields({ finalPrice: 305, verifiedSubsidy: true });
  assert.equal(verifiedAlias.stackedPrice, 255);
  assert.equal(verifiedAlias.stackedCoupon, 'V3 满300减50');

  const empty = withStackedFields({ finalPrice: null, subsidyVerified: true });
  assert.equal(empty.stackedPrice, null);
  assert.equal(empty.stackedSaving, null);
  assert.equal(empty.stackedCoupon, null);
});

test('默认版本优先 NS2 卡带', () => {
  assert.deepEqual(declaredCardTypeSet({ cardTypes: undefined }), null);
  assert.deepEqual(declaredCardTypeSet({ cardTypes: ['ns1'] }), new Set(['ns1']));
  const picked = pickDefaultVariant([
    { cardType: 'ns1' as const, finalPrice: 199 },
    { cardType: 'ns2_full' as const, finalPrice: 259 },
  ]);
  assert.equal(picked?.cardType, 'ns2_full');
});

test('目录声明的卡带形态会过滤掉关键词堆出来的伪形态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardradar-variants-'));
  const catalogPath = path.join(dir, 'catalog.json');
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({
      games: [
        {
          id: 'v-only-ns2',
          slug: 'only-ns2',
          titleZh: '只有红卡',
          titleOriginal: 'Only NS2',
          aliases: [],
          platform: 'switch2',
          cardType: 'ns2_full',
          cardTypes: ['ns2_full'],
          genres: [],
          media: {},
        },
        {
          id: 'v-mixed',
          slug: 'mixed-forms',
          titleZh: '黑卡和红卡',
          titleOriginal: 'Mixed Forms',
          aliases: [],
          platform: 'switch',
          cardType: 'ns1',
          cardTypes: ['ns1', 'ns2_full'],
          genres: [],
          media: {},
        },
      ],
    }),
  );
  const db = openDb(path.join(dir, 'test.db'));
  try {
    seedFromCatalog(db, catalogPath);
    const now = new Date().toISOString();
    ingestObservations(db, [
      {
        goodsId: 'only-ns2-a',
        gameId: 'only-ns2',
        title: '只有红卡 支持Switch2 兼容NS2 游戏卡带',
        finalPrice: 240,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: now,
      },
      {
        goodsId: 'mixed-ns1',
        gameId: 'mixed-forms',
        title: '黑卡和红卡 港版 中文 标准版',
        finalPrice: 199,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: now,
      },
      {
        goodsId: 'mixed-ns2',
        gameId: 'mixed-forms',
        title: '黑卡和红卡 港版 Switch2 实体卡',
        finalPrice: 259,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: now,
      },
    ]);

    const onlyVariants = getVariants(db, 'v-only-ns2');
    assert.equal(onlyVariants.length, 1);
    assert.equal(onlyVariants[0]?.cardType, 'ns2_full');

    const mixedVariants = getVariants(db, 'v-mixed');
    assert.deepEqual(
      mixedVariants.map((variant) => variant.cardType).sort(),
      ['ns1', 'ns2_full'],
    );
    assert.equal(mixedVariants[0]?.cardType, 'ns2_full');

    const mixedGame = listGames(db).find((game) => game.id === 'v-mixed');
    assert.ok(mixedGame);
    const detail = getGameWithPrice(db, mixedGame);
    assert.deepEqual(Object.keys(detail.variantPrices ?? {}).sort(), ['ns1', 'ns2_full']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
