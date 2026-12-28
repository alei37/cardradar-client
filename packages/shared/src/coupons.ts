import { round2 } from './price.js';

/**
 * 拼多多卡带可用的平台券（彼此互斥：同一单只能生效一张，取优惠最大的）。
 * 这里只建模「当前普遍能在游戏卡带上用到的平台券」：
 *   - 百亿补贴积分券：V3 满 300 减 50、满 200 减 30、满 1000 减 100
 *   - 百亿补贴 85 折券（最高减 50，拼多多指定商品可用）
 * 店铺券 / 月卡券 / 限时折扣券（7 折、7.5 折等）不在这里计入，
 * 它们是否可用因商品而异，页面会提示以结算页为准。
 */
export interface PlatformCouponRule {
  id: string;
  label: string;
  /** 满多少可用；0 表示无门槛。 */
  threshold: number;
  /** 固定减多少（percent 存在时不用）。 */
  amount: number;
  /** 折扣减免比例，0.15 = 85 折减 15%。 */
  percent?: number;
  /** 折扣封顶（元）。 */
  cap?: number;
  /** 页面价低于门槛时，是否按 页面价 / 门槛 折算（凑单法）。 */
  prorated: boolean;
  /** 领取条件，给用户看清楚前提。 */
  requirement: string;
}

export const SUBSIDY_PLATFORM_COUPONS: PlatformCouponRule[] = [
  {
    id: 'v3-300-50',
    label: 'V3 满300减50',
    threshold: 300,
    amount: 50,
    prorated: true,
    requirement: 'V3 会员 + 500 积分兑换',
  },
  {
    id: 'points-200-30',
    label: '满200减30',
    threshold: 200,
    amount: 30,
    prorated: true,
    requirement: '300 积分兑换',
  },
  {
    id: 'points-1000-100',
    label: '满1000减100',
    threshold: 1000,
    amount: 100,
    prorated: true,
    requirement: '700 积分兑换',
  },
  {
    id: 'subsidy-85',
    label: '百亿补贴 85 折券',
    threshold: 0,
    amount: 0,
    percent: 0.15,
    cap: 50,
    prorated: false,
    requirement: '百亿补贴页面领取（拼多多指定商品可用）',
  },
];

export type PriceShopKind = 'subsidy' | 'regular';

export interface AppliedCoupon {
  id: string;
  label: string;
  saving: number;
  /** 页面价没到门槛、需要凑单到门槛才拿得到这个优惠。 */
  requiresTopUp: boolean;
  requirement: string;
}

export interface StackedPrice {
  /** 页面展示价（百亿补贴价 / 普通店铺展示价）。 */
  basePrice: number;
  /** 叠加平台券后的参考到手价。 */
  stackedPrice: number;
  saving: number;
  coupon: AppliedCoupon | null;
  shopKind: PriceShopKind;
  /** 口径说明。 */
  note: string;
}

export function couponSaving(rule: PlatformCouponRule, basePrice: number): number {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return 0;
  if (rule.threshold > 0 && basePrice < rule.threshold) {
    if (!rule.prorated) return 0;
    // 凑单折算：$basePrice 在 $threshold 的订单里按占比分到 优惠 × (页面价/门槛)。
    return round2((basePrice / rule.threshold) * rule.amount);
  }
  if (rule.percent != null) {
    const raw = basePrice * rule.percent;
    const capped = rule.cap != null ? Math.min(raw, rule.cap) : raw;
    return round2(Math.min(capped, basePrice));
  }
  return round2(Math.min(rule.amount, basePrice));
}

/**
 * 计算「叠加当前可用最高平台券」后的理论到手价。
 * - 百亿补贴：从积分券 / 85 折券里取优惠最大的一张；低于门槛的积分券按凑单折算。
 * - 普通店铺：百亿补贴积分券不可用，返回页面价，并提示店铺券/平台通用券以结算页为准。
 */
export function bestStackPrice(
  basePrice: number | null | undefined,
  shopKind: PriceShopKind,
): StackedPrice | null {
  if (basePrice == null || !Number.isFinite(basePrice) || basePrice <= 0) return null;
  if (shopKind === 'regular') {
    return {
      basePrice,
      stackedPrice: basePrice,
      saving: 0,
      coupon: null,
      shopKind,
      note: '普通店铺不适用百亿补贴积分券；页面价再叠店铺券/平台通用券以结算页为准。',
    };
  }
  let best: AppliedCoupon | null = null;
  for (const rule of SUBSIDY_PLATFORM_COUPONS) {
    const saving = couponSaving(rule, basePrice);
    if (saving <= 0) continue;
    if (!best || saving > best.saving) {
      const requiresTopUp = rule.threshold > 0 && basePrice < rule.threshold;
      best = {
        id: rule.id,
        label: requiresTopUp ? `${rule.label}（凑单折算）` : rule.label,
        saving,
        requiresTopUp,
        requirement: rule.requirement,
      };
    }
  }
  const saving = best?.saving ?? 0;
  return {
    basePrice,
    stackedPrice: round2(basePrice - saving),
    saving,
    coupon: best,
    shopKind,
    note: best
      ? `按 ${best.label} 计算的参考到手价，条件：${best.requirement}；以结算页为准。`
      : '暂无可用平台券，按页面价展示。',
  };
}

/** 给价格对象补上叠券字段（供服务端在返回前统一调用）。 */
export function withStackedFields<T extends { finalPrice?: number | null; subsidyVerified?: boolean; verifiedSubsidy?: boolean }>(
  target: T,
): T & { stackedPrice?: number | null; stackedSaving?: number | null; stackedCoupon?: string | null } {
  const isSubsidy = target.subsidyVerified ?? target.verifiedSubsidy ?? false;
  const stacked = bestStackPrice(target.finalPrice, isSubsidy ? 'subsidy' : 'regular');
  if (!stacked) return { ...target, stackedPrice: null, stackedSaving: null, stackedCoupon: null };
  return {
    ...target,
    stackedPrice: stacked.stackedPrice,
    stackedSaving: stacked.saving,
    stackedCoupon: stacked.coupon?.label ?? null,
  };
}
