import { round2 } from './price.js';

/**
 * 拼多多「百亿补贴」里卡带能直用的平台券（彼此互斥：同一单只能生效一张，取优惠最大的）。
 * 档位按 2026-12-28 拼多多 App 实拍核对：全部是「单买直用」的券，
 * 页面价没到门槛就是没到，默认不做凑单折算（见 `couponSaving` 的 `allowProrate`）。
 *   - V3 会员：满 300 减 50（积分兑换）、满 300 减 40（券包免费领）、满 999 减 99
 *   - 积分券（全员可换）：满 200 减 30、满 100 减 15、满 30 减 5、无门槛减 5
 *   - 百亿消费券：8.5 折、9 折（各自最高减 50，部分指定商品可用）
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
  /**
   * 页面价低于门槛时，是否默认按 页面价 / 门槛 折算（凑单口径）。
   * 真实直用券一律 false：没到门槛就不减，凑单折算只在显式要求时才算。
   */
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
    prorated: false,
    requirement: 'V3 会员 + 500 积分兑换（每周2次）',
  },
  {
    id: 'v3-300-40',
    label: 'V3 满300减40',
    threshold: 300,
    amount: 40,
    prorated: false,
    requirement: 'V3 限时大额券包免费领',
  },
  {
    id: 'points-200-30',
    label: '满200减30',
    threshold: 200,
    amount: 30,
    prorated: false,
    requirement: '300 积分兑换（全员可换，每周2次）',
  },
  {
    id: 'points-100-15',
    label: '满100减15',
    threshold: 100,
    amount: 15,
    prorated: false,
    requirement: '150 积分兑换（全员可换，每周2次）',
  },
  {
    id: 'points-30-5',
    label: '满30减5',
    threshold: 30,
    amount: 5,
    prorated: false,
    requirement: '50 积分兑换（全员可换，每周2次）',
  },
  {
    id: 'points-0-5',
    label: '无门槛减5',
    threshold: 0,
    amount: 5,
    prorated: false,
    requirement: '100 积分兑换（每晚21:00抢）',
  },
  {
    id: 'v3-999-99',
    label: 'V3 满999减99',
    threshold: 999,
    amount: 99,
    prorated: false,
    requirement: 'V3 会员 + 700 积分兑换（多张合买可用）',
  },
  {
    id: 'subsidy-85',
    label: '百亿消费券 8.5 折',
    threshold: 0,
    amount: 0,
    percent: 0.15,
    cap: 50,
    prorated: false,
    requirement: '百亿消费券页领取（最高减50，部分指定商品可用）',
  },
  {
    id: 'subsidy-90',
    label: '百亿消费券 9 折',
    threshold: 0,
    amount: 0,
    percent: 0.1,
    cap: 50,
    prorated: false,
    requirement: '百亿消费券页领取（最高减50，部分指定商品可用）',
  },
];

export type PriceShopKind = 'subsidy' | 'regular';

export interface AppliedCoupon {
  id: string;
  label: string;
  saving: number;
  /** 页面价没到门槛、需要凑单到门槛才拿得到这个优惠。直用券恒为 false。 */
  requiresTopUp: boolean;
  requirement: string;
}

/** 可选「凑单满 targetThreshold 折算参考」，只是提示，不参与主到手价。 */
export interface TopUpOption extends AppliedCoupon {
  /** 还差多少元到门槛：round2(targetThreshold - basePrice)。 */
  topUpGap: number;
  /** 凑单目标门槛。 */
  targetThreshold: number;
  /** 按占比折算后的参考到手价，绝不覆盖主 stackedPrice。 */
  stackedPrice: number;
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
  /** 当前价位所有真正可直用的平台券方案，按 saving 降序（平手按券表顺序）。 */
  directOptions: AppliedCoupon[];
  /** 可选凑单参考（仅百亿补贴 ¥150–¥299），不覆盖主 stackedPrice。 */
  topUpOption: TopUpOption | null;
}

export interface CouponSavingOptions {
  /** 页面价没到门槛时，是否按 页面价/门槛 折算（凑单参考口径），默认 false。 */
  allowProrate?: boolean;
}

/**
 * 单张平台券在当前页面价下能省多少。
 * 默认只算「真正达到门槛」的直用：`threshold > 0 && basePrice < threshold` 直接返回 0。
 * 只有 `options.allowProrate === true` 或券本身 `prorated === true`（且 `amount > 0`）时，
 * 才按 `(basePrice / threshold) * amount` 折算凑单参考值。
 */
export function couponSaving(
  rule: PlatformCouponRule,
  basePrice: number,
  options?: CouponSavingOptions,
): number {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return 0;
  if (rule.threshold > 0 && basePrice < rule.threshold) {
    const prorate = options?.allowProrate === true || rule.prorated === true;
    if (!prorate || rule.amount <= 0) return 0;
    // 凑单折算：basePrice 在 threshold 的订单里按占比分到 amount × (页面价/门槛)。
    return round2((basePrice / rule.threshold) * rule.amount);
  }
  if (rule.percent != null) {
    const raw = basePrice * rule.percent;
    const capped = rule.cap != null ? Math.min(raw, rule.cap) : raw;
    return round2(Math.min(capped, basePrice));
  }
  return round2(Math.min(rule.amount, basePrice));
}

/** 当前价位所有达到门槛、可直用的方案，按 saving 降序（平手保持券表顺序）。 */
function directCouponOptions(basePrice: number): AppliedCoupon[] {
  return SUBSIDY_PLATFORM_COUPONS.map((rule, index) => ({
    rule,
    index,
    saving: couponSaving(rule, basePrice),
  }))
    .filter((item) => item.saving > 0)
    .sort((a, b) => b.saving - a.saving || a.index - b.index)
    .map((item) => ({
      id: item.rule.id,
      label: item.rule.label,
      saving: item.saving,
      requiresTopUp: false,
      requirement: item.rule.requirement,
    }));
}

/** ¥150–¥299 的百亿补贴卡带，给一条「凑单满 300」的折算参考（基于 V3 满300减50）。 */
function buildTopUpOption(basePrice: number): TopUpOption | null {
  const rule = SUBSIDY_PLATFORM_COUPONS.find((item) => item.id === 'v3-300-50');
  if (!rule) return null;
  const saving = couponSaving(rule, basePrice, { allowProrate: true });
  if (saving <= 0) return null;
  return {
    id: rule.id,
    label: `${rule.label}（凑单折算）`,
    saving,
    requiresTopUp: true,
    requirement: rule.requirement,
    topUpGap: round2(rule.threshold - basePrice),
    targetThreshold: rule.threshold,
    stackedPrice: round2(basePrice - saving),
  };
}

/**
 * 计算「叠加当前可用最高平台券」后的理论到手价。
 * - 百亿补贴：只在**当前页面价真正达到门槛的直用券**里取省钱最多的一张（平手取券表靠前的），
 *   同时给出全部直用备选 directOptions；¥150–¥299 另外给一条可选凑单参考 topUpOption。
 * - 普通店铺：百亿补贴平台券不可用，返回页面价，并提示店铺券/平台通用券以结算页为准。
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
      directOptions: [],
      topUpOption: null,
      note: '普通店铺不适用百亿补贴平台券；页面价再叠店铺券/平台通用券以结算页为准。',
    };
  }
  const directOptions = directCouponOptions(basePrice);
  const best = directOptions[0] ?? null;
  const saving = best?.saving ?? 0;
  const topUpOption = basePrice >= 150 && basePrice < 300 ? buildTopUpOption(basePrice) : null;
  return {
    basePrice,
    stackedPrice: round2(basePrice - saving),
    saving,
    coupon: best,
    shopKind,
    directOptions,
    topUpOption,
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
