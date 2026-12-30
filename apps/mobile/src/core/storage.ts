/**
 * 移动端本机存储：IndexedDB（`cardradar_mobile_v1`）+ 内存回退。
 *
 * 职责：
 * 1. 保存云端公开快照（314+ 游戏、48h 有效最低价索引、每日历史、四区 eShop 报价）、
 *    同步游标（ETag / lastSyncedAt）；
 * 2. 保存用户本机数据（券包 / 心愿单 / 收藏柜 / 提醒配置与命中 / 领券日志 / 主题）；
 * 3. 提供与服务端完全一致的 **48 小时报价过期** 口径（超过 48h 不再是当前报价，
 *    24–48h 标记 `isStale`）；
 * 4. 提供与桌面端兼容的 JSON 备份导入导出，且递归剥离任何凭证字段。
 *
 * 所有函数在 Node / 无 IndexedDB 环境自动回退到内存 Map，离线单测不启动浏览器。
 */
import type { CardType, Game, PriceObservationInput, GamePriceSummary } from '@cardradar/shared';
import type {
  MobileAlertConfig,
  MobileAlertHit,
  MobileBackupPayload,
  MobileClaimEntry,
  MobileClaimLog,
  MobileCollectionItem,
  MobileCollectionStatus,
  MobileCouponItem,
  MobileCouponScope,
  MobileCouponStatus,
  MobileCouponType,
  MobileDailyBestRow,
  MobileEshopPriceInput,
  MobileFreshOffer,
  MobileGameSummary,
  MobileSnapshotPayload,
  MobileSnapshotState,
  MobileWallet,
  MobileWebhookFormat,
  MobileWishlistItem,
} from './types.ts';

// ---------------------------------------------------------------------------
// 1. 常量
// ---------------------------------------------------------------------------

/** 报价过期硬门槛：超过 48 小时的观测不再是当前报价。 */
export const OFFER_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/** 临期门槛：超过 24 小时但仍在 48 小时内的报价标记 `isStale`。 */
export const OFFER_STALE_MS = 24 * 60 * 60 * 1000;

/** 本机数据库名。 */
export const MOBILE_DB_NAME = 'cardradar_mobile_v1';

const SNAPSHOT_STORE = 'snapshot';
const USER_STORE = 'user';
const SNAPSHOT_KEY = 'public';
const CLAIM_LOG_LIMIT = 200;
const ALERT_HIT_LIMIT = 500;

/** 四区 eShop 报价（港 / 日 / 美 / 欧）。 */
export const MOBILE_ESHOP_COUNTRIES: readonly string[] = ['HK', 'JP', 'US', 'EU'];

const VALID_CARD_TYPES: ReadonlySet<CardType> = new Set(['ns1', 'ns2_full', 'ns2_hybrid', 'key_card']);

function asCardType(value: unknown): CardType | null {
  return typeof value === 'string' && VALID_CARD_TYPES.has(value as CardType) ? (value as CardType) : null;
}

function normalizeCardTypes(rawTypes: unknown, fallbackType: CardType | null): CardType[] {
  const seen = new Set<CardType>();
  if (Array.isArray(rawTypes)) {
    for (const item of rawTypes) {
      const valid = asCardType(item);
      if (valid) seen.add(valid);
    }
  } else {
    const single = asCardType(rawTypes);
    if (single) seen.add(single);
  }
  if (seen.size === 0 && fallbackType) seen.add(fallbackType);
  return Array.from(seen);
}

const DEFAULT_ALERT_CONFIG: MobileAlertConfig = {
  enabled: false,
  intervalMinutes: 360,
  webhookFormat: 'generic',
  webhookUrl: '',
};

// ---------------------------------------------------------------------------
// 2. 存储抽象（IndexedDB 优先，自动回退内存）
// ---------------------------------------------------------------------------

interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

const memoryStores = new Map<string, Map<string, unknown>>();

function memoryStore(name: string): KeyValueStore {
  let bucket = memoryStores.get(name);
  if (!bucket) {
    bucket = new Map<string, unknown>();
    memoryStores.set(name, bucket);
  }
  const store = bucket;
  return {
    async get(key) {
      return store.get(key);
    },
    async set(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async clear() {
      store.clear();
    },
  };
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let memoryFallbackActive = false;

function indexedDbAvailable(): boolean {
  return typeof globalThis !== 'undefined' && (globalThis as { indexedDB?: IDBFactory }).indexedDB != null;
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (!indexedDbAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB.open(MOBILE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) db.createObjectStore(SNAPSHOT_STORE);
        if (!db.objectStoreNames.contains(USER_STORE)) db.createObjectStore(USER_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  // 打开失败时释放缓存，下一次调用可重新尝试；否则一次失败会永久锁死为内存回退。
  dbPromise = pending.then((db) => {
    if (!db) dbPromise = null;
    return db;
  });
  return dbPromise;
}

function idbStore(db: IDBDatabase, name: string): KeyValueStore {
  return {
    async get(key) {
      return new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction(name, 'readonly');
        const request = tx.objectStore(name).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('读取本机数据失败'));
        tx.onabort = () => reject(tx.error ?? new Error('读取本机数据失败'));
      });
    },
    async set(key, value) {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        tx.objectStore(name).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('写入本机数据失败'));
        tx.onabort = () => reject(tx.error ?? new Error('写入本机数据失败'));
      });
    },
    async delete(key) {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        tx.objectStore(name).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('删除本机数据失败'));
      });
    },
    async clear() {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        tx.objectStore(name).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('清空本机数据失败'));
      });
    },
  };
}

async function getStore(name: string): Promise<KeyValueStore> {
  const db = await openDatabase();
  if (db) {
    memoryFallbackActive = false;
    return idbStore(db, name);
  }
  memoryFallbackActive = true;
  return memoryStore(name);
}

/**
 * 当前是否退回到内存存储（IndexedDB 不可用或打开失败）。
 *
 * 内存模式下的本机数据不会持久化，UI 可据此提示用户检查浏览器存储权限。
 */
export function isUsingMemoryFallback(): boolean {
  return memoryFallbackActive;
}

// ---------------------------------------------------------------------------
// 3. 通用工具
// ---------------------------------------------------------------------------

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const SENSITIVE_KEY_PATTERN = /(?:token|cookie|secret|password|authorization)/i;

/**
 * 递归剥离任何 `token` / `cookie` / `secret` / `password` / `authorization` 字段。
 *
 * 备份、导出、Webhook 载荷都必须先过这一层，确保凭证永远不会离开本机。
 */
export function stripSensitiveFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => stripSensitiveFields(entry)) as unknown as T;
  }
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    out[key] = stripSensitiveFields(entry);
  }
  return out as unknown as T;
}

// ---------------------------------------------------------------------------
// 4. 快照同步
// ---------------------------------------------------------------------------

/** 最小 fetch 形状（浏览器 / Capacitor / 单测注入都兼容）。 */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponseLike>;

interface SnapshotRecord {
  payload: MobileSnapshotPayload;
  etag: string | null;
  lastSyncedAt: string;
}

/** 校验并归一化公开快照；结构不合法时抛出中文错误。 */
export function parseMobileSnapshot(input: unknown): MobileSnapshotPayload {
  const record = asRecord(input);
  if (!record) throw new Error('公开快照格式不正确：不是 JSON 对象');
  if (record.version !== 1) throw new Error('公开快照版本不受支持：需要 version=1');
  const games = asArray(record.games);
  const observations = asArray(record.observations);
  if (!Array.isArray(record.games) || games.length === 0) {
    throw new Error('公开快照缺少游戏目录（games 为空）');
  }
  if (!Array.isArray(record.observations)) {
    throw new Error('公开快照缺少报价数据（observations 不是数组）');
  }
  const exportedAt = asString(record.exportedAt) ?? new Date().toISOString();
  return {
    version: 1,
    exportedAt,
    stats: asRecord(record.stats) as MobileSnapshotPayload['stats'],
    games: games as Game[],
    observations: observations as PriceObservationInput[],
    dailyBest: asArray(record.dailyBest) as MobileDailyBestRow[],
    fxRates: (asRecord(record.fxRates) ?? {}) as Record<string, number>,
    eshopPrices: asArray(record.eshopPrices) as MobileEshopPriceInput[],
  };
}

/**
 * 计算 48 小时内仍然有效的报价，并按价格升序排序。
 *
 * 与服务端口径一致：`observedAt` 超过 48 小时直接丢弃（不算当前报价）；
 * 超过 24 小时但不足 48 小时的标记 `isStale: true`，提示用户价格可能已变。
 */
export function computeFreshBestOffers(
  snapshot: MobileSnapshotPayload | null,
  now: Date = new Date(),
): MobileFreshOffer[] {
  if (!snapshot) return [];
  const nowMs = now.getTime();
  const gamesById = new Map<string, Game>();
  for (const game of snapshot.games ?? []) {
    if (game && typeof game.id === 'string') gamesById.set(game.id, game);
  }
  const offers: MobileFreshOffer[] = [];
  for (const raw of snapshot.observations ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const gameId = typeof raw.gameId === 'string' ? raw.gameId : '';
    if (!gameId) continue;
    const finalPrice = asFiniteNumber(raw.finalPrice);
    if (finalPrice == null || finalPrice <= 0) continue;
    const observedAt = asString(raw.observedAt);
    if (!observedAt) continue;
    const observedMs = Date.parse(observedAt);
    if (!Number.isFinite(observedMs)) continue;
    const ageMs = nowMs - observedMs;
    if (ageMs > OFFER_MAX_AGE_MS) continue;
    const game = gamesById.get(gameId);
    offers.push({
      gameId,
      slug: asString(game?.slug) ?? '',
      title: asString(game?.titleZh) ?? asString(raw.title) ?? '',
      goodsId: typeof raw.goodsId === 'string' ? raw.goodsId : '',
      finalPrice: round2(finalPrice),
      listPrice: asFiniteNumber(raw.listPrice),
      url: asString(raw.url),
      imageUrl: asString(raw.imageUrl),
      cardType: asCardType(raw.cardType),
      region: asString(raw.region),
      observedAt,
      isStale: ageMs > OFFER_STALE_MS,
      ageMs,
    });
  }
  offers.sort((a, b) => a.finalPrice - b.finalPrice || b.observedAt.localeCompare(a.observedAt));
  return offers;
}

function buildGamePriceSummary(
  offers: MobileFreshOffer[],
  dailyBest: MobileDailyBestRow[],
): GamePriceSummary | null {
  if (offers.length === 0 && dailyBest.length === 0) return null;
  const best = offers[0] ?? null;
  let lowestFinal: number | null = null;
  let lowestList: number | null = null;
  let lowestAt: string | null = null;
  for (const row of dailyBest) {
    const price = asFiniteNumber(row.finalPrice);
    if (price == null) continue;
    if (lowestFinal == null || price < lowestFinal) {
      lowestFinal = round2(price);
      lowestList = asFiniteNumber(row.listPrice);
      lowestAt = asString(row.day) ?? null;
    }
  }
  const regions = Array.from(
    new Set(offers.map((offer) => offer.region).filter((value): value is string => Boolean(value))),
  );
  const cardTypes = Array.from(
    new Set(offers.map((offer) => offer.cardType).filter((value): value is NonNullable<typeof value> => Boolean(value))),
  );
  return {
    finalPrice: best?.finalPrice ?? null,
    listPrice: best?.listPrice ?? null,
    lowestFinal,
    lowestList,
    lowestAt,
    observedAt: best?.observedAt ?? null,
    listingCount: offers.length,
    stale: best ? best.isStale : true,
    regions,
    cardTypes,
  };
}

/**
 * 由快照生成离线游戏摘要（列表 / 详情 / 心愿单比对共用）。
 *
 * 只包含 48h 有效报价与四区 eShop 报价；每日历史保留全部日期，用于走势图。
 */
export function buildMobileGameSummaries(
  snapshot: MobileSnapshotPayload | null,
  now: Date = new Date(),
): MobileGameSummary[] {
  if (!snapshot) return [];
  const offers = computeFreshBestOffers(snapshot, now);
  const offersByGame = new Map<string, MobileFreshOffer[]>();
  for (const offer of offers) {
    const list = offersByGame.get(offer.gameId) ?? [];
    list.push(offer);
    offersByGame.set(offer.gameId, list);
  }
  const dailyByGame = new Map<string, MobileDailyBestRow[]>();
  for (const row of snapshot.dailyBest ?? []) {
    if (!row || typeof row.gameId !== 'string') continue;
    const list = dailyByGame.get(row.gameId) ?? [];
    list.push(row);
    dailyByGame.set(row.gameId, list);
  }
  const eshopByGame = new Map<string, MobileEshopPriceInput[]>();
  for (const quote of snapshot.eshopPrices ?? []) {
    if (!quote || typeof quote.gameId !== 'string') continue;
    if (!MOBILE_ESHOP_COUNTRIES.includes(quote.country)) continue;
    const list = eshopByGame.get(quote.gameId) ?? [];
    list.push(quote);
    eshopByGame.set(quote.gameId, list);
  }

  return (snapshot.games ?? []).map((rawGame) => {
    // 脏快照兜底：展示与数组字段全部归一化，避免下游 toLowerCase / .map 抛错白屏。
    const game = (asRecord(rawGame) ?? {}) as unknown as Partial<Game>;
    const gameId = asString(game.id) ?? '';
    const slug = asString(game.slug) ?? '';
    const titleOriginal = asString(game.titleOriginal) ?? '';
    const titleZh = asString(game.titleZh) ?? (titleOriginal || slug);
    const platform: Game['platform'] = game.platform === 'switch2' ? 'switch2' : 'switch';
    const cardType = asCardType(game.cardType);
    const cardTypes = normalizeCardTypes(game.cardTypes, cardType);
    const media = asRecord(game.media);
    const cover = asString(media?.coverSmall) ?? asString(media?.cover) ?? null;
    const releaseDate = asString(game.releaseDate) ?? null;
    const gameOffers = offersByGame.get(gameId) ?? [];
    const daily = (dailyByGame.get(gameId) ?? [])
      .slice()
      .sort((a, b) => String(a.day).localeCompare(String(b.day)));
    return {
      id: gameId,
      slug,
      titleZh,
      titleOriginal,
      platform,
      cardType,
      cardTypes,
      cover,
      releaseDate,
      price: buildGamePriceSummary(gameOffers, daily),
      bestOffer: gameOffers[0] ?? null,
      offers: gameOffers,
      eshop: (eshopByGame.get(gameId) ?? []).slice().sort((a, b) => a.country.localeCompare(b.country)),
      dailyHistory: daily,
    };
  });
}

/** 读取本机快照状态（含 48h 有效最低价索引）。 */
export async function readSnapshotState(now: Date = new Date()): Promise<MobileSnapshotState> {
  const store = await getStore(SNAPSHOT_STORE);
  const record = asRecord(await store.get(SNAPSHOT_KEY));
  const payload = record ? asRecord(record.payload) : null;
  let snapshot: MobileSnapshotPayload | null = null;
  if (payload) {
    try {
      snapshot = parseMobileSnapshot(payload);
    } catch {
      snapshot = null;
    }
  }
  const offers = computeFreshBestOffers(snapshot, now);
  return {
    payload: snapshot,
    etag: record ? (asString(record.etag) ?? null) : null,
    lastSyncedAt: record ? (asString(record.lastSyncedAt) ?? null) : null,
    gameCount: snapshot?.games.length ?? 0,
    offerCount: snapshot?.observations.length ?? 0,
    offers,
  };
}

/** 直接写入快照（离线导入 / 单测用）。 */
export async function writeSnapshotPayload(
  payload: MobileSnapshotPayload,
  etag: string | null = null,
  lastSyncedAt: string = new Date().toISOString(),
): Promise<void> {
  const store = await getStore(SNAPSHOT_STORE);
  const record: SnapshotRecord = { payload, etag, lastSyncedAt };
  await store.set(SNAPSHOT_KEY, record);
}

export interface SyncSnapshotOptions {
  /** 云端根地址，例如 `https://cardradar.cc`。 */
  cloudUrl: string;
  /** 上次同步拿到的 ETag；传空表示全量拉取。 */
  etag?: string | null;
  fetchImpl?: FetchLike;
  /** 瞬时失败重试的总尝试次数（默认 3）。 */
  attempts?: number;
  /** 重试基础退避毫秒数（默认 300，单测可传 0）。 */
  retryDelayMs?: number;
}

export type SyncSnapshotResult =
  | { ok: true; notModified: true; etag: string | null; lastSyncedAt: string | null }
  | {
      ok: true;
      notModified: false;
      snapshot: MobileSnapshotPayload;
      etag: string | null;
      lastSyncedAt: string;
      games: number;
      offers: number;
    }
  | { ok: false; error: string; status?: number };

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function defaultFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: FetchLike }).fetch;
  if (!candidate) {
    throw new Error('当前运行环境没有 fetch，无法同步公开快照');
  }
  return candidate;
}

/** 是否属于可以自动重试的瞬时失败。 */
function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * 从云端同步公开价格快照。
 *
 * - 带 `If-None-Match`；命中 304 时返回 `{ ok: true, notModified: true }` 且**不清空本地库**；
 * - 网络异常 / 502 / 503 / 504 自动重试（默认 3 次尝试，指数退避）；
 * - 其余失败返回中文错误，离线状态保留原有快照。
 */
export async function syncSnapshotFromCloud(options: SyncSnapshotOptions): Promise<SyncSnapshotResult> {
  const base = typeof options.cloudUrl === 'string' ? options.cloudUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return { ok: false, error: '同步失败：云端地址为空' };
  const endpoint = `${base}/api/snapshot`;
  const attempts = Math.max(1, Math.min(5, Math.floor(options.attempts ?? 3)));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 300);
  let fetchImpl: FetchLike;
  try {
    fetchImpl = options.fetchImpl ?? defaultFetch();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const headers: Record<string, string> = { accept: 'application/json' };
  const etag = typeof options.etag === 'string' && options.etag.trim() ? options.etag.trim() : '';
  if (etag) headers['If-None-Match'] = etag;

  let lastError = '';
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response: FetchResponseLike;
    try {
      response = await fetchImpl(endpoint, { method: 'GET', headers });
    } catch (error) {
      lastError = `同步失败：网络请求出错（${error instanceof Error ? error.message : String(error)}）`;
      lastStatus = undefined;
      if (attempt < attempts) await sleep(retryDelayMs * attempt);
      continue;
    }

    if (response.status === 304) {
      const record = asRecord(await (await getStore(SNAPSHOT_STORE)).get(SNAPSHOT_KEY));
      return {
        ok: true,
        notModified: true,
        etag: response.headers?.get('etag') ?? etag ?? null,
        lastSyncedAt: record ? (asString(record.lastSyncedAt) ?? null) : null,
      };
    }

    if (!response.ok) {
      lastStatus = response.status;
      lastError = `同步失败：云端返回 HTTP ${response.status}`;
      if (isTransientStatus(response.status) && attempt < attempts) {
        await sleep(retryDelayMs * attempt);
        continue;
      }
      return { ok: false, error: lastError, status: response.status };
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      lastError = '同步失败：云端返回的不是合法 JSON';
      if (attempt < attempts) {
        await sleep(retryDelayMs * attempt);
        continue;
      }
      return { ok: false, error: lastError };
    }

    let snapshot: MobileSnapshotPayload;
    try {
      snapshot = parseMobileSnapshot(raw);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const responseEtag = response.headers?.get('etag') ?? null;
    const lastSyncedAt = new Date().toISOString();
    await writeSnapshotPayload(snapshot, responseEtag, lastSyncedAt);
    return {
      ok: true,
      notModified: false,
      snapshot,
      etag: responseEtag,
      lastSyncedAt,
      games: snapshot.games.length,
      offers: snapshot.observations.length,
    };
  }
  return { ok: false, error: lastError || '同步失败：重试次数已用尽', status: lastStatus };
}

// ---------------------------------------------------------------------------
// 5. 用户本机数据
// ---------------------------------------------------------------------------

/** 主题偏好。 */
export type MobileTheme = 'system' | 'light' | 'dark';

async function readUserValue(key: string): Promise<unknown> {
  const store = await getStore(USER_STORE);
  return store.get(key);
}

async function writeUserValue(key: string, value: unknown): Promise<void> {
  const store = await getStore(USER_STORE);
  await store.set(key, value);
}

/** 读取本机券包；没有同步过时返回 `null`。 */
export async function readWallet(): Promise<MobileWallet | null> {
  const value = asRecord(await readUserValue('wallet'));
  if (!value) return null;
  const items = asArray(value.items).filter((item): item is MobileCouponItem => asRecord(item) !== null);
  return {
    accountLabel: asString(value.accountLabel) ?? '本机券包',
    updatedAt: asString(value.updatedAt) ?? new Date(0).toISOString(),
    items: items.map((item) => normalizeCouponItem(item)),
  };
}

export async function writeWallet(wallet: MobileWallet | null): Promise<void> {
  await writeUserValue('wallet', wallet ? stripSensitiveFields(wallet) : null);
}

export async function readWishlist(): Promise<MobileWishlistItem[]> {
  return asArray(await readUserValue('wishlist'))
    .map((item) => normalizeWishlistItem(item))
    .filter((item): item is MobileWishlistItem => item !== null);
}

export async function writeWishlist(items: MobileWishlistItem[]): Promise<void> {
  await writeUserValue('wishlist', stripSensitiveFields(items.slice(0, 200)));
}

export async function readCollection(): Promise<MobileCollectionItem[]> {
  return asArray(await readUserValue('collection'))
    .map((item) => normalizeCollectionItem(item))
    .filter((item): item is MobileCollectionItem => item !== null);
}

export async function writeCollection(items: MobileCollectionItem[]): Promise<void> {
  await writeUserValue('collection', stripSensitiveFields(items.slice(0, 500)));
}

export async function readAlertConfig(): Promise<MobileAlertConfig> {
  const value = asRecord(await readUserValue('alertConfig'));
  if (!value) return { ...DEFAULT_ALERT_CONFIG };
  const format = asString(value.webhookFormat);
  const webhookFormat: MobileWebhookFormat =
    format === 'bark' || format === 'feishu' || format === 'dingtalk' || format === 'generic'
      ? format
      : 'generic';
  const interval = asFiniteNumber(value.intervalMinutes);
  return {
    enabled: value.enabled === true,
    intervalMinutes: interval != null && interval >= 15 ? Math.floor(interval) : DEFAULT_ALERT_CONFIG.intervalMinutes,
    webhookFormat,
    webhookUrl: asString(value.webhookUrl) ?? '',
  };
}

export async function writeAlertConfig(config: MobileAlertConfig): Promise<void> {
  await writeUserValue('alertConfig', stripSensitiveFields(config));
}

export async function readAlertHits(): Promise<MobileAlertHit[]> {
  return asArray(await readUserValue('alertHits'))
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      slug: asString(item.slug) ?? '',
      date: asString(item.date) ?? '',
      titleZh: asString(item.titleZh) ?? undefined,
      targetPrice: asFiniteNumber(item.targetPrice) ?? 0,
      price: asFiniteNumber(item.price) ?? 0,
      basis: (item.basis === 'estimate' ? 'estimate' : 'quote') as MobileAlertHit['basis'],
      hitAt: asString(item.hitAt) ?? new Date(0).toISOString(),
    }))
    .filter((item) => item.slug.length > 0 && item.date.length > 0);
}

export async function appendAlertHits(hits: MobileAlertHit[]): Promise<MobileAlertHit[]> {
  if (hits.length === 0) return readAlertHits();
  const existing = await readAlertHits();
  const merged = [...existing, ...hits].slice(-ALERT_HIT_LIMIT);
  await writeUserValue('alertHits', stripSensitiveFields(merged));
  return merged;
}

export async function readClaimLogs(): Promise<MobileClaimLog[]> {
  return asArray(await readUserValue('claimLogs'))
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      id: asString(item.id) ?? '',
      at: asString(item.at) ?? new Date(0).toISOString(),
      entry: (asString(item.entry) ?? 'coupon_center') as MobileClaimEntry,
      status: (asString(item.status) ?? 'failed') as MobileClaimLog['status'],
      message: asString(item.message) ?? '',
      gameSlug: asString(item.gameSlug) ?? null,
    }))
    .filter((item) => item.id.length > 0);
}

export async function appendClaimLog(log: MobileClaimLog): Promise<void> {
  const existing = await readClaimLogs();
  const merged = [...existing, log].slice(-CLAIM_LOG_LIMIT);
  await writeUserValue('claimLogs', stripSensitiveFields(merged));
}

export async function readTheme(): Promise<MobileTheme> {
  const value = asString(await readUserValue('theme'));
  return value === 'light' || value === 'dark' ? value : 'system';
}

export async function writeTheme(theme: MobileTheme): Promise<void> {
  await writeUserValue('theme', theme);
}

/** 清空本机快照与用户数据（退出登录 / 重置用）。 */
export async function clearMobileStorage(): Promise<void> {
  const snapshot = await getStore(SNAPSHOT_STORE);
  const user = await getStore(USER_STORE);
  await snapshot.clear();
  await user.clear();
  for (const bucket of memoryStores.values()) bucket.clear();
}

// ---------------------------------------------------------------------------
// 6. 归一化与备份
// ---------------------------------------------------------------------------

const COUPON_TYPES: readonly MobileCouponType[] = [
  'platform_subsidy',
  'promo_general',
  'regional',
  'checkin',
  'egg_smash',
  'shop',
  'payment_instant',
];
const COUPON_SCOPES: readonly MobileCouponScope[] = ['all', 'category', 'product', 'shop', 'region'];
const COUPON_STATUSES: readonly MobileCouponStatus[] = [
  'available',
  'used',
  'expired',
  'pending_claim',
  'claim_failed',
];
const COLLECTION_STATUSES: readonly MobileCollectionStatus[] = ['playing', 'backlog', 'beaten', 'sold'];
const CARD_TYPES = ['ns1', 'ns2_full', 'ns2_hybrid', 'key_card'] as const;

function normalizeCouponItem(value: unknown): MobileCouponItem {
  const record = asRecord(value) ?? {};
  const type = COUPON_TYPES.includes(record.type as MobileCouponType)
    ? (record.type as MobileCouponType)
    : 'promo_general';
  const scope = COUPON_SCOPES.includes(record.scope as MobileCouponScope)
    ? (record.scope as MobileCouponScope)
    : 'all';
  const status = COUPON_STATUSES.includes(record.status as MobileCouponStatus)
    ? (record.status as MobileCouponStatus)
    : 'available';
  const discountKind = record.discountKind === 'percent' ? 'percent' : 'fixed_amount';
  return {
    id: asString(record.id) ?? `coupon:${shortId(JSON.stringify(value))}`,
    type,
    title: asString(record.title) ?? '优惠券',
    discountKind,
    amount: asFiniteNumber(record.amount),
    percent: asFiniteNumber(record.percent),
    maxDiscount: asFiniteNumber(record.maxDiscount),
    threshold: asFiniteNumber(record.threshold) ?? 0,
    scope,
    scopeRefs: asArray(record.scopeRefs).filter((item): item is string => typeof item === 'string'),
    regionCode: asString(record.regionCode),
    shopId: asString(record.shopId),
    validFrom: asString(record.validFrom) ?? new Date(0).toISOString(),
    validTo: asString(record.validTo) ?? new Date(0).toISOString(),
    claimedAt: asString(record.claimedAt),
    status,
    sourceEntry: (asString(record.sourceEntry) ?? 'brand_subsidy_activity') as MobileClaimEntry,
    stackable: record.stackable !== false,
    requiresVerify: record.requiresVerify === true,
  };
}

function shortId(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 归一化心愿单条目；缺 slug 或目标价非法时返回 `null`。 */
export function normalizeWishlistItem(value: unknown): MobileWishlistItem | null {
  const record = asRecord(value);
  if (!record) return null;
  const slug = asString(record.slug)?.trim();
  const targetPrice = asFiniteNumber(record.targetPrice);
  if (!slug || targetPrice == null || targetPrice <= 0 || targetPrice > 100_000) return null;
  const item: MobileWishlistItem = { slug, targetPrice: round2(targetPrice) };
  const note = asString(record.note);
  if (note) item.note = note.slice(0, 160);
  const addedAt = asString(record.addedAt);
  if (addedAt) item.addedAt = addedAt;
  return item;
}

/** 归一化收藏柜条目；缺 slug、购入价或枚举非法时返回 `null`。 */
export function normalizeCollectionItem(
  value: unknown,
  fallbackNow: string | null = new Date().toISOString(),
): MobileCollectionItem | null {
  const record = asRecord(value);
  if (!record) return null;
  const slug = asString(record.slug)?.trim();
  const purchasePrice = asFiniteNumber(record.purchasePrice);
  if (!slug || purchasePrice == null || purchasePrice < 0) return null;
  const cardType = CARD_TYPES.includes(record.cardType as (typeof CARD_TYPES)[number])
    ? (record.cardType as (typeof CARD_TYPES)[number])
    : null;
  if (!cardType) return null;
  const status = COLLECTION_STATUSES.includes(record.status as MobileCollectionStatus)
    ? (record.status as MobileCollectionStatus)
    : 'backlog';
  const item: MobileCollectionItem = {
    id: asString(record.id) ?? `${slug}:${cardType}`,
    slug,
    purchasePrice: round2(purchasePrice),
    cardType,
    status,
  };
  const purchaseDate = asString(record.purchaseDate);
  if (purchaseDate) item.purchaseDate = purchaseDate;
  const region = asString(record.region);
  if (region) item.region = region;
  const edition = asString(record.edition);
  if (edition) item.edition = edition;
  const channel = asString(record.channel);
  if (channel) item.channel = channel;
  const soldPrice = asFiniteNumber(record.soldPrice);
  if (soldPrice != null) item.soldPrice = soldPrice;
  const soldDate = asString(record.soldDate);
  if (soldDate) item.soldDate = soldDate;
  const note = asString(record.note);
  if (note) item.note = note.slice(0, 240);
  const updatedAt = asString(record.updatedAt) ?? fallbackNow;
  if (updatedAt) item.updatedAt = updatedAt;
  return item;
}

function normalizeWallet(value: unknown): MobileWallet | null {
  const record = asRecord(value);
  if (!record) return null;
  const items = asArray(record.items).map((item) => normalizeCouponItem(item));
  return {
    accountLabel: asString(record.accountLabel) ?? '本机券包',
    updatedAt: asString(record.updatedAt) ?? new Date().toISOString(),
    items: items.slice(0, 100),
  };
}

/**
 * 导出脱敏 JSON 备份（与桌面端字段兼容）：只含收藏柜、心愿单与券包。
 *
 * Webhook 地址、主题、日志与任何凭证都不会写进备份。
 */
export async function exportSanitizedBackup(now: Date = new Date()): Promise<MobileBackupPayload> {
  const [collection, wishlist, wallet] = await Promise.all([readCollection(), readWishlist(), readWallet()]);
  return stripSensitiveFields({
    version: 1 as const,
    exportedAt: now.toISOString(),
    collection,
    wishlist,
    wallet: wallet
      ? {
          accountLabel: wallet.accountLabel,
          updatedAt: wallet.updatedAt,
          items: wallet.items,
        }
      : null,
  });
}

/** 备份导入结果（合并写回，不覆盖本机已有其它条目）。 */
export interface MobileBackupImportResult {
  collection: number;
  wishlist: number;
  wallet: boolean;
}

/**
 * 导入 JSON 备份并合并写回。
 *
 * 先递归剥离敏感字段，再做结构与枚举校验；结构不合法时抛出中文错误，
 * 本机已有数据保持不动。
 */
export async function importSanitizedBackup(input: unknown): Promise<MobileBackupImportResult> {
  const raw = typeof input === 'string' ? parseJson(input) : input;
  const sanitized = asRecord(stripSensitiveFields(raw));
  if (!sanitized) throw new Error('备份文件格式不正确：不是 JSON 对象');
  if (sanitized.version !== 1) throw new Error('备份文件版本不受支持：需要 version=1');
  if (
    sanitized.collection !== undefined &&
    sanitized.collection !== null &&
    !Array.isArray(sanitized.collection)
  ) {
    throw new Error('备份文件格式不正确：collection 不是数组');
  }
  if (sanitized.wishlist !== undefined && sanitized.wishlist !== null && !Array.isArray(sanitized.wishlist)) {
    throw new Error('备份文件格式不正确：wishlist 不是数组');
  }
  if (sanitized.wallet !== undefined && sanitized.wallet !== null && !asRecord(sanitized.wallet)) {
    throw new Error('备份文件格式不正确：wallet 不是对象');
  }

  const importedCollection = asArray(sanitized.collection)
    .map((item) => normalizeCollectionItem(item, null))
    .filter((item): item is MobileCollectionItem => item !== null);
  const importedWishlist = asArray(sanitized.wishlist)
    .map((item) => normalizeWishlistItem(item))
    .filter((item): item is MobileWishlistItem => item !== null);
  const importedWallet = asRecord(sanitized.wallet) ? normalizeWallet(sanitized.wallet) : null;

  if (importedCollection.length > 0) {
    const existing = await readCollection();
    const byId = new Map(existing.map((item) => [item.id ?? item.slug, item]));
    for (const item of importedCollection) byId.set(item.id ?? item.slug, item);
    await writeCollection(Array.from(byId.values()));
  }
  if (importedWishlist.length > 0) {
    const existing = await readWishlist();
    const bySlug = new Map(existing.map((item) => [item.slug, item]));
    for (const item of importedWishlist) bySlug.set(item.slug, item);
    await writeWishlist(Array.from(bySlug.values()));
  }
  if (importedWallet) {
    await writeWallet(importedWallet);
  }

  return {
    collection: importedCollection.length,
    wishlist: importedWishlist.length,
    wallet: importedWallet !== null,
  };
}

function parseJson(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    throw new Error('备份文件格式不正确：不是合法 JSON');
  }
}

/** 序列化为可直接分享的 JSON 文本（已脱敏）。 */
export function serializeBackup(payload: MobileBackupPayload): string {
  return `${JSON.stringify(stripSensitiveFields(payload), null, 2)}\n`;
}
