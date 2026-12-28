/**
 * CardRadar 本地桌面端 Sidecar（方案 A 内核，未来可由 Tauri 轻壳直接包装）。
 *
 * 严格落实 docs/architecture/multi-platform-coupon-design.md 全部安全红线与 ADR-1：
 * 1. 只绑定 127.0.0.1（绝不监听公网/局域网接口）；
 * 2. 所有 /api/local/* 接口强制校验 Host 白名单、Origin 白名单与一次性随机 Bearer Token；
 * 3. 本机券包（wallet.json）、心愿单（wishlist.json）、卡带收藏（collection.json）、
 *    价格提醒配置（alerts.json / alert-state.json）与本地 SQLite 数据库仅存于 ~/.cardradar/，
 *    以 0600 权限落盘，绝不上传云端；
 * 4. 仅通过只读 /api/snapshot 从云端拉取公开价格基准合并进本地 SQLite；
 * 5. 不包含任何支付、加购、下单、自动兑换积分能力。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  ClaimOrchestrator,
  estimatePersonalizedPrice,
  ProfileLock,
  SessionMachine,
  type ClaimQueuePolicy,
  type CouponClaimResult,
  type CouponItem,
  type CouponType,
  type PddCoreAdapter,
  type PriceBaseline,
  type QrLoginSession,
  type UserCouponWallet,
  type VerifyReason,
} from '@cardradar/pdd-core';
import { createLocalReadOnlyApp } from '@cardradar/local-db';
import {
  CATALOG_PATH,
  DATA_DIR,
  findGame,
  getCommunitySummaries,
  getEshopSummary,
  getPriceSummaries,
  getStats,
  getVariants,
  importPublicSnapshot,
  openDb,
  ROOT,
  seedCommunityPrices,
  seedFromCatalog,
  type DB,
  type PublicSnapshot,
} from '@cardradar/local-db';
import { pickDefaultVariant, round2, type CardType } from '@cardradar/shared';
import { DesktopChromiumAdapter } from './pdd-browser-adapter.js';
import { ClientUpdater } from './updater.js';

export interface WishlistItem {
  slug: string;
  targetPrice: number;
  note?: string;
  addedAt: string;
}

export type CollectionStatus = 'playing' | 'backlog' | 'beaten' | 'sold';

export interface CollectionEntry {
  id: string;
  slug: string;
  purchasePrice: number;
  purchaseDate: string;
  region: string;
  edition: string;
  cardType: CardType;
  channel: string;
  status: CollectionStatus;
  soldPrice: number | null;
  soldDate: string | null;
  note?: string;
  updatedAt: string;
}

export interface EnrichedCollectionEntry extends CollectionEntry {
  titleZh: string;
  platform: string | null;
  cover: string | null;
  cardTypes: CardType[];
  currentMarketPrice: number | null;
  marketSource: 'subsidy' | 'ordinary' | 'community' | 'none';
  estimatedResaleValue: number | null;
  netPlayCost: number | null;
  keyCardWarning: boolean;
  ns2UpgradeHint: string | null;
  eshopLowestCny: number | null;
  eshopHkCny: number | null;
}

export interface CollectionPortfolioSummary {
  totalEntries: number;
  totalOwned: number;
  totalSold: number;
  totalInvested: number;
  totalResaleValue: number;
  totalRealizedReturn: number;
  estimatedNetPlayCost: number;
  avgNetPlayCost: number | null;
  keyCardCount: number;
}

export interface AlertConfig {
  desktopNotifications: boolean;
  checkIntervalMinutes: number;
  webhookUrl: string | null;
  webhookFormat: 'generic' | 'bark' | 'feishu' | 'dingtalk';
  anonymousShareOptIn: boolean;
  anonymousShareCount: number;
}

export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  desktopNotifications: true,
  checkIntervalMinutes: 30,
  webhookUrl: null,
  webhookFormat: 'generic',
  anonymousShareOptIn: false,
  anonymousShareCount: 0,
};

export interface AlertNotificationStateEntry {
  price: number;
  notifiedAt: string;
}

export type AlertNotificationState = Record<string, AlertNotificationStateEntry>;

export interface AlertDeliveryRecord {
  ok: boolean;
  error: string | null;
  at: string;
}

export interface DesktopSyncMeta {
  lastSyncedAt: string | null;
  lastCloudUrl: string | null;
  snapshotExportedAt?: string;
  /** 上一次云端快照的 ETag，用于下次同步发 `If-None-Match` 走 304 短路。 */
  snapshotEtag?: string;
}

export interface DesktopSidecarOptions {
  dataDir?: string;
  dbPath?: string;
  /** 安装根目录（更新引擎据此识别 Git 工作副本 / 便携目录）；默认当前工作目录。 */
  appRoot?: string;
  cloudApiBase?: string;
  authToken?: string;
  webDist?: string;
  mediaDataDir?: string;
  fetchImpl?: typeof fetch;
  /**
   * 后台价格提醒轮询间隔（毫秒）。默认 0 表示关闭（测试环境默认不启动定时器）；
   * 仅当大于 0 时才会启动 `.unref()` 定时器。
   */
  alertIntervalMs?: number;
  /**
   * 拼多多本机适配器。测试可注入纯内存实现；未传入时首次访问
   * `/api/local/pdd/*` 才会懒创建真实 Chromium 适配器。
   */
  pddAdapter?: PddCoreAdapter;
  /** 领券编排策略覆盖项；未指定的字段沿用 `@cardradar/pdd-core` 的默认值。 */
  claimPolicy?: Partial<ClaimQueuePolicy>;
  /** 当前客户端版本（用于更新检查比对，默认读取 apps/desktop/package.json）。 */
  currentVersion?: string;
  /** 更新清单地址（默认 `${cloudApiBase}/api/client/latest`）。 */
  updateManifestUrl?: string;
  /**
   * 是否启动后台自动检查更新。sidecar 默认关闭（保证库调用与测试完全离线），
   * CLI 会按 `--no-update-check` 显式开启。
   */
  autoCheckUpdates?: boolean;
  /** 测试注入的更新引擎；未传入时按 sidecar 配置懒创建真实引擎。 */
  updater?: ClientUpdater;
  /** 应用更新后需要重启时的回调（CLI 用它优雅关停并拉起新版本）。 */
  onRequestRestart?: () => void | Promise<void>;
}

/** 桌面端选项的兼容别名。 */
export type DesktopAppOptions = DesktopSidecarOptions;

export interface DesktopSidecarRuntime {
  app: Hono;
  db: DB;
  authToken: string;
  dataDir: string;
  dbPath: string;
  syncMetaPath: string;
  cloudApiBase: string;
  lock: ProfileLock;
  sessionMachine: SessionMachine;
  /** 客户端更新引擎（工作台更新面板 / 自动化测试共用）。 */
  updater: ClientUpdater;
  stopScheduler: () => void;
  close: () => Promise<void>;
}

const DEFAULT_DESKTOP_DIR = path.join(os.homedir(), '.cardradar');
const DEFAULT_CLOUD_API = (process.env.CARD_CLOUD_API ?? 'https://cardradar.cc').replace(/\/+$/, '');

const ALLOWED_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const ALLOWED_ORIGIN_RE = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?|tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/i;

const couponItemSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.enum([
    'platform_subsidy',
    'promo_general',
    'regional',
    'checkin',
    'egg_smash',
    'shop',
    'payment_instant',
  ]),
  title: z.string().min(1).max(120),
  discountKind: z.enum(['fixed_amount', 'percent']),
  amount: z.number().finite().nonnegative().nullable(),
  percent: z.number().finite().min(0).max(100).nullable(),
  maxDiscount: z.number().finite().nonnegative().nullable(),
  threshold: z.number().finite().nonnegative(),
  scope: z.enum(['all', 'category', 'product', 'shop', 'region']).default('all'),
  scopeRefs: z.array(z.string()).default([]),
  regionCode: z.string().nullable().default(null),
  shopId: z.string().nullable().default(null),
  validFrom: z.string().min(1),
  validTo: z.string().min(1),
  claimedAt: z.string().nullable().default(null),
  status: z.enum(['available', 'used', 'expired', 'pending_claim', 'claim_failed']).default('available'),
  sourceEntry: z
    .enum([
      'brand_subsidy_activity',
      'coupon_center',
      'checkin_page',
      'egg_smash_page',
      'monthly_card',
      'personal_center',
    ])
    .default('brand_subsidy_activity'),
  stackable: z.boolean().default(true),
  requiresVerify: z.boolean().default(false),
});

const walletPutSchema = z.object({
  accountLabel: z.string().min(1).max(60).default('本机券包'),
  items: z.array(couponItemSchema).max(100),
});

const wishlistItemSchema = z.object({
  slug: z.string().min(1).max(120),
  targetPrice: z.number().finite().min(20).max(2000),
  note: z.string().max(160).optional(),
  addedAt: z.string().optional(),
});

const wishlistPutSchema = z.object({
  items: z.array(wishlistItemSchema).max(200),
});

const collectionItemSchema = z.object({
  id: z.string().min(1).max(80).optional(),
  slug: z.string().min(1).max(120),
  purchasePrice: z.number().finite().min(0).max(10_000),
  purchaseDate: z.string().max(40).optional(),
  region: z.string().max(40).optional(),
  edition: z.string().max(80).optional(),
  cardType: z.enum(['ns1', 'ns2_full', 'ns2_hybrid', 'key_card']),
  channel: z.string().max(80).optional(),
  status: z.enum(['playing', 'backlog', 'beaten', 'sold']),
  soldPrice: z.number().finite().min(0).max(10_000).nullable().optional(),
  soldDate: z.string().max(40).nullable().optional(),
  note: z.string().max(240).optional(),
  updatedAt: z.string().max(40).optional(),
});

const collectionPutSchema = z.object({
  items: z.array(collectionItemSchema).max(500),
});

const backupWalletSchema = z
  .object({
    accountLabel: z.string().min(1).max(60),
    items: z.array(couponItemSchema.strict()).max(100),
  })
  .strict();

const backupSchema = z
  .object({
    version: z.literal(1),
    exportedAt: z.string().optional(),
    collection: z.array(collectionItemSchema.strict()).max(500).optional(),
    wishlist: z.array(wishlistItemSchema.strict()).max(200).optional(),
    wallet: backupWalletSchema.nullable().optional(),
  })
  .strict();

const alertConfigSchema = z.object({
  desktopNotifications: z.boolean().optional(),
  checkIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  webhookUrl: z
    .string()
    .max(500)
    .nullable()
    .optional()
    .refine((value) => value == null || value.trim() === '' || /^https?:\/\//i.test(value.trim()), {
      message: 'Webhook 地址必须以 http:// 或 https:// 开头',
    }),
  webhookFormat: z.enum(['generic', 'bark', 'feishu', 'dingtalk']).optional(),
  anonymousShareOptIn: z.boolean().optional(),
  anonymousShareCount: z.number().int().min(0).max(1_000_000).optional(),
});

const alertsCheckSchema = z.object({
  dispatchWebhook: z.boolean().optional(),
  force: z.boolean().optional(),
});

const alertsTestSchema = z.object({
  webhookUrl: z.string().max(500).nullable().optional(),
  webhookFormat: z.enum(['generic', 'bark', 'feishu', 'dingtalk']).optional(),
});

const updateCheckSchema = z.object({
  force: z.boolean().optional(),
});

const updateDismissSchema = z.object({
  version: z.string().max(40).nullable(),
});

const updateApplySchema = z.object({
  restart: z.boolean().optional(),
});

const PDD_CLAIM_ENTRIES = ['brand_subsidy_activity', 'coupon_center', 'checkin_page'] as const;

const claimRunSchema = z.object({
  entries: z.array(z.enum(PDD_CLAIM_ENTRIES)).max(3).optional(),
});

const DEFAULT_CLAIM_POLICY: ClaimQueuePolicy = {
  dailyLimit: 30,
  minIntervalMs: 8_000,
  maxIntervalMs: 20_000,
  backoffBaseMs: 30_000,
  circuitBreakerThreshold: 3,
  circuitBreakerCooldownMs: 1_800_000,
};

const CLAIM_HISTORY_LIMIT = 100;
const PDD_NEED_VERIFY_MESSAGE = '需要人工完成拼多多安全验证，已暂停自动操作';

const sessionActionSchema = z.object({
  action: z.enum(['start_qr', 'mark_scanned', 'mark_logged_in', 'mark_need_verify', 'resolve_verify', 'logout']),
  accountLabel: z.string().max(40).optional(),
  reason: z.enum(['slider', 'captcha', 'risk_control', 'unusual_traffic', 'unknown']).optional(),
});

function timingSafeMatch(supplied: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * 读取本机 JSON 文件。
 *
 * 文件损坏（半截写入、磁盘故障、被手工改坏）时**先备份**为 `*.corrupt-<ts>` 再回退
 * 空值：既不会把用户数据静默丢掉，也不会让坏文件每次读取都再复制一份。
 */
function readJsonFile<T>(filePath: string, fallback: T): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    // 文件不存在 / 无权读取：直接回退，不产生备份文件。
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(filePath, `${filePath}.corrupt-${stamp}`);
    } catch {
      // 备份失败也不能阻塞本地接口，最多下次读取再尝试一次。
    }
    return fallback;
  }
}

function writeJsonFileAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Windows 上 chmod 语义有限；在 POSIX 平台确保个人数据始终为 0600。
  }
  fs.renameSync(tmp, filePath);
}

/** 校验并归一化云端 API 基地址；非法协议或 URL 返回 null。 */
export function normalizeCloudApiBase(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** 私有 / 回环 / 链路本地（含云元数据）主机名判定。 */
function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;
  if (host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') return true;
  // IPv6 映射的 IPv4（::ffff:127.0.0.1）
  const mapped = host.startsWith('::ffff:') ? host.slice(7) : host;
  const octets = mapped.split('.');
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = octets.map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地 / 云元数据 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

/**
 * `/api/local/sync` 的目标地址白名单（防 SSRF）。
 *
 * 放行规则只有两条：
 * 1. 与本机配置的 `cloudApiBase` **同源**（用户显式配置过的地址，本地开发 http 也允许）；
 * 2. 公开 `https://` 地址，且主机不是回环 / 私有 / 链路本地 / 云元数据网段。
 *
 * 其余一律拒绝：`file:`、`http://127.0.0.1`、`http://169.254.169.254`、内网 IP 等。
 */
export function isSafeSyncTarget(candidate: string, configuredCloudApiBase: string): boolean {
  let target: URL;
  try {
    target = new URL(candidate.trim());
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  if (target.username || target.password) return false;

  const configured = normalizeCloudApiBase(configuredCloudApiBase);
  if (configured) {
    try {
      if (new URL(configured).origin === target.origin) return true;
    } catch {
      // 配置本身不可解析时继续走公开 https 规则。
    }
  }
  if (target.protocol !== 'https:') return false;
  return !isPrivateHostname(target.hostname);
}

/** 本地日期键（YYYY-MM-DD），与领券编排器的单日配额口径保持一致。 */
function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 写入同步元数据（sidecar 与 CLI 共用的唯一落盘入口）。 */
export function writeSyncMeta(
  filePath: string,
  input: { lastCloudUrl: string; snapshotExportedAt?: string; snapshotEtag?: string | null },
): DesktopSyncMeta {
  const meta: DesktopSyncMeta = {
    lastSyncedAt: new Date().toISOString(),
    lastCloudUrl: input.lastCloudUrl,
    ...(input.snapshotExportedAt ? { snapshotExportedAt: input.snapshotExportedAt } : {}),
    ...(typeof input.snapshotEtag === 'string' && input.snapshotEtag
      ? { snapshotEtag: input.snapshotEtag }
      : {}),
  };
  writeJsonFileAtomic(filePath, meta);
  return meta;
}

/** 读取同步元数据（CLI 启动同步据此决定是否发送 `If-None-Match`）。 */
export function readSyncMeta(filePath: string): DesktopSyncMeta {
  const raw = readJsonFile<unknown>(filePath, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { lastSyncedAt: null, lastCloudUrl: null };
  }
  const record = raw as { lastSyncedAt?: unknown; lastCloudUrl?: unknown; snapshotEtag?: unknown; snapshotExportedAt?: unknown };
  return {
    lastSyncedAt: typeof record.lastSyncedAt === 'string' ? record.lastSyncedAt : null,
    lastCloudUrl: typeof record.lastCloudUrl === 'string' ? record.lastCloudUrl : null,
    ...(typeof record.snapshotExportedAt === 'string' ? { snapshotExportedAt: record.snapshotExportedAt } : {}),
    ...(typeof record.snapshotEtag === 'string' ? { snapshotEtag: record.snapshotEtag } : {}),
  };
}

function readWishlistItems(filePath: string): WishlistItem[] {
  const raw = readJsonFile<unknown>(filePath, []);
  if (!Array.isArray(raw)) return [];
  const now = new Date().toISOString();
  const items: WishlistItem[] = [];
  for (const candidate of raw) {
    const parsed = wishlistItemSchema.safeParse(candidate);
    if (!parsed.success) continue;
    items.push({
      slug: parsed.data.slug,
      targetPrice: parsed.data.targetPrice,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      addedAt: parsed.data.addedAt ?? now,
    });
  }
  return items;
}

function readLastDelivery(filePath: string): AlertDeliveryRecord | null {
  const raw = readJsonFile<unknown>(filePath, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as { ok?: unknown; error?: unknown; at?: unknown };
  if (typeof record.ok !== 'boolean' || typeof record.at !== 'string') return null;
  if (record.error !== null && record.error !== undefined && typeof record.error !== 'string') return null;
  return {
    ok: record.ok,
    error: typeof record.error === 'string' ? record.error : null,
    at: record.at,
  };
}

type CollectionItemInput = z.infer<typeof collectionItemSchema>;

function normalizeCollectionEntry(item: CollectionItemInput, nowIso: string, stampUpdatedAt: boolean): CollectionEntry {
  const soldDate = item.soldDate?.trim() ? item.soldDate : null;
  const entry: CollectionEntry = {
    id: item.id?.trim() || `col_${crypto.randomUUID()}`,
    slug: item.slug,
    purchasePrice: item.purchasePrice,
    purchaseDate: item.purchaseDate?.trim() || nowIso.slice(0, 10),
    region: item.region?.trim() || '未知',
    edition: item.edition?.trim() || '标准版',
    cardType: item.cardType,
    channel: item.channel?.trim() || '未知',
    status: item.status,
    soldPrice: item.soldPrice ?? null,
    soldDate,
    updatedAt: stampUpdatedAt ? nowIso : item.updatedAt || nowIso,
  };
  if (item.note !== undefined) entry.note = item.note;
  return entry;
}

function readCollectionEntries(filePath: string): CollectionEntry[] {
  const raw = readJsonFile<unknown>(filePath, []);
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: unknown[] }).items)
      : [];
  const nowIso = new Date().toISOString();
  const entries: CollectionEntry[] = [];
  for (const candidate of list) {
    const parsed = collectionItemSchema.safeParse(candidate);
    if (parsed.success) entries.push(normalizeCollectionEntry(parsed.data, nowIso, false));
  }
  return entries;
}

function enrichCollectionEntries(
  db: DB,
  entries: CollectionEntry[],
): { items: EnrichedCollectionEntry[]; summary: CollectionPortfolioSummary } {
  const summaries = getPriceSummaries(db);
  const communitySummaries = getCommunitySummaries(db);
  // 同一个 gameId 可能对应多份收藏（不同版本 / 已售副本），单次调用内复用 eshop 汇总，
  // 避免 N 条收藏重复查 N 次数据库。
  const eshopCache = new Map<string, ReturnType<typeof getEshopSummary>>();
  const eshopSummaryFor = (gameId: string): ReturnType<typeof getEshopSummary> => {
    const cached = eshopCache.get(gameId);
    if (cached) return cached;
    const value = getEshopSummary(db, gameId);
    eshopCache.set(gameId, value);
    return value;
  };
  const items = entries.map((entry): EnrichedCollectionEntry => {
    const game = findGame(db, entry.slug);
    const summary = game ? summaries.get(game.id) ?? null : null;
    const communitySummary = game ? communitySummaries.get(game.id) ?? null : null;

    let currentMarketPrice: number | null = null;
    let marketSource: EnrichedCollectionEntry['marketSource'] = 'none';
    if (summary?.subsidyVerified && summary.finalPrice != null) {
      currentMarketPrice = summary.finalPrice;
      marketSource = 'subsidy';
    } else if (summary?.finalPrice != null) {
      currentMarketPrice = summary.finalPrice;
      marketSource = 'ordinary';
    } else if (communitySummary?.latest != null) {
      currentMarketPrice = communitySummary.latest;
      marketSource = 'community';
    }

    const estimatedResaleValue =
      entry.status === 'sold'
        ? (entry.soldPrice ?? 0)
        : currentMarketPrice != null
          ? round2(currentMarketPrice * (entry.cardType === 'key_card' ? 0.55 : 0.85))
          : null;
    const netPlayCost =
      entry.status === 'sold' && entry.soldPrice != null
        ? round2(entry.purchasePrice - entry.soldPrice)
        : estimatedResaleValue != null
          ? round2(entry.purchasePrice - estimatedResaleValue)
          : null;

    let ns2UpgradeHint: string | null = null;
    if (
      entry.cardType === 'ns1' &&
      game?.cardTypes &&
      (game.cardTypes.includes('ns2_full') || game.cardTypes.includes('ns2_hybrid'))
    ) {
      ns2UpgradeHint = '已有 Switch 2 实体版，可关注升级通行证或趁高价置换';
    } else if (entry.cardType === 'key_card') {
      ns2UpgradeHint = '钥匙卡首次需联网下载完整内容，二手残值低于完整实体卡';
    }

    const eshopSummary = game ? eshopSummaryFor(game.id) : null;
    const eshopLowestRaw = eshopSummary?.lowest?.cnyPrice ?? null;
    const eshopHkRaw = eshopSummary?.hongKong?.cnyPrice ?? null;

    return {
      ...entry,
      titleZh: game?.titleZh ?? entry.slug,
      platform: game?.platform ?? null,
      cover: game?.media.coverSmall ?? game?.media.cover ?? null,
      cardTypes: game?.cardTypes ?? [],
      currentMarketPrice,
      marketSource,
      estimatedResaleValue,
      netPlayCost,
      keyCardWarning: entry.cardType === 'key_card',
      ns2UpgradeHint,
      eshopLowestCny: eshopLowestRaw != null && Number.isFinite(eshopLowestRaw) ? eshopLowestRaw : null,
      eshopHkCny: eshopHkRaw != null && Number.isFinite(eshopHkRaw) ? eshopHkRaw : null,
    };
  });

  let totalInvested = 0;
  let totalResaleValue = 0;
  // 已售出卡带的实际回款（soldPrice 之和）。未售出的估价另由 estimatedNetPlayCost 反映。
  let totalRealizedReturn = 0;
  let netPlayCostSum = 0;
  let netPlayCostCount = 0;
  let keyCardCount = 0;
  let totalSold = 0;
  for (const item of items) {
    totalInvested += item.purchasePrice;
    if (item.estimatedResaleValue != null) totalResaleValue += item.estimatedResaleValue;
    if (item.status === 'sold') {
      totalSold += 1;
      totalRealizedReturn += item.soldPrice ?? 0;
    }
    if (item.netPlayCost != null) {
      netPlayCostSum += item.netPlayCost;
      netPlayCostCount += 1;
    }
    if (item.cardType === 'key_card') keyCardCount += 1;
  }

  return {
    items,
    summary: {
      totalEntries: items.length,
      totalOwned: items.length - totalSold,
      totalSold,
      totalInvested: round2(totalInvested),
      totalResaleValue: round2(totalResaleValue),
      totalRealizedReturn: round2(totalRealizedReturn),
      estimatedNetPlayCost: round2(netPlayCostSum),
      avgNetPlayCost: netPlayCostCount > 0 ? round2(netPlayCostSum / netPlayCostCount) : null,
      keyCardCount,
    },
  };
}

function mergeAlertConfig(partial: z.infer<typeof alertConfigSchema>, base: AlertConfig): AlertConfig {
  const webhookUrl =
    partial.webhookUrl === undefined
      ? base.webhookUrl
      : partial.webhookUrl != null && partial.webhookUrl.trim() !== ''
        ? partial.webhookUrl.trim()
        : null;
  return {
    desktopNotifications: partial.desktopNotifications ?? base.desktopNotifications,
    checkIntervalMinutes: partial.checkIntervalMinutes ?? base.checkIntervalMinutes,
    webhookUrl,
    webhookFormat: partial.webhookFormat ?? base.webhookFormat,
    anonymousShareOptIn: partial.anonymousShareOptIn ?? base.anonymousShareOptIn,
    anonymousShareCount: partial.anonymousShareCount ?? base.anonymousShareCount,
  };
}

function readAlertConfig(filePath: string): AlertConfig {
  const raw = readJsonFile<unknown>(filePath, {});
  const parsed = alertConfigSchema.safeParse(raw);
  return mergeAlertConfig(parsed.success ? parsed.data : {}, DEFAULT_ALERT_CONFIG);
}

function readAlertState(filePath: string): AlertNotificationState {
  const raw = readJsonFile<unknown>(filePath, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const state: AlertNotificationState = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const price = (value as { price?: unknown }).price;
    const notifiedAt = (value as { notifiedAt?: unknown }).notifiedAt;
    if (typeof price === 'number' && Number.isFinite(price) && typeof notifiedAt === 'string') {
      state[key] = { price, notifiedAt };
    }
  }
  return state;
}

const FORBIDDEN_WEBHOOK_KEYS = new Set([
  'authtoken',
  'authorization',
  'cookie',
  'cookies',
  'accountlabel',
  'token',
  'session',
  'password',
  'secret',
]);

function sanitizeWebhookData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeWebhookData(entry));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_WEBHOOK_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizeWebhookData(entry);
    }
    return out;
  }
  return value;
}

/**
 * 构造 Webhook 负载。任何鉴权 Token、Cookie 或账号标签都会被递归剥离，
 * 仅允许非敏感的价格提醒数据离开本机。
 */
export function formatWebhookPayload(
  format: AlertConfig['webhookFormat'],
  title: string,
  body: string,
  data: Record<string, unknown> = {},
): Record<string, unknown> {
  switch (format) {
    case 'bark':
      return { title, body, group: 'CardRadar' };
    case 'feishu':
      return { msg_type: 'text', content: { text: `${title}\n${body}` } };
    case 'dingtalk':
      return { msgtype: 'text', text: { content: `${title}\n${body}` } };
    case 'generic':
    default: {
      const safeData = sanitizeWebhookData(data) as Record<string, unknown>;
      return { event: 'cardradar_price_alert', title, body, ...safeData };
    }
  }
}

function buildWallet(accountLabel: string, items: CouponItem[]): UserCouponWallet {
  const countsByType: Record<CouponType, number> = {
    platform_subsidy: 0,
    promo_general: 0,
    regional: 0,
    checkin: 0,
    egg_smash: 0,
    shop: 0,
    payment_instant: 0,
  };
  const now = Date.now();
  const expiringSoonIds: string[] = [];
  for (const item of items) {
    countsByType[item.type] += 1;
    const end = Date.parse(item.validTo);
    if (item.status === 'available' && Number.isFinite(end) && end > now && end - now <= 24 * 60 * 60 * 1000) {
      expiringSoonIds.push(item.id);
    }
  }
  return {
    accountLabel,
    updatedAt: new Date().toISOString(),
    items,
    countsByType,
    expiringSoonIds,
  };
}

export function createDesktopRuntime(options: DesktopSidecarOptions = {}): DesktopSidecarRuntime {
  const dataDir = path.resolve(options.dataDir ?? DEFAULT_DESKTOP_DIR);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = path.resolve(options.dbPath ?? path.join(dataDir, 'cardradar.db'));
  const walletPath = path.join(dataDir, 'wallet.json');
  const wishlistPath = path.join(dataDir, 'wishlist.json');
  const collectionPath = path.join(dataDir, 'collection.json');
  const alertConfigPath = path.join(dataDir, 'alerts.json');
  const alertStatePath = path.join(dataDir, 'alert-state.json');
  const alertDeliveryPath = path.join(dataDir, 'alert-delivery.json');
  const syncMetaPath = path.join(dataDir, 'sync-meta.json');
  const lockPath = path.join(dataDir, 'profile.lock');
  const cloudApiBase = normalizeCloudApiBase(options.cloudApiBase ?? DEFAULT_CLOUD_API) ?? DEFAULT_CLOUD_API;
  const authToken = options.authToken ?? crypto.randomBytes(24).toString('hex');
  const fetchImpl = options.fetchImpl ?? fetch;
  // 客户端更新引擎：检查只读、可离线测试；只有用户点击后才会真正下载 / 替换。
  const updater =
    options.updater ??
    new ClientUpdater({
      appRoot: options.appRoot ?? process.cwd(),
      dataDir,
      ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
      cloudApiBase,
      ...(options.updateManifestUrl ? { updateManifestUrl: options.updateManifestUrl } : {}),
      autoCheckEnabled: options.autoCheckUpdates === true,
      fetchImpl,
    });
  const requestRestart = options.onRequestRestart;
  /** 响应发出后再异步触发重启：先让工作台拿到「更新已就绪」，再由 CLI 优雅重启。 */
  const scheduleRequestRestart = (): void => {
    if (!requestRestart) return;
    const timer = setTimeout(() => {
      try {
        void Promise.resolve(requestRestart()).catch(() => undefined);
      } catch {
        // 重启失败由 CLI 的关停兜底处理，绝不阻断本地接口。
      }
    }, 0);
    (timer as { unref?: () => void }).unref?.();
  };
  if (updater.autoCheckEnabled) updater.startBackgroundChecks();
  const schedulerIntervalMs =
    typeof options.alertIntervalMs === 'number' && options.alertIntervalMs > 0
      ? Math.floor(options.alertIntervalMs)
      : 0;
  let schedulerActive = schedulerIntervalMs > 0;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;
  let schedulerLastCheckedAt: string | null = null;
  let schedulerLastError: string | null = null;

  const db = openDb(dbPath);
  if (fs.existsSync(CATALOG_PATH)) {
    seedFromCatalog(db, CATALOG_PATH);
    seedCommunityPrices(db, path.join(DATA_DIR, 'community-price-history.json'));
  }

  const lock = new ProfileLock(lockPath, 'cardradar-desktop', { staleMs: 90_000 });
  const sessionMachine = new SessionMachine({ qrTtlMs: 120_000 });
  const claimHistoryPath = path.join(dataDir, 'claim-history.json');
  const pddProfileDir = path.join(dataDir, 'pdd-profile');
  const claimPolicy: ClaimQueuePolicy = { ...DEFAULT_CLAIM_POLICY, ...(options.claimPolicy ?? {}) };
  let pddAdapter: PddCoreAdapter | null = options.pddAdapter ?? null;
  let claimOrchestrator: ClaimOrchestrator | null = null;
  let claimRunning = false;
  let claimHalted = false;
  /** P0-1：/api/local/pdd/* 的浏览器操作互斥门（并发冲突直接 409）。 */
  let pddOperationBusy = false;
  /**
   * 今日已执行的领券次数缓存。
   *
   * `-1` 表示「尚未统计」，此时按 `claim-history.json` 里的本地日期聚合回填；
   * 登出 / 重建编排器都会沿用该值，绝不因为 logout 把当日配额清零。
   */
  let claimUsedToday = -1;
  /** 上面这份缓存的所属本地日期；跨天后自动失效，回到按 history 重新聚合。 */
  let claimUsedTodayDate = '';

  const ensurePddAdapter = (): PddCoreAdapter => {
    if (!pddAdapter) {
      pddAdapter = new DesktopChromiumAdapter({ profileDir: pddProfileDir });
    }
    return pddAdapter;
  };

  /** 从 `claim-history.json` 聚合今日（本地日期）已执行次数。 */
  const countHistoryToday = (): number => {
    const today = localDayKey(new Date());
    let count = 0;
    for (const entry of readClaimHistory()) {
      const at = Date.parse(entry.finishedAt);
      if (!Number.isFinite(at)) continue;
      if (localDayKey(new Date(at)) === today) count += 1;
    }
    return count;
  };

  const usedToday = (): number =>
    claimUsedToday >= 0 && claimUsedTodayDate === localDayKey(new Date())
      ? claimUsedToday
      : countHistoryToday();

  const remainingQuotaNow = (): number => {
    if (claimOrchestrator) return claimOrchestrator.remainingQuota;
    return Math.max(0, claimPolicy.dailyLimit - usedToday());
  };

  /** 记住编排器当前已用配额，供登出 / 重建后回填（单日配额是红线，不能清零）。 */
  const rememberDailyUsage = (): void => {
    if (!claimOrchestrator) return;
    claimUsedToday = Math.max(0, claimPolicy.dailyLimit - claimOrchestrator.remainingQuota);
    claimUsedTodayDate = localDayKey(new Date());
  };

  const ensureClaimOrchestrator = (adapter: PddCoreAdapter): ClaimOrchestrator => {
    if (!claimOrchestrator) {
      claimOrchestrator = new ClaimOrchestrator({
        adapter,
        policy: claimPolicy,
        initialTodayCount: usedToday(),
      });
    }
    return claimOrchestrator;
  };

  /** P0-1：获取 / 释放 PDD 浏览器操作互斥门。 */
  const beginPddOperation = (): boolean => {
    if (pddOperationBusy) return false;
    pddOperationBusy = true;
    return true;
  };

  const endPddOperation = (): void => {
    pddOperationBusy = false;
  };

  const pddBusyResponse = () => ({
    ok: false,
    error: { code: 'INTERNAL', message: '拼多多操作正在执行，请稍后再试' },
  });

  const isClaimHalted = (): boolean => claimHalted || sessionMachine.state === 'NEED_VERIFY';

  const readClaimHistory = (): CouponClaimResult[] => {
    const raw = readJsonFile<unknown>(claimHistoryPath, []);
    if (!Array.isArray(raw)) return [];
    const history: CouponClaimResult[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as Partial<CouponClaimResult>;
      if (
        typeof candidate.taskId !== 'string' ||
        typeof candidate.status !== 'string' ||
        typeof candidate.message !== 'string' ||
        typeof candidate.finishedAt !== 'string'
      ) {
        continue;
      }
      history.push({
        taskId: candidate.taskId,
        status: candidate.status as CouponClaimResult['status'],
        coupon: candidate.coupon ?? null,
        message: candidate.message,
        durationMs: typeof candidate.durationMs === 'number' ? candidate.durationMs : 0,
        finishedAt: candidate.finishedAt,
      });
    }
    return history.slice(-CLAIM_HISTORY_LIMIT);
  };

  /** 把适配器的会话快照同步到 sidecar 自己的状态机（仅做合法跃迁）。 */
  const applyAdapterSessionTransition = (target: QrLoginSession): void => {
    const machine = sessionMachine;
    if (machine.state === target.state) return;
    try {
      switch (target.state) {
        case 'IDLE':
          // P1：绝不拿适配器的 IDLE 静默覆盖 NEED_VERIFY——那会把「需要人工完成验证」
          // 的硬熔断清掉，让后续领券 / 提醒误以为会话健康。只有用户显式登出才重置。
          if (machine.state === 'NEED_VERIFY') return;
          machine.reset();
          return;
        case 'QR_READY':
          if (machine.state !== 'IDLE' && machine.state !== 'EXPIRED') machine.reset();
          machine.start(target.qrImage);
          return;
        case 'SCANNING':
          if (machine.state === 'QR_READY') {
            machine.markScanned();
            return;
          }
          if (machine.state === 'NEED_VERIFY') {
            machine.resolveVerify();
            return;
          }
          if (machine.state !== 'IDLE' && machine.state !== 'EXPIRED') machine.reset();
          machine.start(target.qrImage);
          machine.markScanned();
          return;
        case 'LOGGED_IN': {
          if (machine.state === 'IDLE' || machine.state === 'EXPIRED') machine.start(target.qrImage);
          if (machine.state === 'QR_READY') machine.markScanned();
          if (machine.state === 'NEED_VERIFY') machine.resolveVerify();
          if (machine.state === 'SCANNING') machine.markLoggedIn(target.accountLabel ?? 'pdd***xx');
          return;
        }
        case 'NEED_VERIFY': {
          if (machine.state === 'IDLE' || machine.state === 'EXPIRED') machine.start(target.qrImage);
          if (machine.state === 'QR_READY') machine.markScanned();
          if (machine.state === 'SCANNING' || machine.state === 'LOGGED_IN') {
            machine.markNeedVerify(target.verifyReason ?? 'unknown');
          }
          return;
        }
        case 'EXPIRED': {
          if (machine.state === 'QR_READY' || machine.state === 'SCANNING') {
            machine.markExpired();
            return;
          }
          machine.reset();
          machine.start(target.qrImage);
          machine.markExpired();
          return;
        }
      }
    } catch {
      // 状态机拒绝的跃迁不应影响适配器返回值；以适配器返回的快照为准。
    }
  };

  /**
   * 应用适配器快照，并在会话确实恢复到健康态后解除领券熔断。
   *
   * 人工在浏览器里完成验证后，适配器会先回到 SCANNING / LOGGED_IN；此时若仍保留
   * `claimHalted` 与编排器的旧 `stopped` 标记，下一次 `/api/local/pdd/claim/run`
   * 会立刻空转中止。这里统一复位。
   */
  const applyAdapterSession = (target: QrLoginSession): void => {
    applyAdapterSessionTransition(target);
    if (sessionMachine.state !== 'NEED_VERIFY' && claimHalted) {
      claimHalted = false;
      claimOrchestrator?.resume();
    }
  };

  const forceNeedVerify = (reason: VerifyReason = 'unknown'): void => {
    const machine = sessionMachine;
    if (machine.state === 'NEED_VERIFY') return;
    try {
      if (machine.state === 'IDLE' || machine.state === 'EXPIRED') machine.start('');
      if (machine.state === 'QR_READY') machine.markScanned();
      if (machine.state === 'SCANNING' || machine.state === 'LOGGED_IN') machine.markNeedVerify(reason);
    } catch {
      // 状态机已处于不可跃迁状态时保持原样，交由上层返回 halted。
    }
  };

  const syncSessionFromAdapter = async (adapter: PddCoreAdapter): Promise<void> => {
    const snapshot = await adapter.getSessionSnapshot();
    if (snapshot.ok) applyAdapterSession(snapshot.value);
  };

  const readWallet = (): UserCouponWallet | null => readJsonFile<UserCouponWallet | null>(walletPath, null);

  const mergeCouponsIntoWallet = (
    incoming: readonly CouponItem[],
    accountLabel?: string,
  ): UserCouponWallet => {
    const existing = readWallet();
    const byId = new Map<string, CouponItem>();
    for (const item of existing?.items ?? []) byId.set(item.id, item);
    for (const item of incoming) byId.set(item.id, item);
    const label =
      accountLabel?.trim() || existing?.accountLabel || sessionMachine.snapshot.accountLabel || '本机券包';
    return buildWallet(label, Array.from(byId.values()));
  };

  const app = new Hono();

  // P1 安全加固：本机服务绝不允许被任何页面 iframe 嵌入（防点击劫持）。
  // 中间件必须最先注册，这样静态资源、公开只读 API 与 /api/local/* 都会带上这两个头。
  app.use('*', async (c, next) => {
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    await next();
  });

  // ADR-1：强制校验 Host / Origin / 一次性 Bearer Token 保护所有本地敏感 API
  app.use('/api/local/*', async (c, next) => {
    const host = c.req.header('host') ?? '';
    if (host && !ALLOWED_HOST_RE.test(host)) {
      return c.json({ error: 'FORBIDDEN_HOST', message: '仅允许本机回环 Host 访问' }, 403);
    }
    const origin = c.req.header('origin');
    if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
      return c.json({ error: 'FORBIDDEN_ORIGIN', message: '跨站 Origin 已拒绝' }, 403);
    }
    const auth = c.req.header('authorization') ?? '';
    const supplied = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!supplied || !timingSafeMatch(supplied, authToken)) {
      return c.json({ error: 'UNAUTHORIZED', message: '缺少或无效的本机一次性 Token' }, 401);
    }
    c.header('Cache-Control', 'no-store');
    await next();
  });

  // P1-1：桌面端挂载的公开服务只允许只读访问。任何跨站请求都无法通过回环地址
  // 向 /api/ingest/*、/api/tips 等写接口提交数据；本地 /api/local/* 已由上面的
  // Token/Origin/Host 中间件单独保护。
  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/local/')) return next();
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return c.json({ error: 'DESKTOP_READ_ONLY_PUBLIC_API' }, 403);
    }
    await next();
  });

  const enrichWishlist = () => {
    sessionMachine.checkExpiry();
    const items = readWishlistItems(wishlistPath);
    const wallet = readJsonFile<UserCouponWallet | null>(walletPath, null);
    const summaries = getPriceSummaries(db);
    const halted = sessionMachine.state === 'NEED_VERIFY';
    const sessionState = halted ? 'NEED_VERIFY' : 'LOGGED_IN';
    return items.map((entry) => {
      const game = findGame(db, entry.slug);
      const summary = game ? summaries.get(game.id) ?? null : null;
      const baseline: PriceBaseline = {
        listPrice: summary?.listPrice ?? null,
        subsidyPrice: summary?.subsidyVerified ? summary.finalPrice : null,
        observedAt: summary?.observedAt ?? new Date().toISOString(),
        source: summary?.subsidyVerified ? 'brand_subsidy_activity' : 'ordinary_shop',
        variantKey: null,
      };
      const estimate = game
        ? estimatePersonalizedPrice({
            gameId: game.id,
            slug: game.slug,
            title: game.titleZh,
            baseline,
            wallet,
            sessionState,
          })
        : null;
      // P0-1：NEED_VERIFY 时必须熔断，绝不回退到公开价并把它当作命中。
      const currentBest: number | null = halted
        ? null
        : estimate?.estimatedFinalPrice ?? summary?.finalPrice ?? null;
      const hitTarget = !halted && currentBest != null && currentBest <= entry.targetPrice;
      return {
        ...entry,
        titleZh: game?.titleZh ?? entry.slug,
        publicFinalPrice: summary?.finalPrice ?? null,
        subsidyVerified: summary?.subsidyVerified ?? false,
        personalizedPrice: estimate?.estimatedFinalPrice ?? null,
        currentBest,
        hitTarget,
        hit: hitTarget,
        ...(halted ? { haltedReason: 'session_need_verify' as const } : {}),
      };
    });
  };

  app.get('/api/local/status', async (c) => {
    sessionMachine.checkExpiry();
    const syncMeta = readJsonFile<DesktopSyncMeta>(syncMetaPath, {
      lastSyncedAt: null,
      lastCloudUrl: null,
    });
    const wallet = readJsonFile<UserCouponWallet | null>(walletPath, null);
    const wishlist = readWishlistItems(wishlistPath);
    const alertsConfig = readAlertConfig(alertConfigPath);
    const collectionCount = readCollectionEntries(collectionPath).length;
    const alertHitsCount = enrichWishlist().filter((item) => item.hitTarget).length;
    const lockInfo = await lock.read();
    const sessionState = sessionMachine.state;
    return c.json({
      mode: 'desktop',
      dataDir,
      dbPath,
      cloudApiBase,
      stats: getStats(db),
      syncMeta,
      walletCount: wallet?.items.filter((item) => item.status === 'available').length ?? 0,
      wishlistCount: wishlist.length,
      collectionCount,
      alertHitsCount,
      alertsConfig: {
        desktopNotifications: alertsConfig.desktopNotifications,
        checkIntervalMinutes: alertsConfig.checkIntervalMinutes,
        webhookFormat: alertsConfig.webhookFormat,
        hasWebhook: Boolean(alertsConfig.webhookUrl),
        anonymousShareOptIn: alertsConfig.anonymousShareOptIn,
        anonymousShareCount: alertsConfig.anonymousShareCount,
      },
      sessionState,
      // 与 /api/local/pdd/claim/history 使用同一判据，避免两个接口对「是否熔断」给出不同答案。
      halted: isClaimHalted(),
      session: sessionMachine.snapshot,
      lastDelivery: readLastDelivery(alertDeliveryPath),
      scheduler: {
        enabled: schedulerActive,
        intervalMs: schedulerIntervalMs,
        lastCheckedAt: schedulerLastCheckedAt,
        lastError: schedulerLastError,
      },
      profileLock: lockInfo ? { owner: lockInfo.owner, pid: lockInfo.pid, heartbeatAt: lockInfo.heartbeatAt } : null,
      guardrails: {
        paymentFree: true,
        localCredentialsOnly: true,
        haltOnVerify: true,
      },
    });
  });

  app.post('/api/local/sync', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { cloudApiBase?: unknown };
    const candidate =
      typeof body.cloudApiBase === 'string' && body.cloudApiBase.trim()
        ? body.cloudApiBase
        : cloudApiBase;
    const sourceBase = normalizeCloudApiBase(candidate);
    if (!sourceBase) {
      return c.json({ error: 'INVALID_CLOUD_URL', message: '云端地址必须以 http:// 或 https:// 开头' }, 400);
    }
    // P1 SSRF 防护：只允许与配置同源，或公开 https 地址（拒绝回环 / 内网 / 云元数据）。
    if (!isSafeSyncTarget(sourceBase, cloudApiBase)) {
      return c.json(
        {
          error: 'UNSAFE_SYNC_TARGET',
          message: '同步目标不在允许范围内：仅支持与已配置云端同源，或公开 https 地址',
        },
        400,
      );
    }
    // P1 ETag 优化：同一云端地址的历史快照若带 ETag，下次带上 If-None-Match 走 304 短路。
    const existingMeta = readSyncMeta(syncMetaPath);
    const ifNoneMatch =
      existingMeta.lastCloudUrl === sourceBase && existingMeta.snapshotEtag
        ? existingMeta.snapshotEtag
        : null;
    let response: Response;
    try {
      response = await fetchImpl(`${sourceBase}/api/snapshot`, {
        headers: {
          accept: 'application/json',
          ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
      const detail = error instanceof Error ? `${error.message}${cause ? ` (${cause})` : ''}` : '网络请求失败';
      return c.json({ error: 'SYNC_NETWORK_ERROR', message: `无法连接云端快照：${detail}` }, 502);
    }
    if (response.status === 304 && ifNoneMatch) {
      // 云端快照未变化：直接跳过本地 SQLite 重导，只刷新同步时间。
      const meta = writeSyncMeta(syncMetaPath, {
        lastCloudUrl: sourceBase,
        snapshotExportedAt: existingMeta.snapshotExportedAt,
        snapshotEtag: ifNoneMatch,
      });
      return c.json({ ok: true, notModified: true, imported: null, meta, stats: getStats(db) });
    }
    if (!response.ok) {
      return c.json(
        { error: 'SYNC_FAILED', message: `云端快照请求失败（HTTP ${response.status}）` },
        502,
      );
    }
    let snapshot: PublicSnapshot;
    try {
      snapshot = (await response.json()) as PublicSnapshot;
    } catch {
      return c.json({ error: 'INVALID_SNAPSHOT', message: '云端快照不是合法的 JSON' }, 502);
    }
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.games)) {
      return c.json({ error: 'INVALID_SNAPSHOT', message: '云端快照格式不兼容' }, 502);
    }
    let imported: ReturnType<typeof importPublicSnapshot>;
    try {
      imported = importPublicSnapshot(db, snapshot);
    } catch (error) {
      return c.json(
        {
          error: 'SNAPSHOT_IMPORT_FAILED',
          message: `云端快照导入失败：${error instanceof Error ? error.message : '未知错误'}`,
        },
        502,
      );
    }
    const meta = writeSyncMeta(syncMetaPath, {
      lastCloudUrl: sourceBase,
      snapshotExportedAt: snapshot.exportedAt,
      snapshotEtag: response.headers.get('etag'),
    });
    return c.json({ ok: true, notModified: false, imported, meta, stats: getStats(db) });
  });

  app.get('/api/local/wallet', (c) => {
    const wallet = readJsonFile<UserCouponWallet>(walletPath, buildWallet('本机券包', []));
    return c.json(wallet);
  });

  app.put('/api/local/wallet', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = walletPutSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_WALLET', message: '券包格式不正确', issues: parsed.error.issues }, 400);
    }
    // 同一张券重复提交时按 id 去重（后出现的覆盖先出现的），避免重复计入优惠。
    const deduped = new Map<string, CouponItem>();
    for (const item of parsed.data.items) deduped.set(item.id, item);
    const next = buildWallet(parsed.data.accountLabel, Array.from(deduped.values()));
    writeJsonFileAtomic(walletPath, next);
    return c.json(next);
  });

  app.get('/api/local/estimate/:slug', (c) => {
    const game = findGame(db, c.req.param('slug'));
    if (!game) return c.json({ error: 'NOT_FOUND', message: '本地库中未找到该游戏' }, 404);
    const variants = getVariants(db, game.id);
    const preferred = pickDefaultVariant(variants);
    const summary = getPriceSummaries(db, undefined, game.id).get(game.id) ?? null;
    const baseline: PriceBaseline = {
      listPrice: summary?.listPrice ?? null,
      subsidyPrice: summary?.subsidyVerified ? summary.finalPrice : null,
      observedAt: summary?.observedAt ?? new Date().toISOString(),
      source: summary?.subsidyVerified ? 'brand_subsidy_activity' : 'ordinary_shop',
      variantKey: preferred?.key ?? null,
    };
    const wallet = readJsonFile<UserCouponWallet | null>(walletPath, null);
    // 手动本地券包即使尚未扫码登录（session=IDLE）也允许按本机券包试算；仅 NEED_VERIFY 时阻断。
    const sessionState = sessionMachine.state === 'NEED_VERIFY' ? 'NEED_VERIFY' : 'LOGGED_IN';
    const estimate = estimatePersonalizedPrice({
      gameId: game.id,
      slug: game.slug,
      title: game.titleZh,
      baseline,
      wallet,
      sessionState,
    });
    return c.json({
      game: { id: game.id, slug: game.slug, titleZh: game.titleZh, cardType: game.cardType },
      publicSummary: summary,
      estimate,
    });
  });

  app.get('/api/local/wishlist', (c) => {
    return c.json({ items: enrichWishlist() });
  });

  app.put('/api/local/wishlist', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = wishlistPutSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_WISHLIST', message: '心愿单格式不正确', issues: parsed.error.issues }, 400);
    }
    const now = new Date().toISOString();
    const existing = new Map(readWishlistItems(wishlistPath).map((item) => [item.slug, item]));
    const deduped = new Map<string, WishlistItem>();
    for (const item of parsed.data.items) {
      deduped.set(item.slug, {
        slug: item.slug,
        targetPrice: item.targetPrice,
        note: item.note,
        // 已存在的心愿保留最初的加入时间，避免每次保存都被刷新。
        addedAt: existing.get(item.slug)?.addedAt ?? item.addedAt ?? now,
      });
    }
    const next = Array.from(deduped.values());
    writeJsonFileAtomic(wishlistPath, next);
    return c.json({ items: next });
  });

  app.get('/api/local/collection', (c) => {
    const entries = readCollectionEntries(collectionPath);
    return c.json(enrichCollectionEntries(db, entries));
  });

  app.put('/api/local/collection', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = collectionPutSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_COLLECTION', message: '卡带收藏格式不正确', issues: parsed.error.issues },
        400,
      );
    }
    const now = new Date().toISOString();
    const items: CollectionEntry[] = [];
    const seenIds = new Set<string>();
    for (const rawItem of parsed.data.items) {
      const entry = normalizeCollectionEntry(rawItem, now, true);
      if (seenIds.has(entry.id)) entry.id = `col_${crypto.randomUUID()}`;
      seenIds.add(entry.id);
      items.push(entry);
    }
    writeJsonFileAtomic(collectionPath, items);
    return c.json(enrichCollectionEntries(db, items));
  });

  app.get('/api/local/collection/export', (c) => {
    const entries = readCollectionEntries(collectionPath);
    const payload = enrichCollectionEntries(db, entries);
    c.header('Content-Disposition', 'attachment; filename="cardradar-collection.json"');
    c.header('Content-Type', 'application/json; charset=utf-8');
    return c.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      items: payload.items,
      summary: payload.summary,
    });
  });

  // 本地 JSON 备份：仅包含收藏、心愿单与券包，绝不导出 Token / Cookie /
  // Webhook 地址等凭据；导入时严格校验并以合并方式写回，避免覆盖误删本机数据。
  app.get('/api/local/backup', (c) => {
    const collection = readCollectionEntries(collectionPath);
    const wishlist = readWishlistItems(wishlistPath);
    const wallet = readJsonFile<UserCouponWallet | null>(walletPath, null);
    c.header('Content-Disposition', 'attachment; filename="cardradar-backup.json"');
    return c.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      collection,
      wishlist,
      wallet: wallet ? { accountLabel: wallet.accountLabel, items: wallet.items } : null,
    });
  });

  app.post('/api/local/backup', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = backupSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_BACKUP', message: '备份文件格式不正确', issues: parsed.error.issues },
        400,
      );
    }
    const data = parsed.data;
    const now = new Date().toISOString();

    const existingCollection = readCollectionEntries(collectionPath);
    const collectionById = new Map(existingCollection.map((entry) => [entry.id, entry]));
    if (data.collection) {
      for (const rawItem of data.collection) {
        const entry = normalizeCollectionEntry(rawItem, now, false);
        collectionById.set(entry.id, entry);
      }
      writeJsonFileAtomic(collectionPath, Array.from(collectionById.values()));
    }

    const existingWishlist = readWishlistItems(wishlistPath);
    const wishlistBySlug = new Map(existingWishlist.map((item) => [item.slug, item]));
    if (data.wishlist) {
      for (const item of data.wishlist) {
        wishlistBySlug.set(item.slug, {
          slug: item.slug,
          targetPrice: item.targetPrice,
          ...(item.note !== undefined ? { note: item.note } : {}),
          addedAt: item.addedAt ?? wishlistBySlug.get(item.slug)?.addedAt ?? now,
        });
      }
      writeJsonFileAtomic(wishlistPath, Array.from(wishlistBySlug.values()));
    }

    const existingWallet = readJsonFile<UserCouponWallet | null>(walletPath, null);
    let walletCount = existingWallet?.items.length ?? 0;
    if (data.wallet) {
      const couponsById = new Map<string, CouponItem>();
      for (const item of existingWallet?.items ?? []) couponsById.set(item.id, item);
      for (const item of data.wallet.items) couponsById.set(item.id, item);
      const nextWallet = buildWallet(data.wallet.accountLabel, Array.from(couponsById.values()));
      writeJsonFileAtomic(walletPath, nextWallet);
      walletCount = nextWallet.items.length;
    }

    return c.json({
      ok: true,
      importedAt: now,
      counts: {
        collection: collectionById.size,
        wishlist: wishlistBySlug.size,
        wallet: walletCount,
      },
    });
  });

  app.get('/api/local/alerts/config', (c) => c.json(readAlertConfig(alertConfigPath)));

  app.put('/api/local/alerts/config', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = alertConfigSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_ALERT_CONFIG', message: '价格提醒配置格式不正确', issues: parsed.error.issues },
        400,
      );
    }
    const current = readAlertConfig(alertConfigPath);
    const next = mergeAlertConfig(parsed.data, current);
    writeJsonFileAtomic(alertConfigPath, next);
    return c.json(next);
  });

  const runAlertCheck = async (options: { force?: boolean; dispatchWebhook?: boolean } = {}) => {
    sessionMachine.checkExpiry();
    // P0-1：NEED_VERIFY 是硬红线，必须在评估命中、调用任何 Webhook 之前熔断。
    if (sessionMachine.state === 'NEED_VERIFY') {
      return {
        ok: true as const,
        halted: true as const,
        reason: 'session_need_verify' as const,
        hits: [] as Array<ReturnType<typeof enrichWishlist>[number]>,
        newlyTriggered: 0 as const,
        webhooksSent: 0 as const,
      };
    }

    const force = options.force === true;
    const dispatchWebhook = options.dispatchWebhook !== false;
    const checkedAt = new Date().toISOString();
    const hits = enrichWishlist().filter((item) => item.hitTarget === true);
    const state = readAlertState(alertStatePath);
    const nowMs = Date.now();
    const newlyTriggered = hits.filter((hit) => {
      if (force) return true;
      const previous = state[hit.slug];
      if (!previous) return true;
      const notifiedMs = Date.parse(previous.notifiedAt);
      if (!Number.isFinite(notifiedMs) || nowMs - notifiedMs >= 24 * 60 * 60 * 1000) return true;
      return hit.currentBest != null && hit.currentBest <= previous.price - 1;
    });

    const config = readAlertConfig(alertConfigPath);
    let webhookSent = false;
    let webhookError: string | null = null;
    if (newlyTriggered.length > 0 && config.webhookUrl && dispatchWebhook) {
      const title = 'CardRadar 心愿单价格提醒';
      const body = newlyTriggered
        .map(
          (hit) =>
            `${hit.titleZh}：当前 ¥${hit.currentBest ?? '-'}（目标价 ¥${hit.targetPrice}）`,
        )
        .join('\n');
      const data = {
        hits: newlyTriggered.map((hit) => ({
          slug: hit.slug,
          titleZh: hit.titleZh,
          currentBest: hit.currentBest,
          targetPrice: hit.targetPrice,
          hitTarget: true,
        })),
      };
      try {
        const response = await fetchImpl(config.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(formatWebhookPayload(config.webhookFormat, title, body, data)),
          signal: AbortSignal.timeout(8_000),
        });
        webhookSent = response.ok;
        if (!response.ok) webhookError = `Webhook 请求失败（HTTP ${response.status}）`;
      } catch (error) {
        webhookError = error instanceof Error ? error.message : 'Webhook 请求失败';
      }
      // P1-2：投递结果必须落盘，失败时保留可重试状态。
      writeJsonFileAtomic(alertDeliveryPath, {
        ok: webhookSent,
        error: webhookError,
        at: new Date().toISOString(),
      } satisfies AlertDeliveryRecord);
    }

    // 只有成功投递（或未配置 Webhook）时才推进已通知状态；失败/主动跳过投递则保持可重试。
    const shouldMarkNotified = newlyTriggered.length > 0 && (!config.webhookUrl || webhookSent);
    if (shouldMarkNotified) {
      for (const hit of newlyTriggered) {
        if (hit.currentBest != null) {
          state[hit.slug] = { price: hit.currentBest, notifiedAt: checkedAt };
        }
      }
      writeJsonFileAtomic(alertStatePath, state);
    }

    return {
      ok: true as const,
      halted: false as const,
      checkedAt,
      hits,
      newlyTriggered,
      webhookSent,
      webhookError,
      webhooksSent: webhookSent ? 1 : 0,
      lastDelivery: readLastDelivery(alertDeliveryPath),
    };
  };

  app.post('/api/local/alerts/check', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = alertsCheckSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_ALERT_CHECK', message: '价格检查参数格式不正确', issues: parsed.error.issues },
        400,
      );
    }
    return c.json(await runAlertCheck(parsed.data));
  });

  // P1-3：后台轮询调度器（默认关闭；CLI 传入正数间隔时启用）。
  const runScheduledAlertCheck = async () => {
    schedulerLastCheckedAt = new Date().toISOString();
    try {
      const result = await runAlertCheck({});
      schedulerLastError = result.halted ? null : result.webhookError;
    } catch (error) {
      schedulerLastError = error instanceof Error ? error.message : '价格提醒检查失败';
    }
  };

  if (schedulerIntervalMs > 0) {
    schedulerTimer = setInterval(() => {
      void runScheduledAlertCheck();
    }, schedulerIntervalMs);
    (schedulerTimer as { unref?: () => void }).unref?.();
  }

  app.post('/api/local/alerts/test', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = alertsTestSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_ALERT_TEST', message: 'Webhook 测试参数格式不正确', issues: parsed.error.issues },
        400,
      );
    }
    const config = readAlertConfig(alertConfigPath);
    const overrideUrl = parsed.data.webhookUrl;
    const targetUrl =
      overrideUrl !== undefined ? (typeof overrideUrl === 'string' ? overrideUrl.trim() : '') : (config.webhookUrl ?? '');
    if (!/^https?:\/\//i.test(targetUrl)) {
      return c.json(
        { error: 'INVALID_WEBHOOK_URL', message: 'Webhook 地址必须以 http:// 或 https:// 开头' },
        400,
      );
    }
    const format = parsed.data.webhookFormat ?? config.webhookFormat;
    const payload = formatWebhookPayload(
      format,
      'CardRadar 测试通知',
      '这是一条来自 CardRadar 本地桌面端的测试消息，收到说明 Webhook 配置可用。',
      { test: true },
    );
    try {
      const response = await fetchImpl(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      return c.json({ ok: response.ok, status: response.status });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : 'Webhook 请求失败' });
    }
  });

  // ---------------------------------------------------------------------------
  // 客户端更新（Wave 10）：全部路由受 ADR-1 Host/Origin/Bearer Token 保护。
  // 检查接口只读；apply / rollback 必须由用户在点击后调用，且拼多多操作进行中一律 409。
  // ---------------------------------------------------------------------------

  /** 更新相关接口在拼多多扫码 / 领券进行中必须让路：返回 409 并给出清晰中文提示。 */
  const updateBusyPayload = () => ({
    ok: false as const,
    code: 'PDD_OPERATION_BUSY',
    message: '拼多多扫码 / 领券操作正在进行，请等扫码或领券结束后再更新，避免中断浏览器会话',
    error: {
      code: 'PDD_OPERATION_BUSY',
      message: '拼多多扫码 / 领券操作正在进行，请等扫码或领券结束后再更新，避免中断浏览器会话',
    },
  });

  /** 统一错误响应：同时给出顶层 message（工作台直接展示）与结构化 error。 */
  const updateErrorPayload = (error: { code: string; message: string }, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    code: error.code,
    message: error.message,
    error,
    ...extra,
  });

  app.get('/api/local/update/status', (c) => {
    return c.json({ ok: true, state: updater.getState() });
  });

  app.post('/api/local/update/check', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = updateCheckSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'INVALID_REQUEST', message: '检查更新参数格式不正确' }, issues: parsed.error.issues },
        400,
      );
    }
    const result = await updater.checkForUpdate({ force: parsed.data.force === true });
    if (!result.ok) {
      return c.json(
        updateErrorPayload(result.error ?? { code: 'CHECK_FAILED', message: '检查更新失败，请稍后重试' }, {
          state: result.state,
        }),
        502,
      );
    }
    return c.json({ ok: true, notModified: result.notModified === true, skipped: result.skipped, state: result.state });
  });

  app.post('/api/local/update/dismiss', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = updateDismissSchema.safeParse(raw ?? { version: null });
    if (!parsed.success) {
      return c.json(
        updateErrorPayload(
          { code: 'INVALID_REQUEST', message: '忽略版本参数格式不正确' },
          { issues: parsed.error.issues },
        ),
        400,
      );
    }
    return c.json({ ok: true, state: updater.dismissVersion(parsed.data.version) });
  });

  app.post('/api/local/update/apply', async (c) => {
    // P0 红线：拼多多扫码 / 领券进行中绝不允许替换客户端文件（会中断浏览器会话）。
    if (pddOperationBusy) return c.json(updateBusyPayload(), 409);
    const raw = await c.req.json().catch(() => ({}));
    const parsed = updateApplySchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(
        updateErrorPayload(
          { code: 'INVALID_REQUEST', message: '更新参数格式不正确' },
          { issues: parsed.error.issues },
        ),
        400,
      );
    }
    const result = await updater.applyUpdate({ confirmedByUser: true, restart: false });
    if (!result.ok) {
      const status = result.error?.code === 'UPDATE_NOT_AVAILABLE' ? 409 : 502;
      return c.json(
        updateErrorPayload(result.error ?? { code: 'UPDATE_FAILED', message: result.message }, {
          result,
          state: updater.getState(),
        }),
        status,
      );
    }
    const restartRequested = parsed.data.restart === true;
    if (restartRequested) scheduleRequestRestart();
    return c.json({ ok: true, result, restartRequested, state: updater.getState() });
  });

  app.post('/api/local/update/rollback', async (c) => {
    if (pddOperationBusy) return c.json(updateBusyPayload(), 409);
    const raw = await c.req.json().catch(() => ({}));
    const parsed = updateApplySchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(updateErrorPayload({ code: 'INVALID_REQUEST', message: '回滚参数格式不正确' }), 400);
    }
    const result = await updater.rollback();
    if (!result.ok) {
      const status = result.error?.code === 'ROLLBACK_UNAVAILABLE' ? 409 : 502;
      return c.json(
        updateErrorPayload(result.error ?? { code: 'ROLLBACK_FAILED', message: result.message }, {
          result,
          state: updater.getState(),
        }),
        status,
      );
    }
    const restartRequested = parsed.data.restart === true;
    if (restartRequested) scheduleRequestRestart();
    return c.json({ ok: true, result, restartRequested, state: updater.getState() });
  });

  app.post('/api/local/pdd/qr/start', async (c) => {
    if (!beginPddOperation()) return c.json({ ...pddBusyResponse(), session: sessionMachine.snapshot }, 409);
    try {
      const adapter = ensurePddAdapter();
      const result = await adapter.startQrLogin();
      if (!result.ok) {
        await syncSessionFromAdapter(adapter).catch(() => undefined);
        if (result.error.code === 'NEED_VERIFY') claimHalted = true;
        return c.json({ ok: false, session: sessionMachine.snapshot, error: result.error });
      }
      applyAdapterSession(result.value);
      return c.json({ ok: true, session: sessionMachine.snapshot });
    } finally {
      endPddOperation();
    }
  });

  app.get('/api/local/pdd/qr/poll', async (c) => {
    if (!beginPddOperation()) return c.json({ ...pddBusyResponse(), session: sessionMachine.snapshot }, 409);
    try {
      const adapter = ensurePddAdapter();
      const requested = c.req.query('sessionId')?.trim() ?? '';
      let sessionId = requested;
      if (!sessionId) {
        const snapshot = await adapter.getSessionSnapshot();
        sessionId = snapshot.ok ? snapshot.value.sessionId : sessionMachine.snapshot.sessionId;
      } else if (sessionId === sessionMachine.snapshot.sessionId) {
        // sidecar 与适配器各自维护状态机；对外返回的是 sidecar 快照，
        // 轮询时把 sidecar 的 sessionId 映射到适配器当前会话，避免双状态机 id 不一致。
        const snapshot = await adapter.getSessionSnapshot();
        if (snapshot.ok && snapshot.value.sessionId !== sessionId) sessionId = snapshot.value.sessionId;
      }
      const result = await adapter.pollQrLogin(sessionId);
      if (!result.ok) {
        await syncSessionFromAdapter(adapter).catch(() => undefined);
        if (result.error.code === 'NEED_VERIFY') claimHalted = true;
        return c.json({ ok: false, session: sessionMachine.snapshot, error: result.error });
      }
      applyAdapterSession(result.value);
      return c.json({ ok: true, session: sessionMachine.snapshot });
    } finally {
      endPddOperation();
    }
  });

  app.post('/api/local/pdd/logout', async (c) => {
    if (!beginPddOperation()) return c.json({ ...pddBusyResponse(), session: sessionMachine.snapshot }, 409);
    try {
      const adapter = ensurePddAdapter();
      const result = await adapter.logout();
      sessionMachine.reset();
      claimHalted = false;
      // P0-5 红线：登出只清会话，绝不清当日已用配额。先把已用次数记下来再重建编排器。
      rememberDailyUsage();
      claimOrchestrator = null;
      return c.json({
        ok: result.ok,
        session: sessionMachine.snapshot,
        ...(result.ok ? {} : { error: result.error }),
      });
    } finally {
      endPddOperation();
    }
  });

  app.post('/api/local/pdd/wallet/sync', async (c) => {
    if (isClaimHalted()) {
      return c.json({
        ok: false,
        halted: true,
        error: { code: 'NEED_VERIFY', message: PDD_NEED_VERIFY_MESSAGE },
      });
    }
    if (!beginPddOperation()) return c.json({ ...pddBusyResponse(), session: sessionMachine.snapshot }, 409);
    try {
      const adapter = ensurePddAdapter();
      const result = await adapter.readCouponWallet();
      if (!result.ok) {
        if (result.error.code === 'NEED_VERIFY') {
          claimHalted = true;
          await syncSessionFromAdapter(adapter).catch(() => undefined);
          if (sessionMachine.state !== 'NEED_VERIFY') forceNeedVerify('unknown');
        }
        return c.json({
          ok: false,
          halted: result.error.code === 'NEED_VERIFY',
          error: result.error,
        });
      }
      const existing = readWallet();
      const byId = new Map<string, CouponItem>();
      for (const item of existing?.items ?? []) byId.set(item.id, item);
      for (const item of result.value.items) byId.set(item.id, item);
      const label = result.value.accountLabel?.trim() || existing?.accountLabel || '本机券包';
      const wallet = buildWallet(label, Array.from(byId.values()));
      writeJsonFileAtomic(walletPath, wallet);
      return c.json({ ok: true, wallet, syncedCount: result.value.items.length });
    } finally {
      endPddOperation();
    }
  });

  app.post('/api/local/pdd/claim/run', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = claimRunSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json(
        { error: 'INVALID_CLAIM_ENTRIES', message: '领券入口参数不正确', issues: parsed.error.issues },
        400,
      );
    }
    if (claimRunning) {
      return c.json(
        {
          ok: false,
          halted: isClaimHalted(),
          error: { code: 'INTERNAL', message: '领券任务正在执行，请稍后再试' },
        },
        409,
      );
    }
    if (isClaimHalted()) {
      return c.json({
        ok: false,
        halted: true,
        error: { code: 'NEED_VERIFY', message: PDD_NEED_VERIFY_MESSAGE },
      });
    }
    const entries = Array.from(new Set(parsed.data.entries ?? [...PDD_CLAIM_ENTRIES]));
    // P0-1：与 qr / wallet 操作共用同一道互斥门，浏览器操作绝不并发。
    if (!beginPddOperation()) {
      return c.json(
        {
          ok: false,
          halted: isClaimHalted(),
          error: { code: 'INTERNAL', message: '拼多多操作正在执行，请稍后再试' },
        },
        409,
      );
    }
    claimRunning = true;
    try {
      const adapter = ensurePddAdapter();
      const orchestrator = ensureClaimOrchestrator(adapter);
      // 会话已经人工恢复、但编排器仍停留在旧的熔断态时，先复位，避免本轮直接空转。
      if (orchestrator.halted && !isClaimHalted()) orchestrator.resume();
      const queuedKeys = new Set(
        orchestrator.queue.map((task) => `${task.entry}:${task.couponId ?? ''}`),
      );
      for (const entry of entries) {
        const discovered = await adapter.readCouponEntry(entry);
        if (!discovered.ok) {
          if (discovered.error.code === 'NEED_VERIFY') {
            claimHalted = true;
            await syncSessionFromAdapter(adapter).catch(() => undefined);
            if (sessionMachine.state !== 'NEED_VERIFY') forceNeedVerify('unknown');
            return c.json({ ok: false, halted: true, error: discovered.error });
          }
          return c.json({ ok: false, halted: false, error: discovered.error });
        }
        const seen = new Set<string>();
        for (const coupon of discovered.value) {
          if (coupon.status !== 'pending_claim' || coupon.requiresVerify) continue;
          const key = `${entry}:${coupon.id}`;
          if (seen.has(coupon.id) || queuedKeys.has(key)) continue;
          seen.add(coupon.id);
          queuedKeys.add(key);
          orchestrator.enqueue({
            couponId: coupon.id,
            entry,
            gameSlug: null,
            scheduledAt: new Date().toISOString(),
            priority: entries.indexOf(entry),
            maxAttempts: 2,
          });
        }
      }
      const summary = await orchestrator.run();
      const history = [...readClaimHistory(), ...summary.results].slice(-CLAIM_HISTORY_LIMIT);
      writeJsonFileAtomic(claimHistoryPath, history);

      const claimedCoupons = summary.results
        .filter((result): result is CouponClaimResult & { coupon: CouponItem } =>
          result.status === 'claimed' && result.coupon !== null,
        )
        .map((result) => result.coupon);
      let wallet = readWallet();
      if (claimedCoupons.length > 0) {
        wallet = mergeCouponsIntoWallet(
          claimedCoupons,
          wallet?.accountLabel ?? sessionMachine.snapshot.accountLabel ?? undefined,
        );
        writeJsonFileAtomic(walletPath, wallet);
      }

      const halted = summary.stoppedBy === 'need_verify';
      if (halted) {
        claimHalted = true;
        await syncSessionFromAdapter(adapter).catch(() => undefined);
        if (sessionMachine.state !== 'NEED_VERIFY') forceNeedVerify('unknown');
      }
      return c.json({
        ok: true,
        summary,
        wallet,
        halted,
        ...(halted ? { error: { code: 'NEED_VERIFY', message: PDD_NEED_VERIFY_MESSAGE } } : {}),
      });
    } finally {
      rememberDailyUsage();
      claimRunning = false;
      endPddOperation();
    }
  });

  app.get('/api/local/pdd/claim/history', (c) => {
    return c.json({
      history: readClaimHistory(),
      remainingQuota: remainingQuotaNow(),
      dailyLimit: claimPolicy.dailyLimit,
      halted: isClaimHalted(),
      running: claimRunning,
    });
  });

  app.post('/api/local/pdd/claim/resume', (c) => {
    claimHalted = false;
    if (sessionMachine.state === 'NEED_VERIFY') {
      try {
        sessionMachine.resolveVerify();
      } catch {
        // 状态机无法恢复时仍清空领券熔断标记，由下一次实际执行重新判定。
      }
    }
    claimOrchestrator?.resume();
    return c.json({ ok: true, session: sessionMachine.snapshot, halted: false });
  });

  app.get('/api/local/session', (c) => c.json(sessionMachine.snapshot));

  app.post('/api/local/session/action', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = sessionActionSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_ACTION', message: '不支持的会话操作' }, 400);
    }
    try {
      switch (parsed.data.action) {
        case 'start_qr':
          sessionMachine.start('data:text/plain;base64,Q2FyZFJhZGFyLVFS');
          break;
        case 'mark_scanned':
          sessionMachine.markScanned();
          break;
        case 'mark_logged_in':
          sessionMachine.markLoggedIn(parsed.data.accountLabel ?? 'pdd***local');
          break;
        case 'mark_need_verify':
          sessionMachine.markNeedVerify(parsed.data.reason ?? 'slider');
          break;
        case 'resolve_verify':
          sessionMachine.resolveVerify();
          break;
        case 'logout':
          sessionMachine.reset();
          break;
      }
      if (parsed.data.action === 'resolve_verify') {
        claimHalted = false;
        claimOrchestrator?.resume();
      } else if (parsed.data.action === 'logout') {
        claimHalted = false;
        rememberDailyUsage();
        claimOrchestrator = null;
      }
      return c.json(sessionMachine.snapshot);
    } catch (error) {
      return c.json(
        { error: 'INVALID_TRANSITION', message: error instanceof Error ? error.message : '状态转换非法' },
        409,
      );
    }
  });

  // 挂载主只读价格库 API + 静态前端（全部读本机 ~/.cardradar/cardradar.db）
  const WEB_DIST = options.webDist ?? path.join(ROOT, 'apps', 'client-web', 'dist');
  const publicApp = createLocalReadOnlyApp(db, {
    webDist: options.webDist,
    dataDir: options.mediaDataDir ?? DATA_DIR,
  });
  app.route('/', publicApp);

  // Hono 的 app.route 不会把子应用的 notFound 传播到外层，这里在外层补齐 SPA 回退，
  // 保证直接访问 /workbench、/tips 等前端深链返回 index.html。
  app.notFound((c) => {
    const pathname = c.req.path;
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const isStatic =
      pathname === '/media' ||
      pathname.startsWith('/media/') ||
      pathname === '/assets' ||
      pathname.startsWith('/assets/') ||
      /\.[a-z0-9]+$/i.test(pathname);
    if (isApi) return c.json({ error: 'NOT_FOUND' }, 404);
    if (isStatic) return c.text('Not found', 404);
    const indexPath = path.join(WEB_DIST, 'index.html');
    if (fs.existsSync(indexPath)) {
      return c.body(fs.readFileSync(indexPath, 'utf8'), 200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
      });
    }
    return c.text('CardRadar Desktop is running. Web UI is not built yet.', 404);
  });

  const stopScheduler = () => {
    schedulerActive = false;
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  };

  return {
    app,
    db,
    authToken,
    dataDir,
    dbPath,
    syncMetaPath,
    cloudApiBase,
    lock,
    sessionMachine,
    updater,
    stopScheduler,
    async close() {
      stopScheduler();
      // 停掉后台更新定时器：进程退出后不允许残留任何自动检查。
      updater.stopBackgroundChecks();
      const adapter = pddAdapter;
      pddAdapter = null;
      if (adapter) {
        try {
          await adapter.dispose();
        } catch {
          // 适配器释放失败不能阻断本地数据库关闭与文件锁释放。
        }
      }
      await lock.release().catch(() => undefined);
      db.close();
    },
  };
}
