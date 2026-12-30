/**
 * CardRadar 客户端本地价格库（由主仓价格库模块裁剪生成，请勿手改）。
 *
 * 保留：本机 SQLite 建表与迁移、公开快照导入（importPublicSnapshot）、
 * 社区价历史种子，以及工作台需要的只读查询。
 * 移除：配件专区采集、社区点评写入等主站专属写侧逻辑。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
// os 供导出脚本替换后的客户端数据目录常量（os.homedir）使用，服务端自身不再直接调用。
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CARD_TYPE_PRIORITY,
  bestStackPrice,
  cardTypePriority,
  computeHotScore,
  declaredCardTypeSet,
  declaredCardTypes,
  defaultCardTypeForPlatform,
  formatVariantLabel,
  normalizeRegion,
  parseSalesCount,
  parseListingVariant,
  round2,
  type CardType,
  type CommunityPricePoint,
  type CommunityPriceSummary,
  type EshopHistory,
  type EshopHistoryPoint,
  type EshopPrice,
  type EshopPriceSummary,
  type Game,
  type GamePriceSummary,
  type GameWithPrice,
  type VariantPriceSummary,
  type ListingOffer,
  type PriceObservation,
  type PriceObservationInput,
  type PricePoint,
  type VariantOption,
  withStackedFields,
} from '@cardradar/shared';

export const ROOT = path.resolve(import.meta.dirname, '../../..');
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // No local env file is fine.
}
/**
 * 客户端本地数据目录：默认 ~/.cardradar，可用 CARDRADAR_DATA_DIR 覆盖。
 * 数据库、社区价历史与媒体缓存都只落在本机。
 */
export const DATA_DIR = process.env.CARDRADAR_DATA_DIR
  ? path.resolve(process.env.CARDRADAR_DATA_DIR)
  : path.join(os.homedir(), '.cardradar');
export const DB_PATH = path.join(DATA_DIR, 'cardradar.db');
export const CATALOG_PATH = path.join(DATA_DIR, 'catalog.json');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');

export type DB = DatabaseSync;

/**
 * 报价鲜度硬门槛（与前端「超 24 小时 · 可能变动」文案对齐）：
 * - 超过 OFFER_MAX_AGE_MS（48 小时 / 2 天）的观测不再算当前在售：退出列表最低价、报价链接与热度统计；
 * - 超过 OFFER_STALE_MS（24 小时）但仍在 48 小时内的观测标记 stale，提醒用户价格可能已变。
 * 历史走势（getHistory / getOfferHistory / getDailyBestHistoryMap / getLowestHistoryMap /
 * getObservations）与「收录以来最低」不吃这两个窗口，始终查全量观测。
 */
export const OFFER_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const OFFER_STALE_MS = 24 * 60 * 60 * 1000;
/** 外部写入 observedAt 允许的最早时间：1 年前；更早的异常时间戳没有展示价值且会污染历史。 */
export const OBSERVED_AT_MAX_AGE_MS = 365 * 86_400_000;
/** 外部写入 observedAt 允许的最晚时间：当前时间后 10 分钟，容忍少量时钟漂移。 */
export const OBSERVED_AT_MAX_FUTURE_MS = 10 * 60_000;

/** 48 小时窗口的 ISO 下界：observed_at >= 该值才算「当前在售」。 */
function offerFreshnessCutoffIso(nowMs = Date.now(), maxAgeMs = OFFER_MAX_AGE_MS): string {
  return new Date(nowMs - maxAgeMs).toISOString();
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title_zh TEXT NOT NULL,
  title_original TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  platform TEXT NOT NULL DEFAULT 'switch',
  card_type TEXT,
  card_types TEXT,
  party TEXT,
  popularity TEXT,
  release_date TEXT,
  developer TEXT,
  publisher TEXT,
  genres TEXT NOT NULL DEFAULT '[]',
  description_zh TEXT,
  description_original TEXT,
  description_source TEXT,
  media TEXT NOT NULL DEFAULT '{}',
  trailer_url TEXT,
  trailer_title TEXT,
  trailer_source TEXT,
  official_url TEXT,
  metacritic TEXT,
  title_id TEXT,
  nsu_id TEXT,
  featured INTEGER NOT NULL DEFAULT 0,
  tracked INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goods_id TEXT UNIQUE NOT NULL,
  game_id TEXT,
  title TEXT NOT NULL,
  shop_name TEXT,
  url TEXT,
  image_url TEXT,
  region TEXT,
  edition TEXT,
  card_type TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (game_id) REFERENCES games(id)
);
CREATE INDEX IF NOT EXISTS idx_listings_game ON listings (game_id);

CREATE TABLE IF NOT EXISTS price_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goods_id TEXT NOT NULL,
  game_id TEXT,
  title TEXT NOT NULL,
  shop_name TEXT,
  url TEXT,
  image_url TEXT,
  list_price REAL,
  final_price REAL,
  subsidy INTEGER NOT NULL DEFAULT 0,
  verified_subsidy INTEGER NOT NULL DEFAULT 0,
  coupon_text TEXT,
  source TEXT NOT NULL DEFAULT 'search',
  region TEXT,
  edition TEXT,
  card_type TEXT,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_goods_time ON price_observations (goods_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_obs_game_time ON price_observations (game_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_obs_goods_rank
  ON price_observations (goods_id, verified_subsidy DESC, observed_at DESC, id DESC)
  WHERE final_price IS NOT NULL;

CREATE TABLE IF NOT EXISTS community_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL,
  day TEXT NOT NULL,
  title TEXT,
  region TEXT,
  edition TEXT,
  card_type TEXT,
  price REAL NOT NULL,
  price_condition TEXT,
  source_name TEXT,
  source_url TEXT,
  post_url TEXT,
  mirror_url TEXT,
  post_title TEXT,
  raw_line TEXT,
  note TEXT,
  retrieved_at TEXT,
  UNIQUE (game_id, day, region, edition, card_type, price, raw_line)
);
CREATE INDEX IF NOT EXISTS idx_community_game_day ON community_prices (game_id, day);
CREATE INDEX IF NOT EXISTS idx_community_cover ON community_prices (day, id, game_id, price);

CREATE TABLE IF NOT EXISTS community_tips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT,
  slug TEXT,
  title TEXT NOT NULL,
  price REAL NOT NULL,
  list_price REAL,
  region TEXT,
  edition TEXT,
  card_type TEXT NOT NULL DEFAULT 'ns1',
  subsidy_hint INTEGER NOT NULL DEFAULT 0,
  coupon_note TEXT,
  source_url TEXT,
  goods_id TEXT,
  raw_text TEXT NOT NULL,
  raw_hash TEXT NOT NULL,
  submitted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_tips_submitted ON community_tips (submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_community_tips_game ON community_tips (game_id, submitted_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_community_tips_hash ON community_tips (raw_hash);

CREATE TABLE IF NOT EXISTS daily_best (
  game_id TEXT NOT NULL,
  region_key TEXT NOT NULL DEFAULT '',
  edition_key TEXT NOT NULL DEFAULT '标准版',
  card_type_key TEXT NOT NULL DEFAULT 'ns1',
  day TEXT NOT NULL,
  list_price REAL,
  final_price REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (game_id, region_key, edition_key, card_type_key, day)
);

CREATE TABLE IF NOT EXISTS eshop_prices (
  game_id TEXT NOT NULL,
  country TEXT NOT NULL,
  nsuid TEXT,
  sales_status TEXT NOT NULL,
  regular_price REAL,
  discount_price REAL,
  currency TEXT,
  discount_start TEXT,
  discount_end TEXT,
  observed_at TEXT NOT NULL,
  cny_price REAL,
  fx_rate REAL,
  PRIMARY KEY (game_id, country)
);

CREATE TABLE IF NOT EXISTS fx_rates (
  currency TEXT PRIMARY KEY,
  cny_per_unit REAL NOT NULL,
  source TEXT,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eshop_price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL,
  country TEXT NOT NULL,
  nsuid TEXT,
  day TEXT NOT NULL,
  sales_status TEXT NOT NULL,
  regular_price REAL,
  discount_price REAL,
  currency TEXT,
  cny_price REAL,
  fx_rate REAL,
  discount_start TEXT,
  discount_end TEXT,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eshop_hist_game_day
  ON eshop_price_history (game_id, day);
CREATE INDEX IF NOT EXISTS idx_eshop_hist_game_country_day
  ON eshop_price_history (game_id, country, day);

CREATE TABLE IF NOT EXISTS accessory_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  accessory_id TEXT NOT NULL,
  goods_id TEXT NOT NULL,
  title TEXT NOT NULL,
  shop_name TEXT,
  url TEXT,
  list_price REAL,
  final_price REAL NOT NULL,
  subsidy INTEGER NOT NULL DEFAULT 0,
  verified_subsidy INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'search',
  observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_obs_acc_time
  ON accessory_observations (accessory_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_acc_obs_acc_goods
  ON accessory_observations (accessory_id, goods_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_accessory_obs_rank
  ON accessory_observations (accessory_id, goods_id, observed_at DESC, id DESC);
`;

function tableColumns(db: DB, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

function migrateSchema(db: DB): void {
  if (!tableColumns(db, 'games').has('card_type')) {
    db.exec('ALTER TABLE games ADD COLUMN card_type TEXT');
  }
  if (!tableColumns(db, 'games').has('card_types')) {
    db.exec('ALTER TABLE games ADD COLUMN card_types TEXT');
  }
  if (!tableColumns(db, 'games').has('party')) {
    db.exec('ALTER TABLE games ADD COLUMN party TEXT');
  }
  if (!tableColumns(db, 'games').has('popularity')) {
    db.exec('ALTER TABLE games ADD COLUMN popularity TEXT');
  }
  if (!tableColumns(db, 'listings').has('card_type')) {
    db.exec('ALTER TABLE listings ADD COLUMN card_type TEXT');
  }
  if (!tableColumns(db, 'price_observations').has('card_type')) {
    db.exec('ALTER TABLE price_observations ADD COLUMN card_type TEXT');
  }
  if (!tableColumns(db, 'eshop_prices').has('cny_price')) {
    db.exec('ALTER TABLE eshop_prices ADD COLUMN cny_price REAL');
  }
  if (!tableColumns(db, 'eshop_prices').has('fx_rate')) {
    db.exec('ALTER TABLE eshop_prices ADD COLUMN fx_rate REAL');
  }
  const dailyCols = tableColumns(db, 'daily_best');
  if (!dailyCols.has('card_type_key') || !dailyCols.has('region_key') || !dailyCols.has('edition_key')) {
    db.exec(`
      DROP TABLE IF EXISTS daily_best;
      CREATE TABLE daily_best (
        game_id TEXT NOT NULL,
        region_key TEXT NOT NULL DEFAULT '',
        edition_key TEXT NOT NULL DEFAULT '标准版',
        card_type_key TEXT NOT NULL DEFAULT 'ns1',
        day TEXT NOT NULL,
        list_price REAL,
        final_price REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (game_id, region_key, edition_key, card_type_key, day)
      );
    `);
    const gameRows = db
      .prepare('SELECT DISTINCT game_id FROM price_observations WHERE game_id IS NOT NULL AND verified_subsidy = 1')
      .all() as { game_id: string }[];
    for (const row of gameRows) {
      refreshDailyBest(db, row.game_id);
    }
  }
  const eshopHistoryCount = (
    db.prepare('SELECT COUNT(*) AS c FROM eshop_price_history').get() as { c: number }
  ).c;
  if (eshopHistoryCount === 0) {
    const legacyEshop = db.prepare('SELECT * FROM eshop_prices').all() as Array<{
      game_id: string;
      country: string;
      nsuid: string | null;
      sales_status: string;
      regular_price: number | null;
      discount_price: number | null;
      currency: string | null;
      discount_start: string | null;
      discount_end: string | null;
      observed_at: string;
      cny_price: number | null;
      fx_rate: number | null;
    }>;
    if (legacyEshop.length > 0) {
      const insert = db.prepare(`
        INSERT INTO eshop_price_history (
          game_id, country, nsuid, day, sales_status, regular_price, discount_price,
          currency, cny_price, fx_rate, discount_start, discount_end, observed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const createdAt = new Date().toISOString();
      for (const row of legacyEshop) {
        const observed = toDate(row.observed_at);
        insert.run(
          row.game_id,
          row.country,
          row.nsuid,
          dayKey(observed),
          row.sales_status,
          row.regular_price,
          row.discount_price,
          row.currency,
          row.cny_price,
          row.fx_rate,
          row.discount_start,
          row.discount_end,
          row.observed_at,
          createdAt,
        );
      }
    }
  }
}

/**
 * 连接级性能 PRAGMA。
 * - synchronous=NORMAL：WAL 下写入不再每次 fsync，掉电最多丢最后一个事务；
 * - cache_size=-65536：约 64MB 页缓存，减少列表页反复读索引；
 * - temp_store=MEMORY：排序 / 临时表走内存；
 * - mmap_size：256MB 只读映射，历史表扫描更快；
 * - busy_timeout：采集器并发写入时等待而不是立刻 SQLITE_BUSY。
 */
const CONNECTION_PRAGMAS = [
  'PRAGMA synchronous = NORMAL',
  'PRAGMA cache_size = -65536',
  'PRAGMA temp_store = MEMORY',
  'PRAGMA mmap_size = 268435456',
  'PRAGMA busy_timeout = 5000',
];

/** 逐条设置 PRAGMA；:memory: 或只读连接不支持时静默跳过，绝不让 openDb 抛错。 */
function applyConnectionPragmas(db: DB): void {
  for (const pragma of CONNECTION_PRAGMAS) {
    try {
      db.exec(pragma);
    } catch {
      // 只读连接 / 特殊文件系统上部分 PRAGMA 不可写，忽略即可。
    }
  }
}

export function openDb(dbPath = DB_PATH): DB {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  applyConnectionPragmas(db);
  db.exec(SCHEMA);
  migrateSchema(db);
  return db;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function normalizeCardType(value: unknown, fallback: CardType = 'ns1'): CardType {
  if (value === 'ns1' || value === 'ns2_full' || value === 'ns2_hybrid' || value === 'key_card') {
    return value;
  }
  return fallback;
}

function gameFromRow(row: Record<string, unknown>): Game {
  const platform = row.platform === 'switch2' ? 'switch2' : 'switch';
  const defaultCard = defaultCardTypeForPlatform(platform);
  const cardType = normalizeCardType(row.card_type, defaultCard);
  const storedCardTypes = parseJson<unknown>(row.card_types, []);
  const cardTypes = Array.isArray(storedCardTypes)
    ? Array.from(
        new Set(
          storedCardTypes
            .filter((value): value is CardType => value === 'ns1' || value === 'ns2_full' || value === 'ns2_hybrid' || value === 'key_card'),
        ),
      )
    : [];
  return {
    id: String(row.id),
    slug: String(row.slug),
    titleZh: String(row.title_zh),
    titleOriginal: String(row.title_original),
    aliases: parseJson<string[]>(row.aliases, []),
    platform,
    cardType,
    cardTypes: cardTypes.length > 0 ? cardTypes : undefined,
    party: row.party === 'first_party' || row.party === 'third_party' ? row.party : undefined,
    popularity: row.popularity === 'hot' || row.popularity === 'normal' || row.popularity === 'niche' ? row.popularity : undefined,
    releaseDate: row.release_date ? String(row.release_date) : undefined,
    developer: row.developer ? String(row.developer) : undefined,
    publisher: row.publisher ? String(row.publisher) : undefined,
    genres: parseJson<string[]>(row.genres, []),
    descriptionZh: row.description_zh ? String(row.description_zh) : undefined,
    descriptionOriginal: row.description_original ? String(row.description_original) : undefined,
    descriptionSource: row.description_source ? String(row.description_source) : undefined,
    media: parseJson<Game['media']>(row.media, {}),
    trailerUrl: row.trailer_url ? String(row.trailer_url) : undefined,
    trailerTitle: row.trailer_title ? String(row.trailer_title) : undefined,
    trailerSource: row.trailer_source ? String(row.trailer_source) : undefined,
    officialUrl: row.official_url ? String(row.official_url) : undefined,
    metacritic: parseJson<Game['metacritic']>(row.metacritic, undefined),
    titleId: row.title_id ? String(row.title_id) : undefined,
    nsuId: row.nsu_id ? String(row.nsu_id) : undefined,
    featured: Boolean(row.featured),
    tracked: Boolean(row.tracked),
  };
}

/** 在单个事务里批量 upsert 游戏目录；供 catalog 种子与公开快照导入共用。 */
function upsertGames(db: DB, games: readonly Game[], now: string): number {
  if (games.length === 0) return 0;
  const statement = db.prepare(`
    INSERT INTO games (
      id, slug, title_zh, title_original, aliases, platform, card_type, card_types, party, popularity,
      release_date, developer, publisher,
      genres, description_zh, description_original, description_source, media, trailer_url,
      trailer_title, trailer_source, official_url, metacritic, title_id, nsu_id, featured,
      tracked, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      title_zh = excluded.title_zh,
      title_original = excluded.title_original,
      aliases = excluded.aliases,
      platform = excluded.platform,
      card_type = excluded.card_type,
      card_types = excluded.card_types,
      party = excluded.party,
      popularity = excluded.popularity,
      release_date = excluded.release_date,
      developer = excluded.developer,
      publisher = excluded.publisher,
      genres = excluded.genres,
      description_zh = excluded.description_zh,
      description_original = excluded.description_original,
      description_source = excluded.description_source,
      media = excluded.media,
      trailer_url = excluded.trailer_url,
      trailer_title = excluded.trailer_title,
      trailer_source = excluded.trailer_source,
      official_url = excluded.official_url,
      metacritic = excluded.metacritic,
      title_id = excluded.title_id,
      nsu_id = excluded.nsu_id,
      featured = excluded.featured,
      tracked = excluded.tracked,
      updated_at = excluded.updated_at
  `);
  db.exec('BEGIN');
  try {
    for (const game of games) {
      const cardType = normalizeCardType(game.cardType, defaultCardTypeForPlatform(game.platform));
      const cardTypes = Array.from(
        new Set(
          (game.cardTypes ?? [])
            .filter((value): value is CardType => value === 'ns1' || value === 'ns2_full' || value === 'ns2_hybrid' || value === 'key_card'),
        ),
      );
      if (cardTypes.length === 0) cardTypes.push(cardType);
      statement.run(
        game.id,
        game.slug,
        game.titleZh,
        game.titleOriginal,
        JSON.stringify(Array.from(new Set([game.titleZh, game.titleOriginal, ...(game.aliases ?? [])]))),
        game.platform,
        cardType,
        JSON.stringify(cardTypes),
        game.party ?? null,
        game.popularity ?? null,
        game.releaseDate ?? null,
        game.developer ?? null,
        game.publisher ?? null,
        JSON.stringify(game.genres ?? []),
        game.descriptionZh ?? null,
        game.descriptionOriginal ?? null,
        game.descriptionSource ?? null,
        JSON.stringify(game.media ?? {}),
        game.trailerUrl ?? null,
        game.trailerTitle ?? null,
        game.trailerSource ?? null,
        game.officialUrl ?? null,
        game.metacritic ? JSON.stringify(game.metacritic) : null,
        game.titleId ?? null,
        game.nsuId ?? null,
        game.featured ? 1 : 0,
        game.tracked === false ? 0 : 1,
        now,
        now,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return games.length;
}

export function seedFromCatalog(db: DB, catalogPath = CATALOG_PATH): number {
  if (!fs.existsSync(catalogPath)) return 0;
  const payload = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as { games?: Game[] };
  return upsertGames(db, payload.games ?? [], new Date().toISOString());
}

export function listGames(db: DB): Game[] {
  const rows = db.prepare('SELECT * FROM games ORDER BY featured DESC, title_zh ASC').all() as Record<string, unknown>[];
  return rows.map(gameFromRow);
}

export function findGame(db: DB, ref: string): Game | null {
  // slug 有唯一索引：绝大多数请求（详情页 / 首页链接）一次索引命中即可，
  // 不必为了一次查找把 lower(title_*）也全表重算。
  const bySlug = db
    .prepare('SELECT * FROM games WHERE slug = ? LIMIT 1')
    .get(ref) as Record<string, unknown> | undefined;
  if (bySlug) return gameFromRow(bySlug);
  const row = db
    .prepare('SELECT * FROM games WHERE id = ? OR slug = ? OR lower(title_zh) = lower(?) OR lower(title_original) = lower(?) LIMIT 1')
    .get(ref, ref, ref, ref) as Record<string, unknown> | undefined;
  return row ? gameFromRow(row) : null;
}

const EXCLUDE_WORDS = [
  '保护壳', '保护套', '保护包', '收纳包', '收纳盒', '背包', '钢化膜', '贴膜', '摇杆', '手柄', '充电', '底座', '配件',
  '二手', '数字版', '兑换码', '下载码', '账号', '卡盒', '壳', '贴纸', '挂件', '钥匙扣',
  'amiibo', '收纳', 'pro手柄', 'joy-con', 'joycon', '掌机', 'switch 2 主机', 'switch2 主机',
  '裸卡', '无盒', '散卡',
];

export function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u2122\u00ae\u00a9\u2120]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

export function resolveGameId(
  db: DB,
  ref: string | null | undefined,
  title?: string,
  cachedGames?: readonly Game[],
): string | null {
  if (ref) {
    if (cachedGames) {
      const found = matchGameRef(cachedGames, ref);
      if (found) return found;
    } else {
      const found = findGame(db, ref);
      if (found) return found.id;
    }
  }
  if (!title) return null;
  return resolveTitleNeedles(title, buildTitleNeedles(cachedGames ?? listGames(db)));
}

/** 归一化标题片段：只在建索引时算一次，而不是每行商品都重算 274 款游戏的标题。 */
interface TitleNeedle {
  id: string;
  needle: string;
}

function buildTitleNeedles(games: readonly Game[]): TitleNeedle[] {
  const needles: TitleNeedle[] = [];
  for (const game of games) {
    const candidates = [game.titleZh, game.titleOriginal, ...(game.aliases ?? [])];
    for (const candidate of candidates) {
      const needle = normalizeTitle(candidate);
      // 太短的标题片段（如「2」「卡」）放进索引只会误匹配，直接丢弃。
      if (needle.length >= 4) needles.push({ id: game.id, needle });
    }
  }
  return needles;
}

function resolveTitleNeedles(title: string, needles: readonly TitleNeedle[]): string | null {
  const normalized = normalizeTitle(title);
  if (!normalized) return null;
  if (EXCLUDE_WORDS.some((word) => title.toLowerCase().includes(word))) return null;
  let best: TitleNeedle | null = null;
  for (const entry of needles) {
    if (!normalized.includes(entry.needle)) continue;
    if (!best || entry.needle.length > best.needle.length) best = entry;
  }
  return best?.id ?? null;
}

function matchGameRef(games: readonly Game[], ref: string): string | null {
  const refLower = ref.toLowerCase();
  for (const game of games) {
    if (
      game.id === ref ||
      game.slug === ref ||
      game.titleZh.toLowerCase() === refLower ||
      game.titleOriginal.toLowerCase() === refLower
    ) {
      return game.id;
    }
  }
  return null;
}

/** 采集批次内的匹配：复用同一份游戏列表与标题索引，避免逐行重复构建。 */
function resolveGameIdFromCache(
  ref: string | null | undefined,
  title: string | undefined,
  cachedGames: readonly Game[],
  needles: readonly TitleNeedle[],
): string | null {
  if (ref) {
    const found = matchGameRef(cachedGames, ref);
    if (found) return found;
  }
  if (!title) return null;
  return resolveTitleNeedles(title, needles);
}

// Intl.DateTimeFormat 构造一次约 54 倍于复用调用的开销，模块级单例即可。
const SHANGHAI_DAY_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });

export function dayKey(date: Date): string {
  return SHANGHAI_DAY_FORMAT.format(date);
}

function toDate(value: string): Date {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * 统一校验外部写入的 observedAt，防止未来时间（钉死错误价格）或过于久远的时间进入当前行情。
 * - 缺省（undefined / null / 空串）按采集时刻 nowMs 处理，保持原有默认行为；
 * - 必须可解析，且落在 [nowMs - 365 天, nowMs + 10 分钟]；
 * - 返回规范化 ISO 字符串；异常返回 null，由调用方计入 invalid 并跳过。
 */
export function normalizeObservedAt(
  raw: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  const absent = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
  const parsed = absent ? new Date(nowMs) : new Date(raw as string);
  const time = parsed.getTime();
  if (!Number.isFinite(time)) return null;
  if (time < nowMs - OBSERVED_AT_MAX_AGE_MS || time > nowMs + OBSERVED_AT_MAX_FUTURE_MS) {
    return null;
  }
  return parsed.toISOString();
}

export interface IngestResult {
  received: number;
  inserted: number;
  duplicates: number;
  unmatched: number;
  invalid: number;
  gameIds: string[];
}

/**
 * 重算每日最低价。
 * 不传 `days` 时整款游戏全量重建（历史库迁移回填用）；
 * 传入 `days` 时只重算并 upsert 这些上海时区自然日，采集入库不再把整款游戏的
 * 全部历史日 DELETE 掉重插一遍。
 */
function refreshDailyBest(db: DB, gameId: string, days?: readonly string[]): void {
  const scopedDays = days ? new Set(days) : null;
  if (scopedDays && scopedDays.size === 0) return;
  const rows = db
    .prepare(
      `SELECT observed_at, list_price, final_price, region, edition, card_type
       FROM price_observations
       WHERE game_id = ? AND verified_subsidy = 1
       ORDER BY observed_at ASC`,
    )
    .all(gameId) as {
    observed_at: string;
    list_price: number | null;
    final_price: number | null;
    region: string | null;
    edition: string | null;
    card_type: string | null;
  }[];
  const buckets = new Map<
    string,
    { regionKey: string; editionKey: string; cardTypeKey: string; day: string; listPrice: number | null; finalPrice: number | null }
  >();
  for (const row of rows) {
    const day = dayKey(toDate(row.observed_at));
    if (scopedDays && !scopedDays.has(day)) continue;
    const regionKey = normalizeRegion(row.region) ?? '';
    const editionKey = row.edition?.trim() || '标准版';
    const cardTypeKey = normalizeCardType(row.card_type, 'ns1');
    const bucketKey = `${regionKey}|${editionKey}|${cardTypeKey}|${day}`;
    const current = buckets.get(bucketKey) ?? {
      regionKey,
      editionKey,
      cardTypeKey,
      day,
      listPrice: null,
      finalPrice: null,
    };
    if (row.final_price != null && (current.finalPrice == null || row.final_price < current.finalPrice)) {
      current.finalPrice = row.final_price;
    }
    if (row.list_price != null && (current.listPrice == null || row.list_price < current.listPrice)) {
      current.listPrice = row.list_price;
    }
    buckets.set(bucketKey, current);
  }
  if (scopedDays) {
    const remove = db.prepare('DELETE FROM daily_best WHERE game_id = ? AND day = ?');
    for (const day of scopedDays) remove.run(gameId, day);
  } else {
    db.prepare('DELETE FROM daily_best WHERE game_id = ?').run(gameId);
  }
  const insert = db.prepare(
    `INSERT INTO daily_best (game_id, region_key, edition_key, card_type_key, day, list_price, final_price, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(game_id, region_key, edition_key, card_type_key, day) DO UPDATE SET
       list_price = excluded.list_price,
       final_price = excluded.final_price,
       updated_at = excluded.updated_at`,
  );
  const now = new Date().toISOString();
  for (const value of buckets.values()) {
    insert.run(
      gameId,
      value.regionKey,
      value.editionKey,
      value.cardTypeKey,
      value.day,
      value.listPrice,
      value.finalPrice,
      now,
    );
  }
}

export function ingestObservations(db: DB, inputs: PriceObservationInput[]): IngestResult {
  const result: IngestResult = { received: inputs.length, inserted: 0, duplicates: 0, unmatched: 0, invalid: 0, gameIds: [] };
  const affected = new Set<string>();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const duplicateStmt = db.prepare(
    `SELECT id FROM price_observations
     WHERE goods_id = ? AND observed_at = ? AND source = ?
       AND COALESCE(final_price, -1) = COALESCE(?, -1)
       AND COALESCE(list_price, -1) = COALESCE(?, -1)
     LIMIT 1`,
  );
  const listingStmt = db.prepare(`
    INSERT INTO listings (goods_id, game_id, title, shop_name, url, image_url, region, edition, card_type, first_seen_at, last_seen_at, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(goods_id) DO UPDATE SET
      game_id = COALESCE(excluded.game_id, listings.game_id),
      title = excluded.title,
      shop_name = excluded.shop_name,
      url = COALESCE(excluded.url, listings.url),
      image_url = COALESCE(excluded.image_url, listings.image_url),
      region = COALESCE(excluded.region, listings.region),
      edition = COALESCE(excluded.edition, listings.edition),
      card_type = COALESCE(excluded.card_type, listings.card_type),
      last_seen_at = excluded.last_seen_at,
      active = 1
  `);
  const listingGameStmt = db.prepare('SELECT game_id FROM listings WHERE goods_id = ?');
  const insertStmt = db.prepare(`
    INSERT INTO price_observations (
      goods_id, game_id, title, shop_name, url, image_url, list_price, final_price,
      subsidy, verified_subsidy, coupon_text, source, region, edition, card_type, observed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const allGames = listGames(db);
  const gameById = new Map(allGames.map((g) => [g.id, g]));
  // 归一化标题索引在事务开始前建好：否则每行商品都要对全部游戏重算 normalizeTitle。
  const titleNeedles = buildTitleNeedles(allGames);
  const affectedDays = new Map<string, Set<string>>();

  db.exec('BEGIN');
  try {
    for (const input of inputs) {
      const observedAt = normalizeObservedAt(input.observedAt, nowMs);
      if (!observedAt) {
        result.invalid += 1;
        continue;
      }
      const observedDate = new Date(observedAt);
      const resolvedBefore = resolveGameIdFromCache(input.gameId, input.title, allGames, titleNeedles);
      const existingListing = listingGameStmt.get(input.goodsId) as
        | { game_id: string | null }
        | undefined;
      const gameId = resolvedBefore ?? existingListing?.game_id ?? null;
      const matchedGame = gameId ? gameById.get(gameId) ?? findGame(db, gameId) : null;
      const parsed = parseListingVariant(input.title, matchedGame?.platform ?? 'switch');
      const region = normalizeRegion(input.region) ?? parsed.region ?? null;
      const edition = input.edition?.trim() || parsed.edition || '标准版';
      let cardType = input.cardType
        ? normalizeCardType(input.cardType, parsed.cardType)
        : parsed.cardType;
      if (matchedGame && matchedGame.cardTypes?.length) {
        // 目录里声明的卡带形态是唯一可信来源。只有一种形态的游戏直接归到该形态
        // （标题漏写「钥匙卡」也不影响）；多种形态时，关键词堆出来的异常形态回落
        // 到默认形态，避免污染版本列表。
        const declared = declaredCardTypes(matchedGame);
        if (declared.length === 1) cardType = declared[0]!;
        else if (!declared.includes(cardType)) {
          cardType = declared.includes('ns1') ? 'ns1' : declared[0] ?? cardType;
        }
      }

      const duplicate = duplicateStmt.get(
        input.goodsId,
        observedAt,
        input.source ?? 'search',
        input.finalPrice ?? null,
        input.listPrice ?? null,
      );
      if (duplicate) {
        result.duplicates += 1;
        continue;
      }

      listingStmt.run(
        input.goodsId,
        gameId,
        input.title,
        input.shopName ?? null,
        input.url ?? null,
        input.imageUrl ?? null,
        region,
        edition,
        cardType,
        observedAt,
        observedAt,
      );
      const listingGame = listingGameStmt.get(input.goodsId) as { game_id: string | null } | undefined;
      const finalGameId = listingGame?.game_id ?? gameId;
      if (!finalGameId) result.unmatched += 1;
      insertStmt.run(
        input.goodsId,
        finalGameId,
        input.title,
        input.shopName ?? null,
        input.url ?? null,
        input.imageUrl ?? null,
        input.listPrice ?? null,
        input.finalPrice ?? null,
        input.subsidy ? 1 : 0,
        input.verifiedSubsidy ? 1 : 0,
        input.couponText ?? null,
        input.source ?? 'search',
        region,
        edition,
        cardType,
        observedAt,
        now,
      );
      result.inserted += 1;
      if (finalGameId) {
        affected.add(finalGameId);
        const day = dayKey(observedDate);
        const days = affectedDays.get(finalGameId) ?? new Set<string>();
        days.add(day);
        affectedDays.set(finalGameId, days);
      }
    }
    for (const [gameId, days] of affectedDays) refreshDailyBest(db, gameId, [...days]);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  result.gameIds = Array.from(affected);
  return result;
}

export interface LatestObservationRow {
  id: number;
  goods_id: string;
  game_id: string | null;
  title: string;
  shop_name: string | null;
  url: string | null;
  image_url: string | null;
  list_price: number | null;
  final_price: number | null;
  subsidy: number;
  verified_subsidy: number;
  coupon_text: string | null;
  source: string;
  region: string | null;
  edition: string | null;
  card_type: string | null;
  observed_at: string;
}

export const UNSPECIFIED_REGION_FILTER = '__UNSPECIFIED__';

/**
 * 每个 goodsId 的当前有效报价：核实百亿补贴优先，其次按观测时间 / 自增 id 取最新。
 * 外层与内层子查询都限制在 OFFER_MAX_AGE_MS（48 小时）内，
 * 超过 2 天的僵尸低价不再赢走展示位与跳转链接（历史走势仍走全量观测）。
 * 相关子查询直接吃 idx_obs_goods_rank（该部分索引已按同样优先级排序），
 * 不再为全表跑一次 ROW_NUMBER() 窗口排序后再筛 `_rn = 1`。
 */
export function latestOffers(db: DB, gameId?: string): LatestObservationRow[] {
  const cutoff = offerFreshnessCutoffIso();
  const sql = `SELECT po.id, po.goods_id, po.game_id, po.title, po.shop_name, po.url, po.image_url,
              po.list_price, po.final_price, po.subsidy, po.verified_subsidy, po.coupon_text,
              po.source, po.region, po.edition, po.card_type, po.observed_at
       FROM price_observations po
       WHERE po.final_price IS NOT NULL
         AND po.observed_at >= ?${gameId ? ' AND po.game_id = ?' : ''}
         AND po.id = (
           SELECT po2.id
           FROM price_observations po2
           WHERE po2.goods_id = po.goods_id
             AND po2.final_price IS NOT NULL
             AND po2.observed_at >= ?${gameId ? ' AND po2.game_id = ?' : ''}
           ORDER BY po2.verified_subsidy DESC, po2.observed_at DESC, po2.id DESC
           LIMIT 1
         )
       ORDER BY po.final_price ASC, po.observed_at DESC`;
  const params = gameId ? [cutoff, gameId, cutoff, gameId] : [cutoff, cutoff];
  return db.prepare(sql).all(...params) as unknown as LatestObservationRow[];
}

function offerFromRow(row: LatestObservationRow): ListingOffer {
  return withStackedFields({
    id: row.id,
    goodsId: row.goods_id,
    gameId: row.game_id ?? undefined,
    title: row.title,
    shopName: row.shop_name ?? undefined,
    url: row.url ?? undefined,
    imageUrl: row.image_url ?? undefined,
    subsidy: Boolean(row.subsidy),
    verifiedSubsidy: Boolean(row.verified_subsidy),
    listPrice: row.list_price,
    finalPrice: row.final_price,
    couponText: row.coupon_text ?? undefined,
    observedAt: row.observed_at,
    source: row.source === 'activity' ? 'activity' : row.source === 'detail' ? 'detail' : 'search',
    region: normalizeRegion(row.region) ?? row.region ?? undefined,
    edition: row.edition ?? undefined,
    cardType: normalizeCardType(row.card_type, 'ns1'),
  });
}

export interface VariantFilter {
  region?: string;
  edition?: string;
  cardType?: CardType;
  excludeKeyCard?: boolean;
}


function cardTypeRank(value: string | null | undefined): number {
  return cardTypePriority(normalizeCardType(value, 'ns1'));
}

function matchesVariantRow(
  row: { region?: string | null; edition?: string | null; card_type?: string | null },
  filter?: VariantFilter,
): boolean {
  if (!filter) return true;
  const rowRegion = normalizeRegion(row.region) ?? '';
  const rowEdition = row.edition?.trim() || '标准版';
  const rowCardType = normalizeCardType(row.card_type, 'ns1');
  if (filter.excludeKeyCard && rowCardType === 'key_card') return false;
  if (filter.region === UNSPECIFIED_REGION_FILTER) {
    if (rowRegion !== '') return false;
  } else if (filter.region && rowRegion !== normalizeRegion(filter.region) && rowRegion !== filter.region) {
    return false;
  }
  if (filter.edition && rowEdition !== filter.edition) return false;
  if (filter.cardType && rowCardType !== filter.cardType) return false;
  return true;
}

function dailyBestFilterClause(
  filter?: VariantFilter,
  gameId?: string,
): { where: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (gameId) {
    clauses.push('game_id = ?');
    params.push(gameId);
  }
  if (filter?.region === UNSPECIFIED_REGION_FILTER) {
    clauses.push("region_key = ''");
  } else if (filter?.region) {
    clauses.push('region_key = ?');
    params.push(normalizeRegion(filter.region) ?? filter.region);
  }
  if (filter?.edition) {
    clauses.push('edition_key = ?');
    params.push(filter.edition);
  }
  if (filter?.cardType) {
    clauses.push('card_type_key = ?');
    params.push(filter.cardType);
  }
  if (filter?.excludeKeyCard) {
    clauses.push("card_type_key != 'key_card'");
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function getDailyBestHistoryMap(db: DB, filter?: VariantFilter, gameId?: string): Map<string, PricePoint[]> {
  const { where, params } = dailyBestFilterClause(filter, gameId);
  const rows = db
    .prepare(
      `SELECT game_id, day, MIN(list_price) AS list_price, MIN(final_price) AS final_price
       FROM daily_best
       ${where}
       GROUP BY game_id, day
       ORDER BY game_id ASC, day ASC`,
    )
    .all(...params) as { game_id: string; day: string; list_price: number | null; final_price: number | null }[];
  const map = new Map<string, PricePoint[]>();
  for (const row of rows) {
    const list = map.get(row.game_id) ?? [];
    list.push({
      t: row.day,
      listPrice: row.list_price,
      finalPrice: row.final_price,
      stackedPrice: bestStackPrice(row.final_price, 'subsidy')?.stackedPrice ?? null,
    });
    map.set(row.game_id, list);
  }
  return map;
}

interface LowestHistorySummary {
  lowestFinal: number | null;
  lowestList: number | null;
  lowestStacked: number | null;
  lowestAt: string | null;
}

/**
 * 与 shared `round2` 完全等价的 SQL 写法：正数下 Math.round(x*100)/100
 * 等于 trunc(x*100 + 0.5)/100，浮点运算顺序与 JS 保持一致。
 */
function sqlRound2(expr: string): string {
  return `(CAST(((${expr})) * 100 + 0.5 AS INTEGER) / 100.0)`;
}

/**
 * `bestStackPrice(price, 'subsidy')` 的 SQL 复刻（d.final_price 为每日最低价）。
 * 规则来源 packages/shared/src/coupons.ts 的 SUBSIDY_PLATFORM_COUPONS，
 * 口径与 `couponSaving(rule, price)` 的默认值一致：全是「单买直用」券，
 * 页面价没到门槛就是没到，不做凑单折算（`allowProrate` 只用于 topUpOption 参考值）。
 *   - >= 999：V3 满999减99
 *   - >= 300：V3 满300减50（满300减40、满200减30、8.5 折封顶 50 都不超过它）
 *   - >= 200：MAX(满200减30, 8.5 折封顶 50)
 *   - >= 100：MAX(满100减15, 8.5 折)
 *   - >= 30 ：MAX(满30减5, 8.5 折)
 *   - <  30 ：MAX(无门槛减5 最多抵页面价, 8.5 折)
 * 每个候选优惠额都先按与 shared `round2` 逐分等价的 SQL 取整，再取最大值，
 * 保证和 JS「先各自 round2 再比大小」完全一致（直接对未取整的原始值取 max 会差一分）。
 */
const SQL_SUBSIDY_STACKED = `CASE
    WHEN d.final_price IS NULL OR d.final_price <= 0 THEN NULL
    ELSE ${sqlRound2(`d.final_price - CASE
      WHEN d.final_price >= 999 THEN 99
      WHEN d.final_price >= 300 THEN 50
      WHEN d.final_price >= 200 THEN max(30, min(50, ${sqlRound2('d.final_price * 0.15')}))
      WHEN d.final_price >= 100 THEN max(15, ${sqlRound2('d.final_price * 0.15')})
      WHEN d.final_price >= 30 THEN max(5, ${sqlRound2('d.final_price * 0.15')})
      ELSE max(${sqlRound2('min(5, d.final_price)')}, ${sqlRound2('d.final_price * 0.15')})
    END`)}
  END`;

/**
 * 列表页只需要「历史最低摘要」，直接在 SQLite 侧聚合：
 * 不再把全部 daily_best 行搬回 JS 逐行算 bestStackPrice。
 * lowestAt 仍取「最低价当天最早的日期」，与逐行扫描时的严格小于比较完全一致。
 */
function getLowestHistoryMap(
  db: DB,
  filter?: VariantFilter,
  gameId?: string,
): Map<string, LowestHistorySummary> {
  const { where, params } = dailyBestFilterClause(filter, gameId);
  const rows = db
    .prepare(
      `WITH daily AS (
         SELECT game_id, day, MIN(list_price) AS list_price, MIN(final_price) AS final_price
         FROM daily_best
         ${where}
         GROUP BY game_id, day
       )
       SELECT
         d.game_id AS game_id,
         MIN(d.final_price) AS lowest_final,
         MIN(d.list_price) AS lowest_list,
         MIN(${SQL_SUBSIDY_STACKED}) AS lowest_stacked,
         (SELECT d2.day
          FROM daily d2
          WHERE d2.game_id = d.game_id AND d2.final_price IS NOT NULL
          ORDER BY d2.final_price ASC, d2.day ASC
          LIMIT 1) AS lowest_day
       FROM daily d
       GROUP BY d.game_id`,
    )
    .all(...params) as Array<{
    game_id: string;
    lowest_final: number | null;
    lowest_list: number | null;
    lowest_stacked: number | null;
    lowest_day: string | null;
  }>;
  const map = new Map<string, LowestHistorySummary>();
  for (const row of rows) {
    map.set(row.game_id, {
      lowestFinal: row.lowest_final,
      lowestList: row.lowest_list,
      lowestStacked: row.lowest_stacked,
      lowestAt: row.lowest_day ? `${row.lowest_day}T00:00:00.000Z` : null,
    });
  }
  return map;
}

export function getPriceSummaries(
  db: DB,
  filter?: VariantFilter,
  gameId?: string,
  prefetchedLatest?: readonly LatestObservationRow[],
): Map<string, GamePriceSummary> {
  // prefetchedLatest 让列表页 / 详情页一次 latestOffers 扫描同时喂给摘要、版本摘要与报价列表。
  const latest = prefetchedLatest ?? latestOffers(db, gameId);
  const groupedAll = new Map<string, LatestObservationRow[]>();
  const groupedFiltered = new Map<string, LatestObservationRow[]>();
  for (const row of latest) {
    if (!row.game_id || row.final_price == null) continue;
    const allList = groupedAll.get(row.game_id) ?? [];
    allList.push(row);
    groupedAll.set(row.game_id, allList);
    if (matchesVariantRow(row, filter)) {
      const list = groupedFiltered.get(row.game_id) ?? [];
      list.push(row);
      groupedFiltered.set(row.game_id, list);
    }
  }

  const historyByGame =
    groupedFiltered.size > 0
      ? getLowestHistoryMap(db, filter, gameId)
      : new Map<string, LowestHistorySummary>();
  const result = new Map<string, GamePriceSummary>();
  for (const [id, rows] of groupedFiltered) {
    const verifiedRows = rows.filter((row) => row.verified_subsidy === 1);
    const baseRows = verifiedRows.length > 0 ? verifiedRows : rows;
    // 同一款游戏同时有 NS1 与 NS2 卡带时，列表价与详情默认价都取 NS2 的，
    // 否则会被更便宜的 NS1 版本盖住，和用户实际想买的东西不是一回事。
    const ns2Rows = baseRows.filter((row) => cardTypeRank(row.card_type) < CARD_TYPE_PRIORITY.ns1);
    const sourceRows = ns2Rows.length > 0 ? ns2Rows : baseRows;
    const sorted = [...sourceRows].sort((a, b) => (a.final_price ?? Infinity) - (b.final_price ?? Infinity));
    const best = sorted[0];
    const allRowsForGame = groupedAll.get(id) ?? rows;
    const history = historyByGame.get(id);
    // 更新时间必须严格等于当前展示最低价那一条观测的采集时间，
    // 绝不能拿其它商品（更贵、更新）的时间戳来粉饰旧低价。
    const observedAt = best?.observed_at ?? '';
    const observedTime = Date.parse(observedAt);
    const regions = Array.from(
      new Set(allRowsForGame.map((r) => normalizeRegion(r.region)).filter((v): v is string => Boolean(v))),
    );
    const cardTypes = Array.from(
      new Set(allRowsForGame.map((r) => normalizeCardType(r.card_type, 'ns1'))),
    );
    result.set(id, withStackedFields({
      finalPrice: best?.final_price ?? null,
      listPrice: best?.list_price ?? null,
      lowestFinal: history?.lowestFinal ?? null,
      lowestList: history?.lowestList ?? null,
      lowestStacked: history?.lowestStacked ?? null,
      lowestAt: history?.lowestAt ?? null,
      observedAt: observedAt || null,
      listingCount: sourceRows.length,
      stale: Number.isFinite(observedTime) && Date.now() - observedTime > OFFER_STALE_MS,
      regions,
      cardTypes,
      hasKeyCard: cardTypes.includes('key_card'),
      subsidyVerified: verifiedRows.length > 0,
    }));
  }
  return result;
}

export function getGameWithPrice(
  db: DB,
  game: Game,
  summary?: GamePriceSummary | null,
  prefetchedLatest?: readonly LatestObservationRow[],
): GameWithPrice {
  const latest = prefetchedLatest ?? latestOffers(db, game.id);
  const price =
    summary === undefined
      ? getPriceSummaries(db, undefined, game.id, latest).get(game.id)
      : summary ?? undefined;
  const allowed = declaredCardTypeSet(game);
  const variantPrices = getVariantPriceSummaries(db, game.id, latest).get(game.id);
  const filteredVariants: Partial<Record<CardType, VariantPriceSummary>> = {};
  for (const [cardType, variant] of Object.entries(variantPrices ?? {}) as [
    CardType,
    VariantPriceSummary,
  ][]) {
    if (!allowed || allowed.has(cardType)) filteredVariants[cardType] = variant;
  }
  const priceSafe = price
    ? (() => {
        const cardTypes = allowed
          ? (price.cardTypes ?? []).filter((type) => allowed.has(type))
          : price.cardTypes ?? [];
        return { ...price, cardTypes, hasKeyCard: cardTypes.includes('key_card') };
      })()
    : price;
  const eshopSummary = getEshopSummary(db, game.id);
  const eshopPrices = [...eshopSummary.regions].sort((a, b) => a.country.localeCompare(b.country));
  return {
    ...game,
    price: priceSafe,
    variantPrices: Object.keys(filteredVariants).length > 0 ? filteredVariants : undefined,
    eshopPrices,
    eshopSummary,
    communitySummary: getCommunitySummaries(db, game.id).get(game.id),
  };
}

export interface EshopPriceInput {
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

export interface EshopIngestResult {
  upserted: number;
  historyInserted: number;
  fxUpdated: number;
  invalid: number;
}

/** Upsert daily exchange rates. `cnyPerUnit` means CNY for one unit of `currency`. */
export function upsertFxRates(
  db: DB,
  rates: Record<string, number>,
  source = 'open.er-api.com',
  fetchedAt = new Date().toISOString(),
): number {
  const statement = db.prepare(`
    INSERT INTO fx_rates (currency, cny_per_unit, source, fetched_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(currency) DO UPDATE SET
      cny_per_unit = excluded.cny_per_unit,
      source = excluded.source,
      fetched_at = excluded.fetched_at
  `);
  let updated = 0;
  for (const [currency, rate] of Object.entries(rates)) {
    if (!/^[A-Z]{3}$/.test(currency) || !Number.isFinite(rate) || rate <= 0) continue;
    statement.run(currency, rate, source, fetchedAt);
    updated += 1;
  }
  return updated;
}

function getFxRateMap(db: DB): Map<string, number> {
  const rows = db.prepare('SELECT currency, cny_per_unit FROM fx_rates').all() as {
    currency: string;
    cny_per_unit: number;
  }[];
  return new Map(rows.map((row) => [row.currency.toUpperCase(), row.cny_per_unit]));
}

type EshopRow = {
  game_id: string;
  country: string;
  nsuid: string | null;
  sales_status: string;
  regular_price: number | null;
  discount_price: number | null;
  currency: string | null;
  discount_start: string | null;
  discount_end: string | null;
  observed_at: string;
  cny_price: number | null;
  fx_rate: number | null;
};

function effectiveEshopPrice(regularPrice: number | null, discountPrice: number | null): number | null {
  return discountPrice != null && discountPrice > 0 ? discountPrice : regularPrice;
}

function rowToEshopPrice(row: EshopRow): EshopPrice {
  return {
    country: row.country,
    nsuid: row.nsuid,
    salesStatus: row.sales_status,
    regularPrice: row.regular_price,
    discountPrice: row.discount_price,
    currency: row.currency,
    discountStart: row.discount_start,
    discountEnd: row.discount_end,
    observedAt: row.observed_at,
    cnyPrice: row.cny_price,
    isHongKong: row.country.toUpperCase() === 'HK',
  };
}

export function ingestEshopPrices(
  db: DB,
  inputs: EshopPriceInput[],
  fxRates?: Record<string, number>,
): EshopIngestResult {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const result: EshopIngestResult = { upserted: 0, historyInserted: 0, fxUpdated: 0, invalid: 0 };
  if (fxRates) result.fxUpdated = upsertFxRates(db, fxRates, 'open.er-api.com', now);
  const rateMap = getFxRateMap(db);
  const currentStmt = db.prepare(`
    INSERT INTO eshop_prices (
      game_id, country, nsuid, sales_status, regular_price, discount_price,
      currency, discount_start, discount_end, observed_at, cny_price, fx_rate
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(game_id, country) DO UPDATE SET
      nsuid = excluded.nsuid,
      sales_status = excluded.sales_status,
      regular_price = excluded.regular_price,
      discount_price = excluded.discount_price,
      currency = excluded.currency,
      discount_start = excluded.discount_start,
      discount_end = excluded.discount_end,
      observed_at = excluded.observed_at,
      cny_price = excluded.cny_price,
      fx_rate = excluded.fx_rate
    WHERE excluded.observed_at >= eshop_prices.observed_at
  `);
  const historyStmt = db.prepare(`
    INSERT INTO eshop_price_history (
      game_id, country, nsuid, day, sales_status, regular_price, discount_price,
      currency, cny_price, fx_rate, discount_start, discount_end, observed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const lastHistoryStmt = db.prepare(`
    SELECT day, sales_status, regular_price, discount_price, currency
    FROM eshop_price_history
    WHERE game_id = ? AND country = ?
    ORDER BY observed_at DESC, id DESC
    LIMIT 1
  `);
  db.exec('BEGIN');
  try {
    for (const input of inputs) {
      const observedAt = normalizeObservedAt(input.observedAt, nowMs);
      if (!observedAt) {
        result.invalid += 1;
        continue;
      }
      const observed = new Date(observedAt);
      const country = input.country.toUpperCase();
      const regularPrice = input.regularPrice ?? null;
      const discountPrice = input.discountPrice ?? null;
      const currency = input.currency?.toUpperCase() ?? null;
      const fxRate = currency ? rateMap.get(currency) ?? null : null;
      const effective = effectiveEshopPrice(regularPrice, discountPrice);
      const cnyPrice = effective != null && fxRate != null ? round2(effective * fxRate) : null;
      currentStmt.run(
        input.gameId,
        country,
        input.nsuid ?? null,
        input.salesStatus,
        regularPrice,
        discountPrice,
        currency,
        input.discountStart ?? null,
        input.discountEnd ?? null,
        observedAt,
        cnyPrice,
        fxRate,
      );
      result.upserted += 1;

      const day = dayKey(observed);
      const last = lastHistoryStmt.get(input.gameId, country) as
        | {
            day: string;
            sales_status: string;
            regular_price: number | null;
            discount_price: number | null;
            currency: string | null;
          }
        | undefined;
      const changed =
        !last ||
        last.day !== day ||
        last.sales_status !== input.salesStatus ||
        last.regular_price !== regularPrice ||
        last.discount_price !== discountPrice ||
        last.currency !== currency;
      if (changed) {
        historyStmt.run(
          input.gameId,
          country,
          input.nsuid ?? null,
          day,
          input.salesStatus,
          regularPrice,
          discountPrice,
          currency,
          cnyPrice,
          fxRate,
          input.discountStart ?? null,
          input.discountEnd ?? null,
          observedAt,
          now,
        );
        result.historyInserted += 1;
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

export function getEshopPrices(db: DB, gameId: string): EshopPrice[] {
  const rows = db
    .prepare('SELECT * FROM eshop_prices WHERE game_id = ? ORDER BY country')
    .all(gameId) as unknown as EshopRow[];
  const prices = rows.map(rowToEshopPrice);
  const rateMap = getFxRateMap(db);
  for (const price of prices) {
    if (price.cnyPrice != null || !price.currency) continue;
    const effective = effectiveEshopPrice(price.regularPrice, price.discountPrice);
    const rate = rateMap.get(price.currency.toUpperCase());
    if (effective != null && rate != null) price.cnyPrice = round2(effective * rate);
  }
  const comparable = prices
    .map((price) => ({ price, cny: price.cnyPrice }))
    .filter((entry) => entry.cny != null && entry.price.salesStatus !== 'not_found');
  if (comparable.length > 0) {
    const lowestCny = Math.min(...comparable.map((entry) => entry.cny as number));
    for (const entry of comparable) {
      entry.price.isLowest = entry.cny === lowestCny;
    }
  }
  return prices;
}

export function getEshopSummary(db: DB, gameId: string): EshopPriceSummary {
  const regions = getEshopPrices(db, gameId);
  const sorted = [...regions].sort(
    (a, b) => (a.cnyPrice ?? Infinity) - (b.cnyPrice ?? Infinity) || a.country.localeCompare(b.country),
  );
  const lowest = sorted.find((price) => price.isLowest) ?? null;
  const hongKong = sorted.find((price) => price.country === 'HK') ?? null;
  const updatedAt = sorted.reduce(
    (latest, price) => (price.observedAt > latest ? price.observedAt : latest),
    '',
  );
  return { lowest, hongKong, regions: sorted, updatedAt: updatedAt || null };
}

export function getEshopHistory(db: DB, gameId: string): EshopHistory {
  const rows = db
    .prepare(`
      SELECT game_id, country, nsuid, day, sales_status, regular_price, discount_price,
             currency, cny_price, fx_rate, discount_start, discount_end, observed_at
      FROM eshop_price_history
      WHERE game_id = ?
      ORDER BY day ASC, observed_at ASC, id ASC
    `)
    .all(gameId) as Array<EshopRow & { day: string }>;
  const rateMap = getFxRateMap(db);
  const perDayCountry = new Map<string, EshopHistoryPoint>();
  for (const row of rows) {
    const effective = effectiveEshopPrice(row.regular_price, row.discount_price);
    let cnyPrice = row.cny_price;
    if (cnyPrice == null && effective != null && row.currency) {
      const rate = rateMap.get(row.currency.toUpperCase());
      if (rate != null) cnyPrice = round2(effective * rate);
    }
    const point: EshopHistoryPoint = {
      t: row.day,
      country: row.country,
      regularPrice: row.regular_price,
      discountPrice: row.discount_price,
      effectivePrice: effective,
      cnyPrice,
      currency: row.currency,
    };
    const key = `${row.day}|${row.country}`;
    const current = perDayCountry.get(key);
    if (
      !current ||
      (point.effectivePrice ?? Infinity) < (current.effectivePrice ?? Infinity) ||
      (point.effectivePrice === current.effectivePrice &&
        (point.cnyPrice ?? Infinity) < (current.cnyPrice ?? Infinity))
    ) {
      perDayCountry.set(key, point);
    }
  }
  const byDay = new Map<string, EshopHistoryPoint[]>();
  for (const point of perDayCountry.values()) {
    const list = byDay.get(point.t) ?? [];
    list.push(point);
    byDay.set(point.t, list);
  }
  const countries = new Map<string, Map<string, EshopHistoryPoint>>();
  for (const point of perDayCountry.values()) {
    const timeline = countries.get(point.country) ?? new Map<string, EshopHistoryPoint>();
    timeline.set(point.t, point);
    countries.set(point.country, timeline);
  }
  const lowest: EshopHistoryPoint[] = [];
  const latestByCountry = new Map<string, EshopHistoryPoint>();
  for (const day of [...byDay.keys()].sort()) {
    for (const [country, timeline] of countries) {
      const point = timeline.get(day);
      if (point) latestByCountry.set(country, point);
    }
    const candidates = [...latestByCountry.values()].filter((point) => point.effectivePrice != null);
    const withCny = candidates.filter((point) => point.cnyPrice != null);
    const pool = withCny.length > 0 ? withCny : candidates;
    if (pool.length === 0) continue;
    const best = [...pool].sort(
      (a, b) =>
        (a.cnyPrice ?? Infinity) - (b.cnyPrice ?? Infinity) ||
        (a.effectivePrice ?? Infinity) - (b.effectivePrice ?? Infinity),
    )[0];
    if (best) lowest.push({ ...best, t: day });
  }
  const hongKong = [...perDayCountry.values()]
    .filter((point) => point.country === 'HK')
    .sort((a, b) => a.t.localeCompare(b.t));
  return { lowest, hongKong };
}

/** 每款游戏的原始热度信号（由 listGamesWithPrice 一次聚合取回）。 */
export interface HotnessSignals {
  communityMentions: number;
  tipCount: number;
  offerCount: number;
  hasSubsidyPrice: boolean;
  maxSalesCount: number;
}

const EMPTY_HOTNESS_SIGNALS: HotnessSignals = {
  communityMentions: 0,
  tipCount: 0,
  offerCount: 0,
  hasSubsidyPrice: false,
  maxSalesCount: 0,
};

/**
 * 社区历史好价表名：新库可能已改名为 community_price_history，
 * 老库（以及当前 schema）仍是 community_prices，两者都兼容。
 */
function resolveCommunityHistoryTable(db: DB): 'community_price_history' | 'community_prices' {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type IN ('table', 'view')
         AND name IN ('community_price_history', 'community_prices')`,
    )
    .all() as { name: string }[];
  return rows.some((row) => row.name === 'community_price_history')
    ? 'community_price_history'
    : 'community_prices';
}

/**
 * 一次 SQL 聚合查出全部热度信号：
 * - communityMentions：社区历史提及条数（community_price_history / community_prices）；
 * - tipCount：站内玩家爆料条数；
 * - offerCount / hasSubsidyPrice / maxSalesCount：按 goodsId 取最新有效报价后聚合。
 *
 * 若 price_observations 上存在 sales_text / sales_count（或 sales）列则一并读取并解析销量，
 * 老库没有这些列时自动退化为 0，不需要额外迁移。
 */
export function getHotnessSignals(db: DB): Map<string, HotnessSignals> {
  const communityTable = resolveCommunityHistoryTable(db);
  const obsColumns = tableColumns(db, 'price_observations');
  const salesTextExpr = obsColumns.has('sales_text') ? 'po.sales_text' : 'NULL';
  const salesCountExpr = obsColumns.has('sales_count')
    ? 'po.sales_count'
    : obsColumns.has('sales')
      ? 'po.sales'
      : 'NULL';
  // 与 latestOffers 同口径的 48 小时活跃窗口：下架超过 2 天的僵尸报价不再抬高 offerCount / 百亿补贴信号。
  const cutoff = offerFreshnessCutoffIso();
  const rows = db
    .prepare(
      `WITH latest AS (
         SELECT po.id, po.game_id, po.goods_id, po.verified_subsidy, po.final_price,
                ${salesTextExpr} AS sales_text,
                ${salesCountExpr} AS sales_count
         FROM price_observations po
         WHERE po.final_price IS NOT NULL
           AND po.observed_at >= ?
           AND po.id = (
             SELECT po2.id
             FROM price_observations po2
             WHERE po2.goods_id = po.goods_id
               AND po2.final_price IS NOT NULL
               AND po2.observed_at >= ?
             ORDER BY po2.verified_subsidy DESC, po2.observed_at DESC, po2.id DESC
             LIMIT 1
           )
       ),
       market AS (
         SELECT game_id,
                COUNT(*) AS offer_count,
                MAX(verified_subsidy) AS has_subsidy,
                MAX(sales_count) AS max_sales_count,
                GROUP_CONCAT(DISTINCT sales_text) AS sales_texts
         FROM latest
         WHERE game_id IS NOT NULL
         GROUP BY game_id
       ),
       mentions AS (
         SELECT game_id, COUNT(*) AS c
         FROM ${communityTable}
         WHERE game_id IS NOT NULL
         GROUP BY game_id
       ),
       tips AS (
         SELECT game_id, COUNT(*) AS c
         FROM community_tips
         WHERE game_id IS NOT NULL
         GROUP BY game_id
       )
       SELECT g.id AS game_id,
              COALESCE(mn.c, 0) AS community_mentions,
              COALESCE(tp.c, 0) AS tip_count,
              COALESCE(mk.offer_count, 0) AS offer_count,
              COALESCE(mk.has_subsidy, 0) AS has_subsidy,
              COALESCE(mk.max_sales_count, 0) AS max_sales_count,
              mk.sales_texts AS sales_texts
       FROM games g
       LEFT JOIN mentions mn ON mn.game_id = g.id
       LEFT JOIN tips tp ON tp.game_id = g.id
       LEFT JOIN market mk ON mk.game_id = g.id`,
    )
    .all(cutoff, cutoff) as Array<{
    game_id: string;
    community_mentions: number;
    tip_count: number;
    offer_count: number;
    has_subsidy: number;
    max_sales_count: number | null;
    sales_texts: string | null;
  }>;
  const map = new Map<string, HotnessSignals>();
  for (const row of rows) {
    const numericSales = Number(row.max_sales_count ?? 0);
    let maxSalesCount =
      Number.isFinite(numericSales) && numericSales > 0 ? Math.round(numericSales) : 0;
    if (row.sales_texts) {
      for (const part of String(row.sales_texts).split(',')) {
        maxSalesCount = Math.max(maxSalesCount, parseSalesCount(part));
      }
    }
    map.set(String(row.game_id), {
      communityMentions: Number(row.community_mentions) || 0,
      tipCount: Number(row.tip_count) || 0,
      offerCount: Number(row.offer_count) || 0,
      hasSubsidyPrice: Number(row.has_subsidy) > 0,
      maxSalesCount,
    });
  }
  return map;
}

export function listGamesWithPrice(db: DB, filter?: VariantFilter): GameWithPrice[] {
  // 列表页原本要对全表跑 2 次 latestOffers（摘要 + 版本摘要），这里只跑一次后复用。
  const latest = latestOffers(db);
  const summaries = getPriceSummaries(db, filter, undefined, latest);
  const variantSummaries = getVariantPriceSummaries(db, undefined, latest);
  const communitySummaries = getCommunitySummaries(db);
  // 社区 / 爆料 / 在售报价 / 百补 / 销量全部由一次聚合查询取回，绝不按游戏逐条查库。
  const hotnessSignals = getHotnessSignals(db);
  const nowMs = Date.now();
  return listGames(db).map((game) => {
    const allowed = declaredCardTypeSet(game);
    const variantPrices = variantSummaries.get(game.id);
    const filteredVariants: Partial<Record<CardType, VariantPriceSummary>> = {};
    for (const [cardType, variant] of Object.entries(variantPrices ?? {}) as [
      CardType,
      VariantPriceSummary,
    ][]) {
      if (!allowed || allowed.has(cardType)) filteredVariants[cardType] = variant;
    }
    const rawPrice = summaries.get(game.id);
    const price = rawPrice
      ? (() => {
          const cardTypes = allowed
            ? (rawPrice.cardTypes ?? []).filter((type) => allowed.has(type))
            : rawPrice.cardTypes ?? [];
          return { ...rawPrice, cardTypes, hasKeyCard: cardTypes.includes('key_card') };
        })()
      : rawPrice;
    const communitySummary = communitySummaries.get(game.id);
    const signals = hotnessSignals.get(game.id) ?? EMPTY_HOTNESS_SIGNALS;
    const currentPrice = rawPrice?.finalPrice ?? null;
    const lowestReference = rawPrice?.lowestFinal ?? communitySummary?.lowest ?? null;
    const nearHistoricalLow =
      currentPrice != null &&
      lowestReference != null &&
      currentPrice > 0 &&
      currentPrice <= lowestReference * 1.05;
    const hotness = computeHotScore({
      platform: game.platform,
      releaseDate: game.releaseDate,
      metacriticScore: game.metacritic?.score ?? null,
      party: game.party,
      popularity: game.popularity,
      featured: game.featured,
      communityMentions: signals.communityMentions,
      tipCount: signals.tipCount,
      offerCount: signals.offerCount,
      hasSubsidyPrice: signals.hasSubsidyPrice,
      maxSalesCount: signals.maxSalesCount,
      nearHistoricalLow,
      nowMs,
    });
    return {
      ...game,
      price,
      variantPrices: Object.keys(filteredVariants).length > 0 ? filteredVariants : undefined,
      communitySummary,
      hotScore: hotness.score,
      hotBreakdown: hotness.breakdown,
    };
  });
}

/** 按 game + cardType 聚合每张卡带形态的当前核实价，避免详情/列表把 NS1 与 NS2 价格揉在一起。 */
export function getVariantPriceSummaries(
  db: DB,
  gameId?: string,
  prefetchedLatest?: readonly LatestObservationRow[],
): Map<string, Partial<Record<CardType, VariantPriceSummary>>> {
  const grouped = new Map<string, Map<CardType, LatestObservationRow[]>>();
  for (const row of prefetchedLatest ?? latestOffers(db, gameId)) {
    if (!row.game_id || row.final_price == null) continue;
    const cardType = normalizeCardType(row.card_type, 'ns1');
    const byType = grouped.get(row.game_id) ?? new Map<CardType, LatestObservationRow[]>();
    const list = byType.get(cardType) ?? [];
    list.push(row);
    byType.set(cardType, list);
    grouped.set(row.game_id, byType);
  }

  const result = new Map<string, Partial<Record<CardType, VariantPriceSummary>>>();
  for (const [gameId, byType] of grouped) {
    const out: Partial<Record<CardType, VariantPriceSummary>> = {};
    for (const [cardType, rows] of byType) {
      const verifiedRows = rows.filter((row) => row.verified_subsidy === 1);
      const sourceRows = verifiedRows.length > 0 ? verifiedRows : rows;
      const sorted = [...sourceRows].sort(
        (a, b) =>
          (a.final_price ?? Infinity) - (b.final_price ?? Infinity) ||
          Date.parse(b.observed_at) - Date.parse(a.observed_at),
      );
      const best = sorted[0];
      // 与 getPriceSummaries 同口径：时间戳只属于当前最低价本身。
      const observedAt = best?.observed_at ?? '';
      const observedTime = Date.parse(observedAt);
      out[cardType] = withStackedFields({
        finalPrice: best?.final_price ?? null,
        listPrice: best?.list_price ?? null,
        observedAt: observedAt || null,
        listingCount: sourceRows.length,
        stale: Number.isFinite(observedTime) && Date.now() - observedTime > OFFER_STALE_MS,
        regions: Array.from(
          new Set(
            sourceRows
              .map((row) => normalizeRegion(row.region))
              .filter((value): value is string => Boolean(value)),
          ),
        ),
        subsidyVerified: verifiedRows.length > 0,
      });
    }
    result.set(gameId, out);
  }
  return result;
}

export function getOffers(
  db: DB,
  gameId: string,
  limit = 20,
  filter?: VariantFilter,
  prefetchedLatest?: readonly LatestObservationRow[],
): ListingOffer[] {
  return (prefetchedLatest ?? latestOffers(db, gameId))
    .filter((row) => row.game_id === gameId && row.final_price != null && matchesVariantRow(row, filter))
    .slice(0, limit)
    .map(offerFromRow);
}

export function getVariants(
  db: DB,
  gameId: string,
  prefetchedLatest?: readonly LatestObservationRow[],
): VariantOption[] {
  const game = findGame(db, gameId);
  const allowed = game ? declaredCardTypeSet(game) : null;
  const rows = (prefetchedLatest ?? latestOffers(db, gameId)).filter(
    (row) =>
      row.game_id === gameId &&
      row.final_price != null &&
      (!allowed || allowed.has(normalizeCardType(row.card_type, 'ns1'))),
  );
  const map = new Map<string, VariantOption>();
  for (const row of rows) {
    const region = normalizeRegion(row.region) ?? '未标注';
    const edition = row.edition?.trim() || '标准版';
    const cardType = normalizeCardType(row.card_type, 'ns1');
    const key = `${region}|${edition}|${cardType}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        key,
        region,
        edition,
        cardType,
        label: formatVariantLabel(region, edition, cardType),
        finalPrice: row.final_price,
        listPrice: row.list_price,
        listingCount: 1,
        subsidyVerified: Boolean(row.verified_subsidy),
      });
    } else {
      existing.listingCount += 1;
      const rowVerified = Boolean(row.verified_subsidy);
      // 核实价优先于普通店铺价；同一口径里再取更低的价格。
      if (
        row.final_price != null &&
        (existing.finalPrice == null ||
          (rowVerified && !existing.subsidyVerified) ||
          (rowVerified === Boolean(existing.subsidyVerified) && row.final_price < existing.finalPrice))
      ) {
        existing.finalPrice = row.final_price;
        existing.listPrice = row.list_price;
        existing.subsidyVerified = rowVerified;
      }
    }
  }
  return Array.from(map.values())
    .map((variant) => withStackedFields(variant))
    .sort(
      (a, b) =>
        cardTypePriority(a.cardType) - cardTypePriority(b.cardType) ||
        (a.finalPrice ?? Infinity) - (b.finalPrice ?? Infinity),
    );
}

export function getHistory(db: DB, gameId: string, filter?: VariantFilter): PricePoint[] {
  return getDailyBestHistoryMap(db, filter, gameId).get(gameId) ?? [];
}

/** 每日最低实体报价（包含普通店铺）；默认不过滤百亿补贴标识，供历史接口按口径查询。 */
export function getOfferHistory(
  db: DB,
  gameId: string,
  filter?: VariantFilter,
  options: { verifiedOnly?: boolean } = {},
): PricePoint[] {
  const clauses = ['game_id = ?', 'final_price IS NOT NULL'];
  const params: (string | number)[] = [gameId];
  if (options.verifiedOnly) clauses.push('verified_subsidy = 1');
  if (filter?.region === UNSPECIFIED_REGION_FILTER) {
    clauses.push("(region IS NULL OR region = '')");
  } else if (filter?.region) {
    clauses.push('region = ?');
    params.push(normalizeRegion(filter.region) ?? filter.region);
  }
  if (filter?.edition) {
    clauses.push('edition = ?');
    params.push(filter.edition);
  }
  if (filter?.cardType) {
    clauses.push('card_type = ?');
    params.push(filter.cardType);
  }
  if (filter?.excludeKeyCard) clauses.push("card_type != 'key_card'");
  const rows = db
    .prepare(`
      SELECT observed_at, list_price, final_price, verified_subsidy
      FROM price_observations
      WHERE ${clauses.join(' AND ')}
      ORDER BY observed_at ASC
    `)
    .all(...params) as {
    observed_at: string;
    list_price: number | null;
    final_price: number | null;
    verified_subsidy: number | null;
  }[];
  const buckets = new Map<string, PricePoint>();
  for (const row of rows) {
    const day = dayKey(toDate(row.observed_at));
    const stackedPrice =
      bestStackPrice(row.final_price, row.verified_subsidy === 1 ? 'subsidy' : 'regular')
        ?.stackedPrice ?? null;
    const current = buckets.get(day);
    if (!current) {
      buckets.set(day, {
        t: day,
        listPrice: row.list_price,
        finalPrice: row.final_price,
        stackedPrice,
      });
      continue;
    }
    if (row.final_price != null && (current.finalPrice == null || row.final_price < current.finalPrice)) {
      current.finalPrice = row.final_price;
      current.stackedPrice = stackedPrice;
    }
    if (row.list_price != null && (current.listPrice == null || row.list_price < current.listPrice)) {
      current.listPrice = row.list_price;
    }
  }
  return [...buckets.values()].sort((a, b) => a.t.localeCompare(b.t));
}

export interface CommunityPriceIngestResult {
  inserted: number;
  updated: number;
  skipped: number;
}

export function ingestCommunityPrices(
  db: DB,
  rows: Array<Record<string, unknown>>,
): CommunityPriceIngestResult {
  const result: CommunityPriceIngestResult = { inserted: 0, updated: 0, skipped: 0 };
  if (!Array.isArray(rows) || rows.length === 0) return result;
  const gameRows = db.prepare('SELECT id, slug, title_zh FROM games').all() as Array<{
    id: string;
    slug: string;
    title_zh: string;
  }>;
  const bySlug = new Map(gameRows.map((row) => [row.slug, row.id]));
  const byTitle = new Map(gameRows.map((row) => [row.title_zh, row.id]));
  const insert = db.prepare(`
    INSERT OR IGNORE INTO community_prices (
      game_id, day, title, region, edition, card_type, price, price_condition,
      source_name, source_url, post_url, mirror_url, post_title, raw_line, note, retrieved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const existsByRawLine = db.prepare(`
    SELECT rowid AS id, card_type, price FROM community_prices
    WHERE game_id = ? AND day = ? AND region IS ? AND edition IS ? AND raw_line IS ?
    LIMIT 1
  `);
  // 没有原始行文本时，用「日期 + 版本 + 形态 + 价格」作为行身份，
  // 避免同一天同一版本下价格/形态不同的两条社区记录互相覆盖。
  const existsWithoutRawLine = db.prepare(`
    SELECT rowid AS id, card_type, price FROM community_prices
    WHERE game_id = ? AND day = ? AND region IS ? AND edition IS ? AND raw_line IS NULL
      AND price = ? AND card_type = ?
    LIMIT 1
  `);
  const update = db.prepare('UPDATE community_prices SET card_type = ?, price = ? WHERE rowid = ?');
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const slug = typeof row.catalogSlug === 'string' ? row.catalogSlug : '';
      const gameId = bySlug.get(slug) ?? byTitle.get(String(row.title ?? '')) ?? null;
      if (!gameId) {
        result.skipped += 1;
        continue;
      }
      const price = Number(row.price);
      if (!Number.isFinite(price) || price <= 0) {
        result.skipped += 1;
        continue;
      }
      const cardType = normalizeCardType(row.cardType, 'ns1');
      const day = String(row.date ?? '');
      const region = row.region != null ? String(row.region) : null;
      const edition = row.edition != null ? String(row.edition) : null;
      const rawLine = row.rawLine != null ? String(row.rawLine) : null;
      const existing = (
        rawLine != null
          ? existsByRawLine.get(gameId, day, region, edition, rawLine)
          : existsWithoutRawLine.get(gameId, day, region, edition, price, cardType)
      ) as
        | { id: number; card_type: string | null; price: number }
        | undefined;
      if (existing) {
        if (existing.card_type !== cardType || Number(existing.price) !== price) {
          update.run(cardType, price, existing.id);
          result.updated += 1;
        } else {
          result.skipped += 1;
        }
        continue;
      }
      const insertResult = insert.run(
        gameId,
        day,
        row.title != null ? String(row.title) : null,
        region,
        edition,
        cardType,
        price,
        row.priceCondition != null ? String(row.priceCondition) : null,
        row.sourceName != null ? String(row.sourceName) : null,
        row.sourceUrl != null ? String(row.sourceUrl) : null,
        row.postUrl != null ? String(row.postUrl) : null,
        row.mirrorUrl != null ? String(row.mirrorUrl) : null,
        row.postTitle != null ? String(row.postTitle) : null,
        rawLine,
        row.note != null ? String(row.note) : null,
        row.retrievedAt != null ? String(row.retrievedAt) : null,
      );
      const changes = Number(insertResult.changes ?? 0);
      if (changes > 0) result.inserted += changes;
      else result.skipped += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

export function seedCommunityPrices(
  db: DB,
  filePath = path.join(DATA_DIR, 'community-price-history.json'),
): number {
  if (!fs.existsSync(filePath)) return 0;
  let rows: Array<Record<string, unknown>>;
  try {
    rows = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Array<Record<string, unknown>>;
  } catch (error) {
    console.warn(`[community] failed to read ${filePath}: ${(error as Error).message}`);
    return 0;
  }
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  return ingestCommunityPrices(db, rows).inserted;
}

export function getCommunityHistory(db: DB, gameId: string, limit = 1200): CommunityPricePoint[] {
  const rows = db
    .prepare('SELECT * FROM community_prices WHERE game_id = ? ORDER BY day DESC, id DESC LIMIT ?')
    .all(gameId, limit) as Array<Record<string, unknown>>;
  // 先取最新 N 条，再反转成按时间升序返回（供前端画走势）。
  rows.reverse();
  return rows.map((row) => ({
    date: String(row.day),
    title: String(row.title ?? ''),
    region: row.region ? String(row.region) : undefined,
    edition: row.edition ? String(row.edition) : undefined,
    cardType: row.card_type ? normalizeCardType(row.card_type, 'ns1') : undefined,
    price: Number(row.price),
    priceCondition: row.price_condition ? String(row.price_condition) : undefined,
    sourceName: row.source_name ? String(row.source_name) : undefined,
    sourceUrl: row.source_url ? String(row.source_url) : undefined,
    postUrl: row.post_url ? String(row.post_url) : undefined,
    mirrorUrl: row.mirror_url ? String(row.mirror_url) : undefined,
    postTitle: row.post_title ? String(row.post_title) : undefined,
    rawLine: row.raw_line ? String(row.raw_line) : undefined,
    note: row.note ? String(row.note) : undefined,
    retrievedAt: row.retrieved_at ? String(row.retrieved_at) : undefined,
  }));
}

export function getCommunitySummaries(db: DB, gameId?: string): Map<string, CommunityPriceSummary> {
  const rows = (
    gameId
      ? db
          .prepare('SELECT game_id, day, price FROM community_prices WHERE game_id = ? ORDER BY day ASC, id ASC')
          .all(gameId)
      : db.prepare('SELECT game_id, day, price FROM community_prices ORDER BY day ASC, id ASC').all()
  ) as { game_id: string; day: string; price: number }[];
  const summaries = new Map<string, CommunityPriceSummary>();
  for (const row of rows) {
    const current = summaries.get(row.game_id);
    if (!current) {
      summaries.set(row.game_id, {
        lowest: row.price,
        latest: row.price,
        latestDate: row.day,
        count: 1,
      });
      continue;
    }
    current.lowest = Math.min(current.lowest, row.price);
    current.latest = row.price;
    current.latestDate = row.day;
    current.count += 1;
  }
  return summaries;
}

export function getObservations(db: DB, gameId: string, limit = 200): PriceObservation[] {
  const rows = db
    .prepare(
      `SELECT * FROM price_observations WHERE game_id = ?
       ORDER BY observed_at DESC LIMIT ?`,
    )
    .all(gameId, limit) as unknown as LatestObservationRow[];
  return rows.map((row) => withStackedFields({
    id: row.id,
    goodsId: row.goods_id,
    gameId: row.game_id ?? undefined,
    title: row.title,
    shopName: row.shop_name ?? undefined,
    url: row.url ?? undefined,
    imageUrl: row.image_url ?? undefined,
    listPrice: row.list_price,
    finalPrice: row.final_price,
    subsidy: Boolean(row.subsidy),
    verifiedSubsidy: Boolean(row.verified_subsidy),
    couponText: row.coupon_text ?? undefined,
    source: row.source === 'activity' ? 'activity' : row.source === 'detail' ? 'detail' : 'search',
    observedAt: row.observed_at,
    region: normalizeRegion(row.region) ?? row.region ?? undefined,
    edition: row.edition ?? undefined,
    cardType: normalizeCardType(row.card_type, 'ns1'),
  }));
}

export interface Stats {
  games: number;
  tracked: number;
  listings: number;
  observations: number;
  lastObservedAt: string | null;
  eshopGames: number;
  eshopQuotes: number;
  eshopLastObservedAt: string | null;
}

export function getStats(db: DB): Stats {
  const games = (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c;
  const tracked = (db.prepare('SELECT COUNT(*) AS c FROM games WHERE tracked = 1').get() as { c: number }).c;
  // listings 与「当前在售」同口径：只数 48 小时内有价去重 goods_id；
  // observations / lastObservedAt 保持历史总记录与最近观测时间。
  const listings = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT goods_id) AS c FROM price_observations
         WHERE final_price IS NOT NULL AND observed_at >= ?`,
      )
      .get(offerFreshnessCutoffIso()) as { c: number }
  ).c;
  const observations = (db.prepare('SELECT COUNT(*) AS c FROM price_observations').get() as { c: number }).c;
  const last = db
    .prepare('SELECT MAX(observed_at) AS last FROM price_observations WHERE final_price IS NOT NULL')
    .get() as { last: string | null };
  const eshopGames = (
    db.prepare('SELECT COUNT(DISTINCT game_id) AS c FROM eshop_prices WHERE regular_price IS NOT NULL').get() as {
      c: number;
    }
  ).c;
  const eshopQuotes = (
    db.prepare('SELECT COUNT(*) AS c FROM eshop_prices WHERE regular_price IS NOT NULL').get() as { c: number }
  ).c;
  const eshopLast = db
    .prepare('SELECT MAX(observed_at) AS last FROM eshop_prices WHERE regular_price IS NOT NULL')
    .get() as { last: string | null };
  return {
    games,
    tracked,
    listings,
    observations,
    lastObservedAt: last.last ?? null,
    eshopGames,
    eshopQuotes,
    eshopLastObservedAt: eshopLast.last ?? null,
  };
}

export interface DailyBestSnapshotRow {
  gameId: string;
  regionKey: string;
  editionKey: string;
  cardTypeKey: CardType;
  day: string;
  listPrice: number | null;
  finalPrice: number | null;
  updatedAt: string;
}

export interface PublicSnapshot {
  version: 1;
  exportedAt: string;
  stats: Stats;
  games: Game[];
  observations: PriceObservationInput[];
  dailyBest: DailyBestSnapshotRow[];
  fxRates: Record<string, number>;
  eshopPrices: EshopPriceInput[];
}

export interface SnapshotImportResult {
  games: number;
  observationsInserted: number;
  dailyBestUpserted: number;
  eshopUpserted: number;
}

/** 导出脱敏公共价格快照（不含任何账号/Cookie），供桌面端本地 SQLite 一键同步。 */
export function exportPublicSnapshot(db: DB): PublicSnapshot {
  // 与增量价格快照共用同一套 observations / dailyBest / fxRates / eshopPrices 构造逻辑。
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    stats: getStats(db),
    games: listGames(db),
    ...buildSnapshotPriceParts(db, null),
  };
}

/**
 * 将云端公开快照幂等合并进本地 SQLite（保留本机已有更早/更新的采集记录）。
 * 目录与价格分别走 importCatalogSnapshot / importPriceSnapshot，行为与旧实现完全一致。
 */
export function importPublicSnapshot(db: DB, snapshot: PublicSnapshot): SnapshotImportResult {
  const catalog = importCatalogSnapshot(db, {
    games: Array.isArray(snapshot.games) ? snapshot.games : [],
  });
  const price = importPriceSnapshot(db, snapshot);
  return { ...price, games: catalog.games };
}

// ---------------------------------------------------------------------------
// 低带宽增量同步：目录指纹 + 价格/目录增量快照
// ---------------------------------------------------------------------------

/** since 游标允许回溯的最大窗口：30 天，超出即退化为全量，避免客户端拿过期游标永久漏数据。 */
const SNAPSHOT_SINCE_MAX_AGE_MS = 30 * 86_400_000;
/** 允许的未来时钟漂移：10 分钟（与观测时间校验口径一致）。 */
const SNAPSHOT_SINCE_MAX_FUTURE_MS = 10 * 60_000;
/** 只接受 ISO 8601 日期时间，避免把 `Date.parse` 额外容忍的杂格式当成同步游标。 */
const SNAPSHOT_SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/**
 * 归一化增量同步游标 `?since=`：
 * 合法 ISO 时间且落在 [now - 30d, now + 10min] 内才采用，否则返回 null（优雅退化为全量）。
 */
export function normalizeSinceParam(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!SNAPSHOT_SINCE_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const now = Date.now();
  if (ms < now - SNAPSHOT_SINCE_MAX_AGE_MS) return null;
  if (ms > now + SNAPSHOT_SINCE_MAX_FUTURE_MS) return null;
  return new Date(ms).toISOString();
}

/**
 * 目录指纹：games 表 (id, updated_at) 按 id 升序拼接后的 SHA-256 前 16 位 hex。
 * 空库也返回确定值，客户端只比较这一个 ~16 字节字符串即可判断目录是否需重拉。
 */
export function computeCatalogVersion(db: DB): string {
  const rows = db.prepare('SELECT id, updated_at FROM games ORDER BY id ASC').all() as Array<{
    id: string;
    updated_at: string;
  }>;
  const hash = crypto.createHash('sha256');
  for (const row of rows) hash.update(`${row.id}|${row.updated_at}\n`);
  return hash.digest('hex').slice(0, 16);
}

export interface PublicPriceSnapshot {
  version: 2;
  exportedAt: string;
  catalogVersion: string;
  gameCount: number;
  incremental: boolean;
  since: string | null;
  stats: Stats;
  observations: PriceObservationInput[];
  dailyBest: DailyBestSnapshotRow[];
  fxRates: Record<string, number>;
  eshopPrices: EshopPriceInput[];
}

export interface PublicCatalogSnapshot {
  version: 2;
  exportedAt: string;
  catalogVersion: string;
  incremental: boolean;
  since: string | null;
  totalGames: number;
  games: Game[];
}

interface SnapshotPriceParts {
  observations: PriceObservationInput[];
  dailyBest: DailyBestSnapshotRow[];
  fxRates: Record<string, number>;
  eshopPrices: EshopPriceInput[];
}

/**
 * 构造价格快照四件套，同样被全量 exportPublicSnapshot 复用。
 * since 为 null 时给全量（observations 仍只含 48h 内最新报价）；有值时只保留游标之后的增量。
 */
function buildSnapshotPriceParts(db: DB, since: string | null): SnapshotPriceParts {
  const observations: PriceObservationInput[] = latestOffers(db)
    .filter((row) => since === null || row.observed_at >= since)
    .map((row) => ({
      goodsId: row.goods_id,
      gameId: row.game_id ?? undefined,
      title: row.title,
      shopName: row.shop_name ?? undefined,
      url: row.url ?? undefined,
      imageUrl: row.image_url ?? undefined,
      listPrice: row.list_price,
      finalPrice: row.final_price,
      subsidy: Boolean(row.subsidy),
      verifiedSubsidy: Boolean(row.verified_subsidy),
      couponText: row.coupon_text ?? undefined,
      source: row.source === 'activity' ? 'activity' : row.source === 'detail' ? 'detail' : 'search',
      observedAt: row.observed_at,
      region: normalizeRegion(row.region) ?? row.region ?? undefined,
      edition: row.edition ?? undefined,
      cardType: normalizeCardType(row.card_type, 'ns1'),
    }));

  const dailySql = `SELECT game_id, region_key, edition_key, card_type_key, day, list_price, final_price, updated_at
       FROM daily_best ${since === null ? '' : 'WHERE updated_at >= ? '}ORDER BY game_id ASC, day ASC`;
  const dailyRows = (
    since === null ? db.prepare(dailySql).all() : db.prepare(dailySql).all(since)
  ) as Array<{
    game_id: string;
    region_key: string;
    edition_key: string;
    card_type_key: string;
    day: string;
    list_price: number | null;
    final_price: number | null;
    updated_at: string;
  }>;
  const dailyBest: DailyBestSnapshotRow[] = dailyRows.map((row) => ({
    gameId: row.game_id,
    regionKey: row.region_key,
    editionKey: row.edition_key,
    cardTypeKey: normalizeCardType(row.card_type_key, 'ns1'),
    day: row.day,
    listPrice: row.list_price,
    finalPrice: row.final_price,
    updatedAt: row.updated_at,
  }));

  // 汇率表只有约 100 字节，增量同步也整份下发，避免客户端多跑一次请求。
  const fxRates = Object.fromEntries(getFxRateMap(db).entries());

  const eshopSql = `SELECT * FROM eshop_prices ${
    since === null ? '' : 'WHERE observed_at >= ? '
  }ORDER BY game_id ASC, country ASC`;
  const eshopRows = (
    since === null ? db.prepare(eshopSql).all() : db.prepare(eshopSql).all(since)
  ) as unknown as EshopRow[];
  const eshopPrices: EshopPriceInput[] = eshopRows.map((row) => ({
    gameId: row.game_id,
    country: row.country,
    nsuid: row.nsuid,
    salesStatus: row.sales_status,
    regularPrice: row.regular_price,
    discountPrice: row.discount_price,
    currency: row.currency,
    discountStart: row.discount_start,
    discountEnd: row.discount_end,
    observedAt: row.observed_at,
  }));

  return { observations, dailyBest, fxRates, eshopPrices };
}

/** 增量价格快照（version 2）：带目录指纹与游标，供桌面端/安卓端/原生后台盯价低带宽同步。 */
export function exportPriceSnapshot(
  db: DB,
  options?: { since?: string | null },
): PublicPriceSnapshot {
  const since = normalizeSinceParam(options?.since);
  const gameCount = (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c;
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    catalogVersion: computeCatalogVersion(db),
    gameCount,
    incremental: since !== null,
    since,
    stats: getStats(db),
    ...buildSnapshotPriceParts(db, since),
  };
}

/** 增量目录快照（version 2）：since 缺失时全量，有值时只含新增/变更游戏。 */
export function exportCatalogSnapshot(
  db: DB,
  options?: { since?: string | null },
): PublicCatalogSnapshot {
  const since = normalizeSinceParam(options?.since);
  const games =
    since === null
      ? listGames(db)
      : (
          db
            .prepare(
              'SELECT * FROM games WHERE updated_at >= ? ORDER BY featured DESC, title_zh ASC',
            )
            .all(since) as Record<string, unknown>[]
        ).map(gameFromRow);
  const totalGames = (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c;
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    catalogVersion: computeCatalogVersion(db),
    incremental: since !== null,
    since,
    totalGames,
    games,
  };
}

/** 幂等导入目录快照：与旧 importPublicSnapshot 的 games 分支同一实现（内存事务批量 upsert）。 */
export function importCatalogSnapshot(
  db: DB,
  snapshot: Pick<PublicCatalogSnapshot, 'games'>,
): { games: number } {
  const games = Array.isArray(snapshot.games) ? snapshot.games : [];
  if (games.length === 0) return { games: 0 };
  return { games: upsertGames(db, games, new Date().toISOString()) };
}

/** 幂等导入价格快照：观测 / 每日历史 / eShop 合并逻辑从旧 importPublicSnapshot 原样抽出。 */
export function importPriceSnapshot(
  db: DB,
  snapshot: Pick<PublicPriceSnapshot, 'observations' | 'dailyBest' | 'eshopPrices' | 'fxRates'>,
): SnapshotImportResult {
  const ingestRes =
    Array.isArray(snapshot.observations) && snapshot.observations.length > 0
      ? ingestObservations(db, snapshot.observations)
      : { inserted: 0 };

  let dailyBestUpserted = 0;
  if (Array.isArray(snapshot.dailyBest) && snapshot.dailyBest.length > 0) {
    const stmt = db.prepare(`
      INSERT INTO daily_best (game_id, region_key, edition_key, card_type_key, day, list_price, final_price, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(game_id, region_key, edition_key, card_type_key, day) DO UPDATE SET
        list_price = CASE
          WHEN daily_best.list_price IS NULL THEN excluded.list_price
          WHEN excluded.list_price IS NULL THEN daily_best.list_price
          ELSE MIN(daily_best.list_price, excluded.list_price)
        END,
        final_price = CASE
          WHEN daily_best.final_price IS NULL THEN excluded.final_price
          WHEN excluded.final_price IS NULL THEN daily_best.final_price
          ELSE MIN(daily_best.final_price, excluded.final_price)
        END,
        updated_at = MAX(daily_best.updated_at, excluded.updated_at)
    `);
    db.exec('BEGIN');
    try {
      for (const row of snapshot.dailyBest) {
        stmt.run(
          row.gameId,
          row.regionKey,
          row.editionKey,
          normalizeCardType(row.cardTypeKey, 'ns1'),
          row.day,
          row.listPrice ?? null,
          row.finalPrice ?? null,
          row.updatedAt ?? new Date().toISOString(),
        );
        dailyBestUpserted += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const eshopRes =
    Array.isArray(snapshot.eshopPrices) && snapshot.eshopPrices.length > 0
      ? ingestEshopPrices(db, snapshot.eshopPrices, snapshot.fxRates)
      : { upserted: 0 };

  return {
    games: 0,
    observationsInserted: ingestRes.inserted,
    dailyBestUpserted,
    eshopUpserted: eshopRes.upserted,
  };
}
