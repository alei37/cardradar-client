import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  bestStackPrice,
  couponSaving,
  SUBSIDY_PLATFORM_COUPONS,
  withStackedFields,
} from '../packages/shared/src/coupons.ts';
import { declaredCardTypeSet, pickDefaultVariant } from '../packages/shared/src/variant.ts';
import {
  getGameWithPrice,
  getVariants,
  ingestObservations,
  listGames,
  openDb,
  seedFromCatalog,
} from '../packages/local-db/src/index.ts';

test('V3 满300减50 按凑单比例折算', () => {
  const rule = SUBSIDY_PLATFORM_COUPONS.find((item) => item.id === 'v3-300-50');
  assert.ok(rule);
  assert.equal(couponSaving(rule, 214), 35.67);
  assert.equal(couponSaving(rule, 305), 50);
});

test('百亿补贴取可用平台券里优惠最大的一张', () => {
  const p214 = bestStackPrice(214, 'subsidy');
  assert.ok(p214);
  assert.equal(p214.coupon?.id, 'v3-300-50');
  assert.equal(p214.coupon?.requiresTopUp, true);
  assert.equal(p214.stackedPrice, 178.33);

  const p305 = bestStackPrice(305, 'subsidy');
  assert.ok(p305);
  assert.equal(p305.coupon?.id, 'v3-300-50');
  assert.equal(p305.coupon?.requiresTopUp, false);
  assert.equal(p305.stackedPrice, 255);

  const p150 = bestStackPrice(150, 'subsidy');
  assert.ok(p150);
  assert.equal(p150.coupon?.id, 'v3-300-50');
  assert.equal(p150.stackedPrice, 125);

  const p1499 = bestStackPrice(1499, 'subsidy');
  assert.ok(p1499);
  assert.equal(p1499.coupon?.id, 'points-1000-100');
  assert.equal(p1499.stackedPrice, 1399);
});

test('普通店铺不套用百亿补贴积分券', () => {
  const regular = bestStackPrice(214, 'regular');
  assert.ok(regular);
  assert.equal(regular.stackedPrice, 214);
  assert.equal(regular.coupon, null);

  const wrapped = withStackedFields({ finalPrice: 214, subsidyVerified: true });
  assert.equal(wrapped.stackedPrice, 178.33);
  assert.equal(wrapped.stackedCoupon, 'V3 满300减50（凑单折算）');

  const regularWrapped = withStackedFields({ finalPrice: 214, subsidyVerified: false });
  assert.equal(regularWrapped.stackedPrice, 214);
  assert.equal(regularWrapped.stackedCoupon, null);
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
