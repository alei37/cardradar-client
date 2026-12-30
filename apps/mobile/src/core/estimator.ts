/**
 * 个人叠券预估（纯浏览器实现，零 Node 依赖）。
 *
 * 与主仓 `packages/pdd-core` 的估算口径 100% 一致：
 * - `platform_subsidy` / `promo_general` / `regional` 同属**全局平台主券互斥池**，
 *   一笔订单最多生效 1 张（按抵扣金额降序，同额按类型优先级）；
 * - `checkin` / `egg_smash` 只有 `stackable === true` 才允许与主券叠加，每类最多 1 张；
 *   `stackable === false` 时同样进入主券互斥池参与择优，不与主券叠加；
 * - 严格忽略 `scope === 'shop'` 的券与 `type === 'shop' | 'payment_instant'`；
 * - 只有 `status === 'available'`、`validFrom <= now <= validTo`、`threshold <= baselinePrice`
 *   的券才参与计算。
 *
 * 结果只在本机展示，不回传云端，也不代下单、不代支付。
 */
import type { MobileCouponItem, MobileCouponType, MobileWallet } from './types.ts';

/** 固定免责声明。 */
export const MOBILE_ESTIMATE_DISCLAIMER =
  '此价格按你本机券包估算，实际以拼多多结算页为准；CardRadar 不代下单、不代支付。';

/** 参与计算的平台级券类型（按抵扣优先级排序）。 */
export const MOBILE_PLATFORM_COUPON_ORDER: readonly MobileCouponType[] = [
  'platform_subsidy',
  'promo_general',
  'regional',
  'checkin',
  'egg_smash',
];

/** 平台主券类型：无论 `stackable` 怎么标，都进同一个全局互斥池。 */
export const MOBILE_PLATFORM_MAIN_COUPON_TYPES: ReadonlySet<MobileCouponType> = new Set<MobileCouponType>([
  'platform_subsidy',
  'promo_general',
  'regional',
]);

/** 小额红包类型：仅 `stackable === true` 时与主券叠加。 */
export const MOBILE_STACKABLE_BONUS_TYPES: readonly MobileCouponType[] = ['checkin', 'egg_smash'];

/** 明确不参与计算的券类型。 */
export const MOBILE_EXCLUDED_COUPON_TYPES: readonly MobileCouponType[] = ['shop', 'payment_instant'];

/** 单张券的生效说明（中文，直接展示给用户）。 */
export interface MobileAppliedCoupon {
  couponId: string;
  type: MobileCouponType;
  title: string;
  /** 本次实际抵扣金额（元，两位小数）。 */
  discount: number;
  threshold: number;
  thresholdSatisfied: boolean;
  reason: string;
}

/** 预估失败原因，`null` 表示估算成功（即使没有可用券）。 */
export type MobileEstimateBlockedReason =
  | 'no_baseline_price'
  | 'wallet_empty'
  | 'no_eligible_coupon'
  | null;

/** 个人叠券预估结果。 */
export interface MobilePriceEstimate {
  /** 叠券基数（当前公开最低价），无有效基数时为 `null`。 */
  baselinePrice: number | null;
  finalPrice: number | null;
  savings: number;
  applied: MobileAppliedCoupon[];
  blockedReason: MobileEstimateBlockedReason;
  disclaimer: string;
  computedAt: string;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** 单张券在给定基数下的抵扣金额（门槛不足时为 0）。 */
export function mobileCouponDiscount(item: MobileCouponItem, base: number): number {
  if (!Number.isFinite(base) || base <= 0) return 0;
  if (!Number.isFinite(item.threshold) || item.threshold > base) return 0;
  if (item.discountKind === 'fixed_amount') {
    return Math.max(0, item.amount ?? 0);
  }
  const percent = Math.max(0, Math.min(100, item.percent ?? 0));
  const raw = (base * percent) / 100;
  const capped = item.maxDiscount == null ? raw : Math.min(raw, item.maxDiscount);
  return Math.max(0, capped);
}

function isUsable(item: MobileCouponItem, now: Date): boolean {
  if (item.status !== 'available') return false;
  const from = Date.parse(item.validFrom);
  const to = Date.parse(item.validTo);
  if (Number.isFinite(from) && now.getTime() < from) return false;
  if (Number.isFinite(to) && now.getTime() > to) return false;
  return true;
}

function describe(item: MobileCouponItem, discount: number, base: number): string {
  const thresholdText = item.threshold > 0 ? `满 ${item.threshold} 减 ` : '无门槛立减 ';
  const baseText =
    item.discountKind === 'percent'
      ? `${thresholdText}${item.percent ?? 0}%（本次减 ${round2(discount)}，上限 ${
          item.maxDiscount == null ? '无' : item.maxDiscount
        }）`
      : `${thresholdText}${item.amount ?? 0}`;
  return `${item.title}：${baseText}，按基数 ${round2(base)} 计算`;
}

interface Candidate {
  item: MobileCouponItem;
  discount: number;
}

function selectCoupons(items: readonly MobileCouponItem[], base: number): MobileAppliedCoupon[] {
  const rank = (type: MobileCouponType): number => MOBILE_PLATFORM_COUPON_ORDER.indexOf(type);
  const candidates: Candidate[] = items
    // 店铺券即使被误标成平台券，只要 scope=shop 也一律不参与券后价。
    .filter((item) => item.scope !== 'shop')
    .filter((item) => MOBILE_PLATFORM_COUPON_ORDER.includes(item.type))
    .map((item) => ({ item, discount: mobileCouponDiscount(item, base) }))
    .filter((entry) => entry.discount > 0);

  const inMainPool = (item: MobileCouponItem): boolean =>
    MOBILE_PLATFORM_MAIN_COUPON_TYPES.has(item.type) ||
    (MOBILE_STACKABLE_BONUS_TYPES.includes(item.type) && !item.stackable);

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

  const stackableWinners = MOBILE_STACKABLE_BONUS_TYPES.flatMap((type) => {
    if (poolWinner?.item.type === type) return [];
    const best = candidates
      .filter((entry) => entry.item.type === type && entry.item.stackable)
      .sort((a, b) => b.discount - a.discount || a.item.id.localeCompare(b.item.id))[0];
    return best ? [best] : [];
  }).sort((a, b) => rank(a.item.type) - rank(b.item.type));

  const ordered: Array<{ item: MobileCouponItem; discount: number; losers: Candidate[] }> = [
    ...(poolWinner ? [{ ...poolWinner, losers: poolLosers }] : []),
    ...stackableWinners.map((entry) => ({ ...entry, losers: [] as Candidate[] })),
  ];

  const applied: MobileAppliedCoupon[] = [];
  let total = 0;
  for (const entry of ordered) {
    const remainingBudget = round2(base - total);
    if (remainingBudget <= 0.01) break;
    const effective = Math.min(entry.discount, remainingBudget - 0.01);
    if (effective <= 0) continue;
    total = round2(total + effective);
    const loserText = entry.losers.map((loser) => `「${loser.item.title}」`).join('、');
    const mutexNote = entry.losers.length > 0 ? `；同池互斥已自动择优，未与${loserText}叠加` : '';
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

/**
 * 把公开基线价与本机券包合并成个人预估价。
 *
 * @param baselinePrice 叠券基数（公开最低价 / 百亿补贴核实价），`null` 表示无有效报价。
 * @param wallet 本机券包；`null` 或无券时只返回基线价。
 * @param now 计算时间，默认当前时间（单测可注入）。
 */
export function estimateMobilePrice(
  baselinePrice: number | null,
  wallet: MobileWallet | null,
  now: Date = new Date(),
): MobilePriceEstimate {
  const base: MobilePriceEstimate = {
    baselinePrice:
      typeof baselinePrice === 'number' && Number.isFinite(baselinePrice) && baselinePrice > 0
        ? round2(baselinePrice)
        : null,
    finalPrice: null,
    savings: 0,
    applied: [],
    blockedReason: null,
    disclaimer: MOBILE_ESTIMATE_DISCLAIMER,
    computedAt: now.toISOString(),
  };

  if (base.baselinePrice == null) {
    return { ...base, blockedReason: 'no_baseline_price' };
  }
  if (!wallet || !Array.isArray(wallet.items) || wallet.items.length === 0) {
    return { ...base, finalPrice: base.baselinePrice, blockedReason: 'wallet_empty' };
  }

  const usable = wallet.items
    .filter((item) => !MOBILE_EXCLUDED_COUPON_TYPES.includes(item.type))
    // `scope === 'shop'` 的券无论 type 标成什么都不得计入券后价。
    .filter((item) => item.scope !== 'shop')
    .filter((item) => isUsable(item, now));

  const applied = selectCoupons(usable, base.baselinePrice);
  if (applied.length === 0) {
    return { ...base, finalPrice: base.baselinePrice, blockedReason: 'no_eligible_coupon' };
  }

  const totalDiscount = applied.reduce((sum, entry) => sum + entry.discount, 0);
  const finalPrice = round2(Math.max(base.baselinePrice - totalDiscount, 0.01));
  return {
    ...base,
    finalPrice,
    savings: round2(Math.max(base.baselinePrice - finalPrice, 0)),
    applied,
    blockedReason: null,
  };
}
