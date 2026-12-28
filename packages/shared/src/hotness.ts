import type { Platform, PopularityTier, PublisherParty } from './types.js';

/**
 * 综合热门度（hotScore）的输入信号。
 *
 * 所有字段都允许缺失：缺省值按 0 / false 处理，保证离线试算与老数据不会产生 NaN。
 * `nowMs` 只用于发售时效计算，显式注入后算法是完全确定性的纯函数。
 */
export interface HotnessInput {
  platform?: Platform | null;
  releaseDate?: string | null;
  metacriticScore?: number | null;
  /** 兼容直接传入 Game.metacritic。 */
  metacritic?: { score?: number | null } | null;
  party?: PublisherParty | null;
  /** 兼容布尔写法；优先级高于 party。 */
  firstParty?: boolean | null;
  popularity?: PopularityTier | null;
  featured?: boolean | null;
  /** 社区历史好价记录（小黑盒《Switch 好价卡带》）里被提及的条数。 */
  communityMentions?: number | null;
  /** 站内玩家提交的爆料条数。 */
  tipCount?: number | null;
  /** 当前仍在售的活跃商品 / 有效报价数。 */
  offerCount?: number | null;
  /** 是否已有核实的百亿补贴价。 */
  hasSubsidyPrice?: boolean | null;
  /** 拼多多销量文本解析出的最大销量。 */
  maxSalesCount?: number | null;
  /** 当前好价是否已经贴近收录以来的历史最低价。 */
  nearHistoricalLow?: boolean | null;
  /** 计算时效用的“现在”，默认 Date.now()。 */
  nowMs?: number | null;
}

export interface HotnessBreakdown {
  community: number;
  market: number;
  quality: number;
  momentum: number;
}

export interface HotnessResult {
  /** 0–100，保留 1 位小数。 */
  score: number;
  tier: 'hot' | 'normal' | 'niche';
  breakdown: HotnessBreakdown;
}

/** 四大维度权重，总和 100。 */
export const HOTNESS_WEIGHTS = {
  community: 34,
  market: 26,
  quality: 18,
  momentum: 22,
} as const;

/** 没有任何社区讨论、也没有任何在售报价时，口碑分乘以该系数（防冷门高分霸榜）。 */
export const COLD_QUALITY_FACTOR = 0.45;

const COMMUNITY_MENTIONS_FULL = 240;
const COMMUNITY_TIPS_FULL = 40;
const MARKET_OFFERS_FULL = 24;
const MARKET_SALES_FULL = 100_000;
const METACRITIC_MIN = 60;
const METACRITIC_MAX = 98;
const RECENCY_WINDOW_MONTHS = 18;
const MS_PER_MONTH = 30.4375 * 24 * 60 * 60 * 1000;

function positive(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 对数平滑：把长尾计数压进 0–1，同时保持“越多越热”的单调性。 */
function logScale(count: number, fullAt: number): number {
  if (count <= 0 || fullAt <= 0) return 0;
  return clamp01(Math.log1p(count) / Math.log1p(fullAt));
}

const SALES_UNITS: Record<string, number> = {
  '亿': 100_000_000,
  '万': 10_000,
  '千': 1_000,
  w: 10_000,
  W: 10_000,
  k: 1_000,
  K: 1_000,
};

/**
 * 解析拼多多中文销量文本。
 *
 * 支持「已拼10万+」「总售2.5万」「已拼3000+」「已拼860件」「5000+」「1.2w+」等格式；
 * 无法识别、空值或负数一律返回 0。
 */
export function parseSalesCount(salesText?: string | null): number {
  if (salesText == null) return 0;
  const text = String(salesText).replace(/[,，\s]/g, '');
  if (!text) return 0;
  const match = text.match(/(-?\d+(?:\.\d+)?)(亿|万|千|[wWkK])?/);
  if (!match) return 0;
  const value = Number.parseFloat(match[1] ?? '');
  if (!Number.isFinite(value) || value <= 0) return 0;
  const unit = match[2];
  const multiplier = unit ? SALES_UNITS[unit] ?? 1 : 1;
  const result = Math.round(value * multiplier);
  return Number.isFinite(result) && result > 0 ? result : 0;
}

/**
 * 多信号综合热门度。
 *
 * ① 社区热度与讨论度（0–34）：历史提及 log1p 平滑（22）+ 站内爆料（12）。
 * ② 拼多多市场供给与销量（0–26）：在售报价 log1p 平滑（14）+ 核实百补（4）
 *    + 解析销量 log1p 平滑（5）+ 贴近史低（3）。
 * ③ 口碑质量（0–18）：Metacritic 60–98 线性映射；无社区讨论且无在售报价时打 4.5 折。
 * ④ 新作时效与系列基本盘（0–22）：Switch 2（6）+ 近 18 个月发售（8）
 *    + 任天堂第一方（5）+ 原目录 hot（2）/ featured（1）轻量校准。
 */
export function computeHotScore(input: HotnessInput = {}): HotnessResult {
  const mentions = positive(input.communityMentions);
  const tips = positive(input.tipCount);
  const offers = positive(input.offerCount);
  const sales = positive(input.maxSalesCount);

  // ① 社区热度与讨论度
  const community = Math.min(
    HOTNESS_WEIGHTS.community,
    22 * logScale(mentions, COMMUNITY_MENTIONS_FULL) +
      12 * logScale(tips, COMMUNITY_TIPS_FULL),
  );

  // ② 拼多多市场供给与销量
  const market = Math.min(
    HOTNESS_WEIGHTS.market,
    14 * logScale(offers, MARKET_OFFERS_FULL) +
      (input.hasSubsidyPrice ? 4 : 0) +
      5 * logScale(sales, MARKET_SALES_FULL) +
      (input.nearHistoricalLow ? 3 : 0),
  );

  // ③ 口碑质量（含冷门防霸榜调节）
  const metacritic = positive(input.metacriticScore ?? input.metacritic?.score ?? null);
  const qualityBase =
    clamp01((metacritic - METACRITIC_MIN) / (METACRITIC_MAX - METACRITIC_MIN)) *
    HOTNESS_WEIGHTS.quality;
  const isCold = mentions === 0 && tips === 0 && offers === 0;
  const quality = isCold ? qualityBase * COLD_QUALITY_FACTOR : qualityBase;

  // ④ 平台新作时效与系列基本盘
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const releaseMs = input.releaseDate ? Date.parse(input.releaseDate) : Number.NaN;
  let recency = 0;
  if (Number.isFinite(releaseMs)) {
    const months = (nowMs - releaseMs) / MS_PER_MONTH;
    if (months < 0) {
      // 尚未发售的新作同样享受完整新作权重。
      recency = 8;
    } else if (months <= RECENCY_WINDOW_MONTHS) {
      recency = 8 * (1 - months / RECENCY_WINDOW_MONTHS);
    }
  }
  const firstParty =
    typeof input.firstParty === 'boolean' ? input.firstParty : input.party === 'first_party';
  const momentum = Math.min(
    HOTNESS_WEIGHTS.momentum,
    (input.platform === 'switch2' ? 6 : 0) +
      recency +
      (firstParty ? 5 : 0) +
      (input.popularity === 'hot' ? 2 : 0) +
      (input.featured ? 1 : 0),
  );

  const breakdown: HotnessBreakdown = {
    community: round1(community),
    market: round1(market),
    quality: round1(quality),
    momentum: round1(momentum),
  };
  const score = round1(
    Math.min(
      100,
      breakdown.community + breakdown.market + breakdown.quality + breakdown.momentum,
    ),
  );
  const tier: HotnessResult['tier'] = score >= 40 ? 'hot' : score >= 20 ? 'normal' : 'niche';
  return { score, tier, breakdown };
}
