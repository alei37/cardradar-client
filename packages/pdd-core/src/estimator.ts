/**
 * 个人叠券预估计算器（纯函数，无副作用、无网络）。
 *
 * 两套口径严格分开：
 * - `baseline` 来自云端公开观测，全员一致，`subsidyPrice` 是叠券基数；
 * - `wallet` 是用户本机券包，只在本地参与计算，结果绝不回传云端。
 *
 * 只处理平台级券（`platform_subsidy` / `promo_general` / `regional` /
 * `checkin` / `egg_smash`）：前三类同属平台主券互斥池，一单最多生效 1 张；
 * 小额红包仅 `stackable === true` 时可与主券叠加。按 ADR-4 **忽略店铺券 `shop`**；
 * `payment_instant`（支付立减）只提示、不参与扣减。
 */
import { createHash } from 'node:crypto';
import type {
  AppliedCoupon,
  CouponItem,
  CouponType,
  PersonalizedPriceEstimate,
  PriceBaseline,
  SessionState,
  UserCouponWallet,
} from './contracts.js';

export const ESTIMATE_DISCLAIMER =
  '此价格按你本机券包估算，实际以拼多多结算页为准；CardRadar 不代下单、不代支付。';

/** 参与计算的平台级券类型（按抵扣优先级排序）。 */
export const PLATFORM_COUPON_ORDER: CouponType[] = [
  'platform_subsidy',
  'promo_general',
  'regional',
  'checkin',
  'egg_smash',
];

/**
 * 平台主券类型：这三类无论 `type` 是否相同、`stackable` 怎么标，
 * 都进入**同一个全局互斥池**，一笔订单最多只能生效 1 张（按抵扣金额择优）。
 */
export const PLATFORM_MAIN_COUPON_TYPES = new Set<CouponType>([
  'platform_subsidy',
  'promo_general',
  'regional',
]);

/** 小额红包类型：仅 `stackable === true` 时允许与主券叠加，且每类最多 1 张。 */
const STACKABLE_BONUS_TYPES: CouponType[] = ['checkin', 'egg_smash'];

/** M2.1/M2.2 明确不参与计算的券类型。 */
export const EXCLUDED_COUPON_TYPES: CouponType[] = ['shop', 'payment_instant'];

export interface EstimateInput {
  gameId: string;
  slug: string;
  title: string;
  baseline: PriceBaseline;
  wallet: UserCouponWallet | null;
  sessionState: SessionState;
  /** 计算时间，默认 `new Date()`。 */
  now?: Date;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** 券包指纹：`updatedAt` + 券 id 排序后哈希，用于判断预估价是否过期。 */
export function walletFingerprint(wallet: UserCouponWallet | null): string {
  if (!wallet) return 'empty';
  const ids = wallet.items.map((item) => item.id).sort();
  return createHash('sha256').update(`${wallet.updatedAt}|${ids.join(',')}`).digest('hex').slice(0, 16);
}

function isUsable(item: CouponItem, now: Date): boolean {
  if (item.status !== 'available') return false;
  const from = Date.parse(item.validFrom);
  const to = Date.parse(item.validTo);
  if (Number.isFinite(from) && now.getTime() < from) return false;
  if (Number.isFinite(to) && now.getTime() > to) return false;
  return true;
}

/** 单张券在给定基数下的抵扣金额。 */
export function couponDiscount(item: CouponItem, base: number): number {
  if (item.threshold > base) return 0;
  if (item.discountKind === 'fixed_amount') {
    return Math.max(0, item.amount ?? 0);
  }
  const percent = Math.max(0, Math.min(100, item.percent ?? 0));
  const raw = (base * percent) / 100;
  const capped = item.maxDiscount == null ? raw : Math.min(raw, item.maxDiscount);
  return Math.max(0, capped);
}

function describe(item: CouponItem, discount: number, base: number): string {
  const thresholdText = item.threshold > 0 ? `满 ${item.threshold} 减 ` : '无门槛立减 ';
  const baseText =
    item.discountKind === 'percent'
      ? `${thresholdText}${item.percent ?? 0}%（本次减 ${round2(discount)}，上限 ${
          item.maxDiscount == null ? '无' : item.maxDiscount
        }）`
      : `${thresholdText}${item.amount ?? 0}`;
  return `${item.title}：${baseText}，按基数 ${round2(base)} 计算`;
}

/**
 * 择优组合（真实拼多多结算口径）：
 * - `platform_subsidy` / `promo_general` / `regional` 全部属于平台主券互斥池，
 *   不管 `stackable` 怎么标、`type` 是否不同，一笔订单只保留抵扣金额最高的 1 张；
 *   同额时按 `PLATFORM_COUPON_ORDER` 优先级（`platform_subsidy > promo_general > regional`）。
 * - `checkin` / `egg_smash` 只有 `stackable === true` 才允许与主券叠加，且每类最多 1 张；
 *   `stackable === false` 的小额红包也进入主券互斥池择优，不与主券叠加。
 * - 命中主券的 `reason` 会写明被同池淘汰的券，避免用户误以为两张平台券都生效了。
 */
function selectCoupons(items: CouponItem[], base: number): AppliedCoupon[] {
  const rank = (type: CouponType): number => PLATFORM_COUPON_ORDER.indexOf(type);
  const candidates = items
    // ADR-4：店铺券即使被误标成平台券类型，只要 scope=shop 也一律不参与券后价。
    .filter((item) => item.scope !== 'shop')
    .filter((item) => PLATFORM_COUPON_ORDER.includes(item.type))
    .map((item) => ({ item, discount: couponDiscount(item, base) }))
    .filter((entry) => entry.discount > 0);

  type Candidate = (typeof candidates)[number];

  const inMainPool = (item: CouponItem): boolean =>
    PLATFORM_MAIN_COUPON_TYPES.has(item.type) ||
    (STACKABLE_BONUS_TYPES.includes(item.type) && !item.stackable);

  // 全局主券池：金额优先，同额按类型优先级，再按 id 稳定排序。
  const pool = candidates
    .filter((entry) => inMainPool(entry.item))
    .sort(
      (a, b) =>
        b.discount - a.discount ||
        rank(a.item.type) - rank(b.item.type) ||
        a.item.id.localeCompare(b.item.id),
    );
  const poolWinner = pool[0] ?? null;
  const poolLosers = pool.slice(1);

  // 可叠加的小额红包：每类最多 1 张；若同类型已作为主券池赢家生效，就不再叠第二张。
  const stackableWinners = STACKABLE_BONUS_TYPES.flatMap((type) => {
    if (poolWinner?.item.type === type) return [];
    const best = candidates
      .filter((entry) => entry.item.type === type && entry.item.stackable)
      .sort((a, b) => b.discount - a.discount || a.item.id.localeCompare(b.item.id))[0];
    return best ? [best] : [];
  }).sort((a, b) => rank(a.item.type) - rank(b.item.type));

  const ordered: Array<{ item: CouponItem; discount: number; losers: Candidate[] }> = [
    ...(poolWinner ? [{ ...poolWinner, losers: poolLosers }] : []),
    ...stackableWinners.map((entry) => ({ ...entry, losers: [] as Candidate[] })),
  ];

  const applied: AppliedCoupon[] = [];
  let total = 0;
  for (const entry of ordered) {
    const remainingBudget = round2(base - total);
    if (remainingBudget <= 0.01) break;
    const effective = Math.min(entry.discount, remainingBudget - 0.01);
    if (effective <= 0) continue;
    total = round2(total + effective);
    const loserText = entry.losers.map((loser) => `「${loser.item.title}」`).join('、');
    const mutexNote =
      entry.losers.length > 0 ? `；同池互斥已自动择优，未与${loserText}叠加` : '';
    applied.push({
      couponId: entry.item.id,
      type: entry.item.type,
      title: entry.item.title,
      discount: round2(effective),
      threshold: entry.item.threshold,
      thresholdSatisfied: true,
      reason: `${describe(entry.item, effective, base)}${mutexNote}`,
    });
  }
  return applied;
}

/** 纯函数：把公开基线与本机券包合并成个人预估价。 */
export function estimatePersonalizedPrice(input: EstimateInput): PersonalizedPriceEstimate {
  const now = input.now ?? new Date();
  const { baseline, wallet } = input;
  const fingerprint = walletFingerprint(wallet);
  const hasBoundWallet = wallet !== null && Boolean(wallet.updatedAt) && wallet.items.length > 0;
  const base: PersonalizedPriceEstimate = {
    gameId: input.gameId,
    slug: input.slug,
    title: input.title,
    baseline,
    walletFingerprint: fingerprint,
    applied: [],
    estimatedFinalPrice: null,
    estimatedSavings: 0,
    isPersonalized: hasBoundWallet,
    blockedReason: null,
    disclaimer: ESTIMATE_DISCLAIMER,
    computedAt: now.toISOString(),
  };

  if (baseline.subsidyPrice == null || !Number.isFinite(baseline.subsidyPrice)) {
    return { ...base, blockedReason: 'no_baseline_price' };
  }
  if (input.sessionState === 'NEED_VERIFY') {
    return { ...base, blockedReason: 'session_need_verify' };
  }
  if (!wallet || !wallet.updatedAt || wallet.items.length === 0) {
    return { ...base, blockedReason: 'wallet_not_synced' };
  }

  const usable = wallet.items
    .filter((item) => !EXCLUDED_COUPON_TYPES.includes(item.type))
    // ADR-4：`scope === 'shop'` 的券无论 type 标成什么都不得计入券后价。
    .filter((item) => item.scope !== 'shop')
    .filter((item) => isUsable(item, now));
  const applied = selectCoupons(usable, baseline.subsidyPrice);

  if (applied.length === 0) {
    return {
      ...base,
      blockedReason: 'no_eligible_coupon',
      estimatedFinalPrice: round2(baseline.subsidyPrice),
      estimatedSavings: 0,
    };
  }

  const totalDiscount = applied.reduce((sum, entry) => sum + entry.discount, 0);
  const finalPrice = round2(Math.max(baseline.subsidyPrice - totalDiscount, 0.01));
  return {
    ...base,
    isPersonalized: true,
    applied,
    estimatedFinalPrice: finalPrice,
    estimatedSavings: round2(Math.max(baseline.subsidyPrice - finalPrice, 0)),
    blockedReason: null,
  };
}
