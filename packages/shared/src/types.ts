export type Platform = 'switch' | 'switch2';
export type PriceSource = 'search' | 'detail' | 'activity';
export type CardType = 'ns1' | 'ns2_full' | 'ns2_hybrid' | 'key_card';
export type RegionCode = 'HK' | 'JP' | 'US' | 'EU' | 'CN' | 'UNKNOWN';
export type EditionType = 'standard' | 'complete_dlc' | 'collector';
/** 厂商分级：任天堂第一方 / 第三方。 */
export type PublisherParty = 'first_party' | 'third_party';
/** 热度分级：热门 / 普通 / 小众。 */
export type PopularityTier = 'hot' | 'normal' | 'niche';

export interface MetacriticInfo {
  score: number | null;
  url?: string;
  reviewCount?: number;
  sentiment?: string;
  source: 'metacritic' | 'manual' | 'rawg';
  fetchedAt?: string;
  platformName?: string;
}

export interface GameMedia {
  cover?: string;
  coverSmall?: string;
  banner?: string;
  icon?: string;
  /** 卡带贴纸专用图（与盒装封面 cover 不同的独立画面）。 */
  cartridgeLabel?: string;
  /** 官方扫描的盒装书脊 / 竖栏纹理。 */
  boxSpine?: string;
  /** 官方扫描的盒装反面纹理。 */
  boxBack?: string;
  /** 为 true 时 cartridgeLabel 是真实实体卡带贴纸扫描（已带官方印刷页眉/评级/编号）。 */
  cartridgeLabelReal?: boolean;
  screenshots?: string[];
}

export interface Game {
  id: string;
  slug: string;
  titleZh: string;
  titleOriginal: string;
  aliases: string[];
  platform: Platform;
  cardType?: CardType;
  /** 该游戏实际存在的卡带形态（如只有 NS1 黑卡，或同时有 NS2 红卡 / 双兼容 / 钥匙卡）。 */
  cardTypes?: CardType[];
  /** 厂商分级 */
  party?: PublisherParty;
  /** 热度分级 */
  popularity?: PopularityTier;
  releaseDate?: string;
  developer?: string;
  publisher?: string;
  genres: string[];
  descriptionZh?: string;
  descriptionOriginal?: string;
  descriptionSource?: string;
  media: GameMedia;
  trailerUrl?: string;
  trailerTitle?: string;
  trailerSource?: string;
  officialUrl?: string;
  metacritic?: MetacriticInfo;
  titleId?: string;
  nsuId?: string;
  featured?: boolean;
  tracked?: boolean;
}

export interface PriceObservationInput {
  goodsId: string;
  gameId?: string;
  title: string;
  shopName?: string;
  url?: string;
  imageUrl?: string;
  listPrice?: number | null;
  finalPrice?: number | null;
  subsidy?: boolean;
  verifiedSubsidy?: boolean;
  couponText?: string;
  source?: PriceSource;
  observedAt?: string;
  region?: string;
  edition?: string;
  cardType?: CardType;
}

export interface PriceObservation extends PriceObservationInput {
  id: number;
  gameId?: string;
  observedAt: string;
  cardType?: CardType;
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

export interface ListingOffer {
  id: number;
  goodsId: string;
  gameId?: string;
  title: string;
  shopName?: string;
  url?: string;
  imageUrl?: string;
  subsidy: boolean;
  verifiedSubsidy: boolean;
  listPrice: number | null;
  finalPrice: number | null;
  couponText?: string;
  observedAt: string;
  source: PriceSource;
  region?: string;
  edition?: string;
  cardType?: CardType;
  /** 叠加当前可用最高平台券后的参考到手价。 */
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

export interface PricePoint {
  t: string;
  listPrice: number | null;
  finalPrice: number | null;
  /** 按当时验证口径叠加平台券后的参考到手价（普通店铺不叠券）。 */
  stackedPrice?: number | null;
}

export interface VariantOption {
  key: string;
  region: string;
  edition: string;
  cardType: CardType;
  label: string;
  finalPrice: number | null;
  listPrice: number | null;
  listingCount: number;
  subsidyVerified?: boolean;
  /** 叠加当前可用最高平台券后的参考到手价。 */
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

export interface GamePriceSummary {
  finalPrice: number | null;
  listPrice: number | null;
  lowestFinal: number | null;
  lowestList: number | null;
  /** 收录以来（按当时验证口径叠券后）的最低参考到手价。 */
  lowestStacked?: number | null;
  lowestAt: string | null;
  observedAt: string | null;
  listingCount: number;
  stale: boolean;
  regions?: string[];
  cardTypes?: CardType[];
  hasKeyCard?: boolean;
  /** 当前展示价是否来自百亿补贴核实价；false 表示普通店铺价。 */
  subsidyVerified?: boolean;
  /** 叠加当前可用最高平台券后的参考到手价。 */
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

export interface EshopPrice {
  country: string;
  nsuid: string | null;
  salesStatus: string;
  regularPrice: number | null;
  discountPrice: number | null;
  currency: string | null;
  discountStart?: string | null;
  discountEnd?: string | null;
  observedAt: string;
  /** 按采集时汇率折算的人民币估算价（仅用于跨区比较，不代表实际结算价）。 */
  cnyPrice?: number | null;
  /** 当前已采集区服里最低的数字版价格（按 cnyPrice 比较；汇率为空时无法比较）。 */
  isLowest?: boolean;
  /** 是否为港服报价。 */
  isHongKong?: boolean;
}

/** 数字版当前最低价区与港服的摘要。 */
export interface EshopPriceSummary {
  lowest: EshopPrice | null;
  hongKong: EshopPrice | null;
  regions: EshopPrice[];
  updatedAt: string | null;
}

export interface EshopHistoryPoint {
  /** 上海时区日期（YYYY-MM-DD）。 */
  t: string;
  country: string;
  regularPrice: number | null;
  discountPrice: number | null;
  /** 当日实际展示价：有折扣用折扣价，否则用原价。 */
  effectivePrice: number | null;
  /** 按当日采集汇率折算的人民币估算价。 */
  cnyPrice: number | null;
  currency: string | null;
}

export interface EshopHistory {
  lowest: EshopHistoryPoint[];
  hongKong: EshopHistoryPoint[];
}

/** 同一游戏按 NS1 / NS2 / 钥匙卡形态拆开的价格摘要。 */
export interface VariantPriceSummary {
  finalPrice: number | null;
  listPrice: number | null;
  observedAt: string | null;
  listingCount: number;
  stale: boolean;
  regions?: string[];
  subsidyVerified?: boolean;
  /** 叠加当前可用最高平台券后的参考到手价。 */
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

export interface GameWithPrice extends Game {
  price?: GamePriceSummary;
  /** 各卡带形态各自的当前最低核实价，供列表卡片按 NS1/NS2 分开显示。 */
  variantPrices?: Partial<Record<CardType, VariantPriceSummary>>;
  /** 官方 Nintendo eShop 电子版价格（按区服）。 */
  eshopPrices?: EshopPrice[];
  /** 最低价区与港服摘要。 */
  eshopSummary?: EshopPriceSummary;
  /** 社区历史好价摘要；没有当前报价时作为历史参考单独展示。 */
  communitySummary?: CommunityPriceSummary;
  /** 多信号综合热门度（0–100，保留 1 位小数）；列表页默认推荐排序用。 */
  hotScore?: number;
  /** 综合热门度四维分解：社区 / 市场 / 口碑 / 时效。 */
  hotBreakdown?: { community: number; market: number; quality: number; momentum: number };
}

export interface CommunityPriceSummary {
  lowest: number;
  latest: number;
  latestDate: string;
  count: number;
}

export interface CatalogStats {
  games: number;
  tracked: number;
  listings: number;
  observations: number;
  lastObservedAt: string | null;
  eshopGames: number;
  eshopQuotes: number;
  eshopLastObservedAt: string | null;
}


/** 社区整理的历史好价记录（如小黑盒日更帖），与官方核实报价分开存储与展示。 */
export interface CommunityPricePoint {
  date: string;
  title: string;
  region?: string;
  edition?: string;
  cardType?: CardType;
  price: number;
  priceCondition?: string;
  sourceName?: string;
  sourceUrl?: string;
  postUrl?: string;
  mirrorUrl?: string;
  postTitle?: string;
  rawLine?: string;
  note?: string;
  retrievedAt?: string;
}

/** 社区用户分享的拼多多好价线索（未核实，仅作采集入口）。 */
export interface CommunityTip {
  id: number;
  gameId: string | null;
  slug: string | null;
  title: string;
  price: number;
  listPrice: number | null;
  region: string | null;
  edition: string | null;
  cardType: CardType;
  subsidyHint: boolean;
  couponNote: string | null;
  sourceUrl: string | null;
  goodsId: string | null;
  rawText: string;
  submittedAt: string;
  verified: false;
}

/** 提交社区好价线索时的输入；未提供的字段由分享文本解析补齐。 */
export interface CommunityTipInput {
  rawText: string;
  slug?: string;
  title?: string;
  price?: number;
  listPrice?: number | null;
  region?: string | null;
  edition?: string | null;
  cardType?: CardType;
  subsidyHint?: boolean;
  couponNote?: string | null;
  sourceUrl?: string | null;
}

/** Switch 2 硬件配件（手柄 / 存储卡等）的拼多多百亿补贴报价输入。 */
export interface AccessoryObservationInput {
  accessoryId: string;
  goodsId: string;
  title: string;
  shopName?: string;
  url?: string;
  listPrice?: number | null;
  finalPrice: number;
  subsidy?: boolean;
  verifiedSubsidy?: boolean;
  source?: PriceSource;
  observedAt?: string;
}

/** 配件单条最新报价（每个 goodsId 只保留最新观测）。 */
export interface AccessoryOffer {
  id: number;
  accessoryId: string;
  goodsId: string;
  title: string;
  shopName?: string;
  url?: string;
  listPrice: number | null;
  finalPrice: number;
  subsidy: boolean;
  verifiedSubsidy: boolean;
  source: PriceSource;
  observedAt: string;
  /** 叠加当前可用最高平台券后的参考到手价（仅核实百亿补贴价叠券）。 */
  stackedPrice?: number | null;
  stackedSaving?: number | null;
  stackedCoupon?: string | null;
}

/** 某个配件当前的最低核实价摘要。 */
export interface AccessoryPriceSummary {
  accessoryId: string;
  finalPrice: number | null;
  listPrice: number | null;
  lowestFinal: number | null;
  lowestStacked: number | null;
  lowestAt: string | null;
  observedAt: string | null;
  listingCount: number;
  stale: boolean;
  subsidyVerified: boolean;
  stackedPrice: number | null;
  stackedSaving: number | null;
  stackedCoupon: string | null;
  bestOfferUrl: string | null;
  bestOfferTitle: string | null;
}

/** 客户端更新通道：稳定版 / 测试版。 */
export type ClientReleaseChannel = 'stable' | 'beta';

/** 发布清单中的单个平台产物（含镜像地址与 SHA-256 校验值）。 */
export interface ClientReleaseAsset {
  platform: string;
  filename: string;
  url: string;
  mirrorUrl?: string;
  sha256: string;
  size: number;
}

/** 客户端发布清单，由发版流水线生成、客户端拉取后校验。 */
export interface ClientReleaseManifest {
  version: string;
  tag: string;
  channel: ClientReleaseChannel;
  publishedAt: string;
  minVersion?: string;
  mandatory?: boolean;
  notes: string[];
  releaseUrl: string;
  signature?: string;
  assets: ClientReleaseAsset[];
}

/** 客户端形态：便携版 / Git 工作副本 / 手动安装。 */
export type ClientUpdateMode = 'portable' | 'git' | 'manual';

/** 一键更新的状态机阶段。 */
export type ClientUpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'ready_restart'
  | 'restarting'
  | 'error';

/** 客户端更新面板的完整状态快照。 */
export interface ClientUpdateState {
  currentVersion: string;
  channel: ClientReleaseChannel;
  mode: ClientUpdateMode;
  autoCheckEnabled: boolean;
  updateAvailable: boolean;
  dismissedVersion: string | null;
  checkedAt: string | null;
  phase: ClientUpdatePhase;
  progressPercent: number | null;
  message: string | null;
  lastError: string | null;
  latest: ClientReleaseManifest | null;
  rollbackAvailable: boolean;
  previousVersion: string | null;
}
