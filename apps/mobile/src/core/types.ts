/**
 * 移动端本地类型：全部数据只落在本机，不随公开快照上报。
 *
 * 设计约束：
 * 1. 这里的字段必须与桌面端本机备份格式保持兼容（同一份 JSON 可双向导入导出），
 *    因此券、心愿单、收藏柜都不额外携带展示用字段，展示所需信息从公开快照里取。
 * 2. 备份结构中不允许出现任何凭证字段（Token / Cookie / Secret / Password / Authorization），
 *    同步与导出前都会递归剥离。
 */
import type {
  CardType,
  Game,
  GamePriceSummary,
  PriceObservationInput,
} from '@cardradar/shared';

// ---------------------------------------------------------------------------
// 1. 券与券包
// ---------------------------------------------------------------------------

/** 券类型（顺序即叠加优先级；`shop` / `payment_instant` 不参与券后价）。 */
export type MobileCouponType =
  | 'platform_subsidy'
  | 'promo_general'
  | 'regional'
  | 'checkin'
  | 'egg_smash'
  | 'shop'
  | 'payment_instant';

/** 券的形态：满减（固定金额）或折扣（百分比，可带封顶）。 */
export type MobileCouponDiscountKind = 'fixed_amount' | 'percent';

/** 券的适用范围。 */
export type MobileCouponScope = 'all' | 'category' | 'product' | 'shop' | 'region';

/** 券在券包中的状态。 */
export type MobileCouponStatus = 'available' | 'used' | 'expired' | 'pending_claim' | 'claim_failed';

/** 领券入口，与页面一一对应。 */
export type MobileClaimEntry =
  | 'brand_subsidy_activity'
  | 'coupon_center'
  | 'checkin_page'
  | 'egg_smash_page'
  | 'monthly_card'
  | 'personal_center';

/** 一张本机券。金额单位统一为元。 */
export interface MobileCouponItem {
  id: string;
  type: MobileCouponType;
  title: string;
  discountKind: MobileCouponDiscountKind;
  amount: number | null;
  percent: number | null;
  maxDiscount: number | null;
  /** 使用门槛（满 X 元可用），0 表示无门槛。 */
  threshold: number;
  scope: MobileCouponScope;
  scopeRefs: string[];
  regionCode: string | null;
  shopId: string | null;
  validFrom: string;
  validTo: string;
  claimedAt: string | null;
  status: MobileCouponStatus;
  sourceEntry: MobileClaimEntry;
  /** 是否可与主券叠加（仅小额红包在 `true` 时参与叠加）。 */
  stackable: boolean;
  requiresVerify: boolean;
}

/** 本机券包，脱敏后的账号标签 + 券列表。 */
export interface MobileWallet {
  accountLabel: string;
  updatedAt: string;
  items: MobileCouponItem[];
}

// ---------------------------------------------------------------------------
// 2. 心愿单 / 收藏柜
// ---------------------------------------------------------------------------

/** 心愿单条目：目标价 + 可选备注，字段与桌面端同构。 */
export interface MobileWishlistItem {
  slug: string;
  targetPrice: number;
  note?: string;
  addedAt?: string;
}

/** 收藏柜状态。 */
export type MobileCollectionStatus = 'playing' | 'backlog' | 'beaten' | 'sold';

/** 收藏柜条目：购入信息与状态流转。 */
export interface MobileCollectionItem {
  id?: string;
  slug: string;
  purchasePrice: number;
  purchaseDate?: string;
  region?: string;
  edition?: string;
  cardType: CardType;
  channel?: string;
  status: MobileCollectionStatus;
  soldPrice?: number | null;
  soldDate?: string | null;
  note?: string;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// 3. 降价提醒
// ---------------------------------------------------------------------------

/** Webhook 载荷格式：通用 / Bark / 飞书 / 钉钉。 */
export type MobileWebhookFormat = 'generic' | 'bark' | 'feishu' | 'dingtalk';

/** 后台降价提醒配置。Webhook 地址只在本机保存，不进备份。 */
export interface MobileAlertConfig {
  enabled: boolean;
  intervalMinutes: number;
  webhookFormat: MobileWebhookFormat;
  webhookUrl: string;
}

/** 一次降价命中记录（按 `slug + 日期` 当日去重）。 */
export interface MobileAlertHit {
  slug: string;
  /** 命中当天（YYYY-MM-DD），用于当日去重。 */
  date: string;
  titleZh?: string;
  targetPrice: number;
  /** 触发命中的参考价（48h 有效最低价或叠券后估算价）。 */
  price: number;
  /** `quote` = 直接用当前报价；`estimate` = 叠加本机券包后的估算价。 */
  basis: 'quote' | 'estimate';
  hitAt: string;
}

/** 一次领券动作的本地日志。 */
export interface MobileClaimLog {
  id: string;
  at: string;
  entry: MobileClaimEntry;
  status: 'claimed' | 'already_claimed' | 'no_coupon_found' | 'skipped' | 'need_verify' | 'failed';
  message: string;
  gameSlug?: string | null;
}

// ---------------------------------------------------------------------------
// 4. 公开快照与离线摘要
// ---------------------------------------------------------------------------

/** 公开快照里的每日最低价行（与服务端导出一致）。 */
export interface MobileDailyBestRow {
  gameId: string;
  regionKey: string;
  editionKey: string;
  cardTypeKey: CardType;
  day: string;
  listPrice: number | null;
  finalPrice: number | null;
  updatedAt: string;
}

/** 公开快照里的 eShop 报价（四大区服）。 */
export interface MobileEshopPriceInput {
  gameId: string;
  country: string;
  nsuid?: string | null;
  salesStatus: string;
  regularPrice?: number | null;
  discountPrice?: number | null;
  currency?: string | null;
  discountStart?: string | null;
  discountEnd?: string | null;
  observedAt?: string;
}

/** 快照统计（服务端导出字段，缺省时按实际数据重算）。 */
export interface MobileSnapshotStats {
  games?: number;
  observations?: number;
  shops?: number;
  lastObservedAt?: string | null;
}

/**
 * 云端公开价格快照：与云端 `/api/snapshot` 的 `PublicSnapshot` 同构，
 * 只含公开价格，不含账号、Cookie 与任何凭证。
 */
export interface MobileSnapshotPayload {
  version: 1;
  exportedAt: string;
  stats?: MobileSnapshotStats;
  games: Game[];
  observations: PriceObservationInput[];
  dailyBest: MobileDailyBestRow[];
  fxRates: Record<string, number>;
  eshopPrices: MobileEshopPriceInput[];
}

/** 一条 48 小时内仍然有效的报价。 */
export interface MobileFreshOffer {
  gameId: string;
  slug: string;
  title: string;
  goodsId: string;
  finalPrice: number;
  listPrice: number | null;
  url: string | null;
  imageUrl: string | null;
  cardType: CardType | null;
  region: string | null;
  observedAt: string;
  /** 超过 24 小时但不足 48 小时：价格可能已变。 */
  isStale: boolean;
  /** 距观测时间的毫秒数，便于排序与调试。 */
  ageMs: number;
}

/** 移动端离线游戏摘要：列表/详情/心愿单比对都用这一份。 */
export interface MobileGameSummary {
  id: string;
  slug: string;
  titleZh: string;
  titleOriginal: string;
  platform: Game['platform'];
  cardType: CardType | null;
  cardTypes: CardType[];
  cover: string | null;
  releaseDate: string | null;
  price: GamePriceSummary | null;
  /** 48h 内有效的最低价与该价格的观测时间。 */
  bestOffer: MobileFreshOffer | null;
  offers: MobileFreshOffer[];
  /** 四区 eShop 报价（HK / JP / US / EU）。 */
  eshop: MobileEshopPriceInput[];
  /** 每日最低价历史（按日期升序）。 */
  dailyHistory: MobileDailyBestRow[];
}

/** 本机快照状态：快照本体 + 同步游标。 */
export interface MobileSnapshotState {
  payload: MobileSnapshotPayload | null;
  etag: string | null;
  lastSyncedAt: string | null;
  /** 服务端目录指纹（v2 快照才有；旧记录缺省为 null）。 */
  catalogVersion?: string | null;
  /** 最近一次成功拉取游戏目录的时间游标，用于 `?since=` 增量目录请求。 */
  catalogSyncedAt?: string | null;
  /** 最近一次成功同步价格快照的时间（服务端导出时间）。 */
  pricesSyncedAt?: string | null;
  /** 快照内游戏数量。 */
  gameCount: number;
  /** 快照内报价条数。 */
  offerCount: number;
  /** 48h 有效最低价索引。 */
  offers: MobileFreshOffer[];
}

// ---------------------------------------------------------------------------
// 5. 本机备份
// ---------------------------------------------------------------------------

/**
 * 本机 JSON 备份：只包含收藏、心愿单与券包（与桌面端备份格式兼容）。
 *
 * 绝不包含 Token / Cookie / Webhook 地址 / 主题等任何凭证或设备偏好。
 */
export interface MobileBackupPayload {
  version: 1;
  exportedAt: string;
  collection: MobileCollectionItem[];
  wishlist: MobileWishlistItem[];
  wallet: MobileWallet | null;
}

/** 深拷贝后递归剥离敏感字段的返回值（内部工具类型）。 */
export type SanitizedJson = string | number | boolean | null | SanitizedJson[] | { [key: string]: SanitizedJson };
