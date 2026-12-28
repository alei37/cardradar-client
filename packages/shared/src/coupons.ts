import { round2 } from './price.js';

/**
 * 拼多多「百亿补贴」里卡带能直用的平台券。
 *
 * 真实结算规则（2026-12-28 App 实拍核对）：
 *   - 百亿会员券 / 百亿积分券 / 百亿消费券 / 地区补贴券 / 大促平台券
 *     全部属于 `platform_main` 平台主券池，**同一笔订单只能生效 1 张**，系统自动取省钱最多的。
 *   - 商家侧店铺券 / 商品立减属于 `shop_promo`，是否开放因商品而异，可与 1 张平台主券叠加。
 *   - 收银台支付立减属于 `payment_instant`，结算最后一步叠加，通常只有几元。
 *   - 普通「省钱月卡」通用满减券在百亿补贴商品上通常不适用。
 *
 * 档位按 2026-12-28 拼多多 App 实拍核对：全部是「单买直用」的券，
 * 页面价没到门槛就是没到，默认不做凑单折算（见 `couponSaving` 的 `allowProrate`）。
 *   - V3 会员：满 300 减 50（积分兑换）、满 300 减 40（券包免费领）、满 999 减 99
 *   - 积分券（全员可换）：满 200 减 30、满 100 减 15、满 30 减 5、无门槛减 5
 *   - 百亿消费券：8.5 折、9 折（各自最高减 50，部分指定商品可用）
 * 店铺券 / 月卡券 / 限时折扣券（7 折、7.5 折等）不在这里计入，
 * 它们是否可用因商品而异，页面会提示以结算页为准。
 */
export type PlatformCouponPool = 'platform_main' | 'shop_promo' | 'payment_instant';

/** `universal` = 全商品通用；`partial` = 仅部分指定商品可用（如百亿消费券 8.5/9 折）。 */
export type PlatformCouponAvailability = 'universal' | 'partial';

/** 券的归属类别：百亿会员券 / 积分券 / 百亿消费券。 */
export type PlatformCouponCategory = 'member_v3' | 'points' | 'consumption';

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
  /** 券所属的结算层级。同一 `platform_main` 池内的券严格互斥，一单只能生效 1 张。 */
  pool: PlatformCouponPool;
  /** 全商品通用，还是仅部分指定商品可用。 */
  availability: PlatformCouponAvailability;
  /** 百亿会员券 / 积分券 / 百亿消费券。 */
  category: PlatformCouponCategory;
}

/** 平台主券互斥池的统一口径说明。 */
export const PLATFORM_MAIN_POOL_NOTE =
  '百亿会员券、百亿消费券与积分券同属平台主券池，一单仅 1 张生效，不可叠加';

export const SUBSIDY_PLATFORM_COUPONS: PlatformCouponRule[] = [
  {
    id: 'v3-300-50',
    label: 'V3 满300减50',
    threshold: 300,
    amount: 50,
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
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
    prorated: false,
    requirement: '百亿消费券页领取（最高减50，部分指定商品可用）',
    pool: 'platform_main',
    availability: 'partial',
    category: 'consumption',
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
  /**
   * 仅在全商品通用的百亿会员券 / 积分券里取最优（不含仅部分商品可用的百亿消费券）。
   * 用于给用户一个「不挑商品也能拿到」的保底参考价。
   */
  universalCoupon: AppliedCoupon | null;
  /** 平台主券池互斥说明，UI 必须随价格一起展示。 */
  exclusivityNote: string;
}

export interface CouponSavingOptions {
  /** 页面价没到门槛时，是否按 页面价/门槛 折算（凑单参考口径），默认 false。 */
  allowProrate?: boolean;
}

/** 被自动排斥 / 不可用的券及其中文原因。 */
export interface CouponConflict {
  id: string;
  label: string;
  reason: string;
}

export interface CouponSelectionExtras {
  /** 可选：商家侧店铺券 / 商品立减（元）。 */
  shopDiscount?: number;
  /** 可选：收银台支付立减（元），结算最后一步叠加。 */
  paymentDiscount?: number;
  /** 默认 `subsidy`（百亿补贴商品）；`regular` 时百亿补贴平台券全部不可用。 */
  shopKind?: PriceShopKind;
}

export interface CouponSelectionResult {
  basePrice: number;
  shopKind: PriceShopKind;
  /** 本单唯一生效的平台主券（互斥池择优结果）；没有可用券时为 null。 */
  applied: AppliedCoupon | null;
  /** 同属平台主券池、因互斥被自动排斥的券（已勾选且本来可用）。 */
  conflicts: CouponConflict[];
  /** 已勾选但本单不可用的券（未达门槛 / 普通店铺不可用）。 */
  unavailable: CouponConflict[];
  /** 全商品通用的百亿会员券 / 积分券里的最优一张（保底口径）。 */
  universalCoupon: AppliedCoupon | null;
  /** 通用券保底到手价（已计入可选的店铺立减 / 支付立减）。 */
  universalPrice: number;
  /** 指定商品可用的百亿消费券里的最优一张。 */
  consumptionCoupon: AppliedCoupon | null;
  /** 指定商品消费券到手价；没勾选可用消费券时为 null。 */
  consumptionPrice: number | null;
  /** 生效的商家侧店铺立减（元）。 */
  shopDiscount: number;
  /** 生效的收银台支付立减（元）。 */
  paymentDiscount: number;
  /** 最优平台主券 + 店铺立减 + 支付立减后的参考到手价。 */
  bestPrice: number;
  saving: number;
  /** 平台主券池互斥说明。 */
  exclusivityNote: string;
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

function normalizeDiscount(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return round2(value);
}

/** 平台主券 → 商家立减 → 支付立减，按顺序跨层叠加，且不把价格减成负数。 */
function netPriceAfterLayers(
  basePrice: number,
  couponSaving: number,
  shopDiscount: number,
  paymentDiscount: number,
): number {
  const total = Math.min(basePrice, couponSaving + shopDiscount + paymentDiscount);
  return round2(Math.max(0, basePrice - total));
}

/**
 * 真实结算口径的叠券试算（纯函数）。
 *
 * - 所有百亿会员券 / 积分券 / 百亿消费券都同属 `platform_main` 主券池：
 *   无论用户勾了几张、`stackable` 怎么标，**本单最多只生效 1 张**，按实际抵扣金额从高到低择优
 *   （同额按券表顺序）。其余已勾选且本来可用的券进入 `conflicts`，并给出中文互斥说明。
 * - 商家侧 `shopDiscount` 与收银台 `paymentDiscount` 属于不同层级，允许与那 1 张主券叠加。
 * - `shopKind === 'regular'`（普通店铺）时，百亿补贴平台券全部不可用，记入 `unavailable`。
 */
export function evaluateCouponSelection(
  basePrice: number,
  selectedIds: readonly string[],
  extras: CouponSelectionExtras = {},
): CouponSelectionResult | null {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return null;
  const shopKind = extras.shopKind ?? 'subsidy';
  const shopDiscount = normalizeDiscount(extras.shopDiscount);
  const paymentDiscount = normalizeDiscount(extras.paymentDiscount);
  const selected = new Set(selectedIds);

  const unavailable: CouponConflict[] = [];
  const candidates: Array<{ rule: PlatformCouponRule; index: number; saving: number }> = [];
  SUBSIDY_PLATFORM_COUPONS.forEach((rule, index) => {
    if (!selected.has(rule.id)) return;
    if (shopKind === 'regular') {
      unavailable.push({
        id: rule.id,
        label: rule.label,
        reason: '普通店铺不适用百亿补贴平台券',
      });
      return;
    }
    const saving = couponSaving(rule, basePrice);
    if (saving <= 0) {
      unavailable.push({
        id: rule.id,
        label: rule.label,
        reason:
          rule.threshold > 0
            ? `未达到满 ${rule.threshold} 元门槛，本单不生效`
            : '当前页面价下不产生抵扣',
      });
      return;
    }
    candidates.push({ rule, index, saving });
  });

  // 主券池内按省钱金额降序；同额按券表顺序（与 bestStackPrice 的平手规则一致）。
  candidates.sort((a, b) => b.saving - a.saving || a.index - b.index);
  const winner = candidates[0] ?? null;
  const conflicts: CouponConflict[] = candidates.slice(1).map((entry) => ({
    id: entry.rule.id,
    label: entry.rule.label,
    reason: `与「${winner?.rule.label ?? ''}」同属百亿平台主券池，不可叠加，已自动保留更省钱的一张`,
  }));

  const universal = candidates.find((entry) => entry.rule.availability === 'universal') ?? null;
  const consumption = candidates.find((entry) => entry.rule.category === 'consumption') ?? null;

  const toApplied = (entry: { rule: PlatformCouponRule; saving: number }): AppliedCoupon => ({
    id: entry.rule.id,
    label: entry.rule.label,
    saving: entry.saving,
    requiresTopUp: false,
    requirement: entry.rule.requirement,
  });

  const applied = winner ? toApplied(winner) : null;
  const bestPrice = netPriceAfterLayers(
    basePrice,
    winner?.saving ?? 0,
    shopDiscount,
    paymentDiscount,
  );

  return {
    basePrice,
    shopKind,
    applied,
    conflicts,
    unavailable,
    universalCoupon: universal ? toApplied(universal) : null,
    universalPrice: netPriceAfterLayers(
      basePrice,
      universal?.saving ?? 0,
      shopDiscount,
      paymentDiscount,
    ),
    consumptionCoupon: consumption ? toApplied(consumption) : null,
    consumptionPrice: consumption
      ? netPriceAfterLayers(basePrice, consumption.saving, shopDiscount, paymentDiscount)
      : null,
    shopDiscount,
    paymentDiscount,
    bestPrice,
    saving: round2(basePrice - bestPrice),
    exclusivityNote: PLATFORM_MAIN_POOL_NOTE,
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
      universalCoupon: null,
      exclusivityNote: PLATFORM_MAIN_POOL_NOTE,
      note: '普通店铺不适用百亿补贴平台券；页面价再叠店铺券/平台通用券以结算页为准。',
    };
  }
  const directOptions = directCouponOptions(basePrice);
  const best = directOptions[0] ?? null;
  const bestRule = best ? SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === best.id) : null;
  const universalCoupon =
    directOptions.find(
      (option) =>
        SUBSIDY_PLATFORM_COUPONS.find((rule) => rule.id === option.id)?.availability === 'universal',
    ) ?? null;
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
    universalCoupon,
    exclusivityNote: PLATFORM_MAIN_POOL_NOTE,
    note: best
      ? `按 ${best.label} 计算的参考到手价，条件：${best.requirement}；${
          bestRule?.availability === 'partial'
            ? '该消费券仅部分指定商品可用，不支持时以通用券保底价为准；'
            : ''
        }${PLATFORM_MAIN_POOL_NOTE}；以结算页为准。`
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
