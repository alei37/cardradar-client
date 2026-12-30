import './workbench.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellRing,
  Boxes,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  Download,
  HardDrive,
  Lock,
  Plus,
  QrCode,
  Radar,
  RefreshCw,
  Save,
  ScanLine,
  ShieldCheck,
  Target,
  Ticket,
  Trash2,
  Upload,
  Wallet,
  Zap,
} from 'lucide-react';
import { Link } from '../router-link';
import {
  cardTypeLabel,
  cardTypeShortLabel,
  formatYuan,
  type ClientReleaseManifest,
  type ClientUpdatePhase,
  type ClientUpdateState,
  type CardType,
  type GameWithPrice,
} from '@cardradar/shared';
import { fetchGames, invalidateApiCache, mediaUrl } from '../api';
import { CollectionShareButton } from '../components/CollectionShareCard';
import { StageCard } from '../components/StageCard';
import { useDocumentTitle } from '../hooks';
import { cx, relativeTime } from '../format';

type CollectionStatus = 'playing' | 'backlog' | 'beaten' | 'sold';
type WorkbenchTab = 'cabinet' | 'sentinel' | 'wallet';
type AlertWebhookFormat = 'generic' | 'bark' | 'feishu' | 'dingtalk';

interface LocalStatus {
  mode: 'desktop';
  dataDir: string;
  dbPath: string;
  cloudApiBase: string;
  stats: {
    games: number;
    tracked: number;
    listings: number;
    observations: number;
    lastObservedAt: string | null;
    eshopGames: number;
    eshopQuotes: number;
  };
  syncMeta: { lastSyncedAt: string | null; lastCloudUrl: string | null };
  walletCount: number;
  wishlistCount: number;
  collectionCount: number;
  alertHitsCount: number;
  alertsConfig: {
    desktopNotifications: boolean;
    checkIntervalMinutes: number;
    webhookFormat: AlertWebhookFormat;
    hasWebhook: boolean;
    anonymousShareOptIn: boolean;
    anonymousShareCount: number;
  };
  sessionState: string;
  halted: boolean;
  lastDelivery: { ok: boolean; error: string | null; at: string } | null;
  scheduler: {
    enabled: boolean;
    intervalMs: number;
    lastCheckedAt: string | null;
    lastError: string | null;
  };
  session: {
    state: string;
    accountLabel: string | null;
    message: string;
    verifyReason: string | null;
  };
  profileLock: { owner: string; pid: number; heartbeatAt: string } | null;
  guardrails: { paymentFree: boolean; localCredentialsOnly: boolean; haltOnVerify: boolean };
}

interface LocalCouponItem {
  id: string;
  type: 'platform_subsidy' | 'promo_general' | 'regional' | 'checkin' | 'egg_smash' | 'shop' | 'payment_instant';
  title: string;
  discountKind: 'fixed_amount' | 'percent';
  amount: number | null;
  percent: number | null;
  maxDiscount: number | null;
  threshold: number;
  scope: 'all' | 'category' | 'product' | 'shop' | 'region';
  scopeRefs: string[];
  regionCode: string | null;
  shopId: string | null;
  validFrom: string;
  validTo: string;
  claimedAt: string | null;
  status: 'available' | 'used' | 'expired' | 'pending_claim' | 'claim_failed';
  sourceEntry: 'brand_subsidy_activity' | 'coupon_center' | 'checkin_page' | 'egg_smash_page' | 'monthly_card' | 'personal_center';
  stackable: boolean;
  requiresVerify: boolean;
}

interface LocalWallet {
  accountLabel: string;
  updatedAt: string;
  items: LocalCouponItem[];
}

type QrSessionState = 'IDLE' | 'QR_READY' | 'SCANNING' | 'LOGGED_IN' | 'NEED_VERIFY' | 'EXPIRED';

interface QrLoginSession {
  sessionId: string;
  state: QrSessionState;
  qrImage: string;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
  accountLabel: string | null;
  verifyReason: string | null;
  message: string;
}

interface PddApiError {
  code: string;
  message: string;
}

type ClaimEntry = 'brand_subsidy_activity' | 'coupon_center' | 'checkin_page' | 'egg_smash_page';

type ClaimResultStatus =
  | 'claimed'
  | 'already_claimed'
  | 'no_coupon_found'
  | 'skipped_threshold'
  | 'rate_limited'
  | 'failed'
  | 'need_verify';

interface CouponClaimResult {
  taskId: string;
  status: ClaimResultStatus;
  coupon: LocalCouponItem | null;
  message: string;
  durationMs: number;
  finishedAt: string;
}

interface ClaimSummary {
  executed: number;
  claimed: number;
  skipped: number;
  failed: number;
  stoppedBy: string;
  results: CouponClaimResult[];
}

interface ClaimHistoryResponse {
  history: CouponClaimResult[];
  remainingQuota: number;
  dailyLimit: number;
  halted: boolean;
  running: boolean;
}

interface LocalWishlistRow {
  slug: string;
  titleZh: string;
  targetPrice: number;
  note?: string;
  addedAt?: string;
  publicFinalPrice: number | null;
  subsidyVerified: boolean;
  personalizedPrice: number | null;
  currentBest?: number | null;
  hitTarget: boolean;
  haltedReason?: 'session_need_verify';
}

interface CollectionBaseEntry {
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

interface EnrichedCollectionEntry extends CollectionBaseEntry {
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

interface CollectionPortfolioSummary {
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

interface CollectionResponse {
  items: EnrichedCollectionEntry[];
  summary: CollectionPortfolioSummary;
}

interface AlertConfig {
  desktopNotifications: boolean;
  checkIntervalMinutes: number;
  webhookUrl: string | null;
  webhookFormat: AlertWebhookFormat;
  anonymousShareOptIn: boolean;
  anonymousShareCount: number;
}

interface AlertCheckResponse {
  ok?: boolean;
  halted?: boolean;
  reason?: string;
  checkedAt?: string;
  hits: LocalWishlistRow[];
  newlyTriggered: LocalWishlistRow[];
  webhookSent?: boolean;
  webhookError?: string | null;
  webhooksSent?: number;
  lastDelivery?: { ok: boolean; error: string | null; at: string } | null;
}

interface AlertTestResponse {
  ok: boolean;
  status?: number;
  error?: string;
}

interface EstimateResponse {
  game: { id: string; slug: string; titleZh: string };
  publicSummary: { finalPrice: number | null; subsidyVerified?: boolean } | null;
  estimate: {
    estimatedFinalPrice: number | null;
    estimatedSavings: number;
    blockedReason: string | null;
    disclaimer: string;
    applied: Array<{ couponId: string; title: string; discount: number; reason: string }>;
  };
}

interface CollectionFormState {
  slug: string;
  purchasePrice: string;
  purchaseDate: string;
  region: string;
  cardType: CardType;
  channel: string;
  status: CollectionStatus;
  soldPrice: string;
  note: string;
}

interface CouponFormState {
  title: string;
  discountKind: 'fixed_amount' | 'percent';
  threshold: string;
  discount: string;
  expiryDate: string;
  stackable: boolean;
}

const TOKEN_STORAGE_KEY = 'cardradar_desktop_token';
/** 默认落在领券券包：桌面端打开第一件事就是扫码领券、看能省多少。 */
const TAB_ORDER: WorkbenchTab[] = ['wallet', 'sentinel', 'cabinet'];
const CARD_TYPE_OPTIONS: CardType[] = ['ns1', 'ns2_full', 'ns2_hybrid', 'key_card'];
const STATUS_OPTIONS: CollectionStatus[] = ['playing', 'backlog', 'beaten', 'sold'];
const COLLECTION_STATUS_LABELS: Record<CollectionStatus, string> = {
  playing: '在玩',
  backlog: '待玩',
  beaten: '已通关',
  sold: '已售出',
};
const COUPON_STATUS_LABELS: Record<LocalCouponItem['status'], string> = {
  available: '可用',
  used: '已使用',
  expired: '已过期',
  pending_claim: '待领取',
  claim_failed: '领取失败',
};
const CLAIM_ENTRY_OPTIONS: Array<{ value: ClaimEntry; label: string }> = [
  { value: 'brand_subsidy_activity', label: '百亿补贴活动页' },
  { value: 'coupon_center', label: '领券中心' },
  { value: 'checkin_page', label: '每日签到' },
  { value: 'egg_smash_page', label: '超级满减 / 互动红包' },
];
const CLAIM_RESULT_LABELS: Record<ClaimResultStatus, string> = {
  claimed: '领到了',
  already_claimed: '之前领过',
  no_coupon_found: '没找到券',
  skipped_threshold: '用不上',
  rate_limited: '领太快，先缓缓',
  failed: '没领成',
  need_verify: '遇到验证',
};
const MARKET_SOURCE_LABELS: Record<EnrichedCollectionEntry['marketSource'], string> = {
  subsidy: '百亿补贴价',
  ordinary: '普通店铺',
  community: '社区历史价',
  none: '暂无报价',
};
const REGION_OPTIONS = ['港版', '日版', '美版', '欧版', '国行'];
const CHANNEL_OPTIONS = ['拼多多百亿补贴', '闲鱼', '京东', '淘宝', '拼多多', '其他'];
const WEBHOOK_FORMAT_OPTIONS: Array<{ value: AlertWebhookFormat; label: string }> = [
  { value: 'generic', label: '通用 JSON（generic）' },
  { value: 'bark', label: 'Bark（iOS 推送）' },
  { value: 'feishu', label: '飞书机器人' },
  { value: 'dingtalk', label: '钉钉机器人' },
];

/** 领券入口的一句人话说明，只用于界面提示，不参与任何请求参数。 */
const CLAIM_ENTRY_HINTS: Record<ClaimEntry, string> = {
  brand_subsidy_activity: '品牌补贴与平台券',
  coupon_center: '商品无门槛券',
  checkin_page: '每日小额签到券',
  egg_smash_page: '官方满减专场与免费互动红包',
};

type CouponPresetKind = Parameters<typeof presetCoupon>[0];

/** 券包头部的一键预设，顺序按常用程度排。 */
const COUPON_PRESETS: Array<{ kind: CouponPresetKind; label: string }> = [
  { kind: 'v3-300-50', label: 'V3 满300-50' },
  { kind: 'points-200-30', label: '满200-30' },
  { kind: 'points-100-15', label: '满100-15' },
  { kind: 'subsidy-85', label: '8.5折' },
  { kind: 'subsidy-90', label: '9折' },
  { kind: 'checkin-5', label: '签到¥5' },
];

/** 券是不是现在真能用：未过期且状态还是可用。 */
function isUsableCoupon(item: LocalCouponItem): boolean {
  return item.status === 'available' && Date.parse(item.validTo) >= Date.now();
}

/** 券包排序：能用的排最前，其次按越快过期越靠前，最后按标题稳定排序。 */
function sortWalletItems(items: LocalCouponItem[]): LocalCouponItem[] {
  return [...items].sort((a, b) => {
    const usableDelta = Number(isUsableCoupon(b)) - Number(isUsableCoupon(a));
    if (usableDelta !== 0) return usableDelta;
    const aExpiry = Date.parse(a.validTo);
    const bExpiry = Date.parse(b.validTo);
    if (Number.isFinite(aExpiry) && Number.isFinite(bExpiry) && aExpiry !== bExpiry) {
      return aExpiry - bExpiry;
    }
    return a.title.localeCompare(b.title, 'zh-CN');
  });
}

/** 票券正面的大字号面额。 */
function couponFaceValue(item: LocalCouponItem): string {
  if (item.discountKind === 'percent') {
    const rate = Math.round((100 - (item.percent ?? 0)) * 10) / 100;
    return Number.isInteger(rate) ? `${rate}折` : `${rate.toFixed(1)}折`;
  }
  return `¥${item.amount ?? 0}`;
}

/** 票券面额下的小字门槛。 */
function couponThresholdLabel(item: LocalCouponItem): string {
  if (item.discountKind === 'percent') {
    return item.maxDiscount ? `封顶减 ¥${item.maxDiscount}` : '无门槛折扣';
  }
  return item.threshold > 0 ? `满 ¥${item.threshold}` : '无门槛';
}

/**
 * 心愿单当前价与目标价的差额：正数表示已经比目标价还低。
 * 优先用登录后的到手价，其次当日最好价，最后公开百亿补贴价。
 */
function wishPriceGap(row: LocalWishlistRow): number | null {
  const price = row.personalizedPrice ?? row.currentBest ?? row.publicFinalPrice;
  if (price == null || !Number.isFinite(price)) return null;
  return Math.round((row.targetPrice - price) * 100) / 100;
}

function todayIsoDate(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function emptyCollectionForm(slug = ''): CollectionFormState {
  return {
    slug,
    purchasePrice: '',
    purchaseDate: todayIsoDate(),
    region: '港版',
    cardType: 'ns1',
    channel: '拼多多百亿补贴',
    status: 'playing',
    soldPrice: '',
    note: '',
  };
}

function newCollectionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `col_${crypto.randomUUID()}`;
  }
  return `col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function emptyCouponForm(): CouponFormState {
  return {
    title: '',
    discountKind: 'fixed_amount',
    threshold: '0',
    discount: '',
    expiryDate: '',
    stackable: false,
  };
}

function newCouponId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `manual_${crypto.randomUUID()}`;
  }
  return `manual_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function toCollectionPayload(items: CollectionBaseEntry[]): Array<Record<string, unknown>> {
  return items.map((item) => ({
    id: item.id,
    slug: item.slug,
    purchasePrice: item.purchasePrice,
    purchaseDate: item.purchaseDate,
    region: item.region,
    edition: item.edition,
    cardType: item.cardType,
    channel: item.channel,
    status: item.status,
    soldPrice: item.soldPrice,
    soldDate: item.soldDate,
    ...(item.note !== undefined ? { note: item.note } : {}),
  }));
}

function readBootstrapToken(): string {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash;
  if (hash.startsWith('#token=')) {
    const token = decodeURIComponent(hash.slice('#token='.length)).trim();
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      return token;
    }
  }
  return sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
}

function isLocalhostHost(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
}

const SESSION_STATE_LABELS: Record<string, string> = {
  IDLE: '空闲（未扫码）',
  QR_READY: '二维码已就绪',
  SCANNING: '等待扫码确认',
  LOGGED_IN: '已登录',
  NEED_VERIFY: '需要手动完成验证',
  EXPIRED: '二维码已过期',
};

/** 把桌面端会话状态码转成中文展示，未知状态原样返回。 */
function sessionStateLabel(state: string): string {
  return SESSION_STATE_LABELS[state] ?? state;
}

/** 把 ISO 时间转成「14:05」这种只带时分的写法，给领券记录用。 */
function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function presetCoupon(
  kind: 'v3-300-50' | 'points-200-30' | 'points-100-15' | 'subsidy-85' | 'subsidy-90' | 'checkin-5',
): LocalCouponItem {
  const now = new Date();
  const validFrom = new Date(now.getTime() - 60_000).toISOString();
  const validTo = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const id = `${kind}-${Date.now().toString(36)}`;
  const base = {
    id,
    scope: 'all' as const,
    scopeRefs: [],
    regionCode: null,
    shopId: null,
    validFrom,
    validTo,
    claimedAt: now.toISOString(),
    status: 'available' as const,
    requiresVerify: false,
  };
  if (kind === 'v3-300-50') {
    return {
      ...base,
      type: 'platform_subsidy',
      title: 'V3 满300减50 积分券',
      discountKind: 'fixed_amount',
      amount: 50,
      percent: null,
      maxDiscount: null,
      threshold: 300,
      sourceEntry: 'brand_subsidy_activity',
      stackable: false,
    };
  }
  if (kind === 'points-200-30') {
    return {
      ...base,
      type: 'platform_subsidy',
      title: '满200减30 积分券',
      discountKind: 'fixed_amount',
      amount: 30,
      percent: null,
      maxDiscount: null,
      threshold: 200,
      sourceEntry: 'brand_subsidy_activity',
      stackable: false,
    };
  }
  if (kind === 'points-100-15') {
    return {
      ...base,
      type: 'platform_subsidy',
      title: '满100减15 积分券',
      discountKind: 'fixed_amount',
      amount: 15,
      percent: null,
      maxDiscount: null,
      threshold: 100,
      sourceEntry: 'brand_subsidy_activity',
      stackable: false,
    };
  }
  if (kind === 'subsidy-85') {
    return {
      ...base,
      type: 'platform_subsidy',
      title: '百亿消费券 8.5 折券（封顶50）',
      discountKind: 'percent',
      amount: null,
      percent: 15,
      maxDiscount: 50,
      threshold: 0,
      sourceEntry: 'brand_subsidy_activity',
      stackable: false,
    };
  }
  if (kind === 'subsidy-90') {
    return {
      ...base,
      type: 'platform_subsidy',
      title: '百亿消费券 9 折券（封顶50）',
      discountKind: 'percent',
      amount: null,
      percent: 10,
      maxDiscount: 50,
      threshold: 0,
      sourceEntry: 'brand_subsidy_activity',
      stackable: false,
    };
  }
  return {
    ...base,
    type: 'checkin',
    title: '每日签到无门槛 ¥5',
    discountKind: 'fixed_amount',
    amount: 5,
    percent: null,
    maxDiscount: null,
    threshold: 0,
    sourceEntry: 'checkin_page',
    stackable: true,
  };
}

/**
 * 二维码倒计时单独成组件：每秒只重渲染这一行数字，
 * 不再把 3000 行的工作台整页打回重新渲染。
 */
function QrCountdown({ expiresAt, active }: { expiresAt: string; active: boolean }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || !expiresAt) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, expiresAt]);

  const deadline = Date.parse(expiresAt);
  const secondsLeft = Number.isFinite(deadline)
    ? Math.max(0, Math.ceil((deadline - now) / 1000))
    : 0;
  return <b>{secondsLeft}</b>;
}

// ---------------------------------------------------------------------------
// 客户端更新：只跟本机 /api/local/update/* 打交道
// ---------------------------------------------------------------------------

const UPDATE_STATUS_URL = '/api/local/update/status';
const UPDATE_CHECK_URL = '/api/local/update/check';
const UPDATE_APPLY_URL = '/api/local/update/apply';
const UPDATE_DISMISS_URL = '/api/local/update/dismiss';
const UPDATE_ROLLBACK_URL = '/api/local/update/rollback';

/** 进入更新态后每 1.5 秒看一次进度，重启重连最多等 30 秒。 */
const UPDATE_POLL_INTERVAL_MS = 1500;
const UPDATE_RECONNECT_WINDOW_MS = 30_000;

/** 这些阶段要持续轮询：下载、校验、应用、就绪待重启、重启中。 */
const UPDATE_RUNNING_PHASES: ClientUpdatePhase[] = [
  'downloading',
  'verifying',
  'applying',
  'ready_restart',
  'restarting',
];

const UPDATE_PHASE_SET = new Set<string>([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'applying',
  'ready_restart',
  'restarting',
  'error',
]);

const UPDATE_STEP_LABELS: Array<{ phase: ClientUpdatePhase; label: string }> = [
  { phase: 'downloading', label: '下载中' },
  { phase: 'verifying', label: '校验 SHA-256' },
  { phase: 'applying', label: '应用新版本' },
  { phase: 'restarting', label: '重启重连中' },
];

const UPDATE_PHASE_LABELS: Record<ClientUpdatePhase, string> = {
  idle: '没有进行中的更新',
  checking: '正在检查新版本…',
  downloading: '正在下载新版本…',
  verifying: '正在校验安装包的 SHA-256…',
  applying: '正在应用新版本…',
  ready_restart: '新版本已就绪，重启后生效。',
  restarting: '正在重启，马上重连…',
  error: '这次更新没成功。',
};

/** 服务端只回错误码，这里把常见的几种翻成人话，没收录的原样展示。 */
const UPDATE_ERROR_HINTS: Record<string, string> = {
  coupon_task_running: '当前有领券任务在跑，等这一轮结束再更新。',
  claim_task_running: '当前有领券任务在跑，等这一轮结束再更新。',
  task_running: '当前有领券任务在跑，等这一轮结束再更新。',
  workspace_dirty: '工作区有未提交修改，先提交或收起来再更新。',
  dirty_workspace: '工作区有未提交修改，先提交或收起来再更新。',
  git_worktree_dirty: '工作区有未提交修改，先提交或收起来再更新。',
  checksum_mismatch: '安装包校验没通过，重试一次就好。',
  checksum_failed: '安装包校验没通过，重试一次就好。',
  sha256_mismatch: '安装包校验没通过，重试一次就好。',
  download_failed: '安装包没下下来，检查下网络再重试。',
  network_error: '网络断了，安装包没下下来，重试一次。',
  apply_failed: '应用新版本没成功，可以直接重试。',
  permission_denied: '没权限写入安装目录，换个有写权限的位置再试。',
  no_release_found: '发布页上还没找到可用的安装包。',
  unsupported_platform: '这个系统暂时没有对应的安装包。',
};

/** 版本号统一带 v 前缀展示。 */
function formatVersion(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function isUpdatePhase(value: unknown): value is ClientUpdatePhase {
  return typeof value === 'string' && UPDATE_PHASE_SET.has(value);
}

/**
 * 更新快照可能是响应体本身，也可能包一层 { state }，两种都认。
 * 字段对不上或阶段不认识就当作没读到，页面按「更新没起来」处理。
 */
function readUpdateState(payload: unknown): ClientUpdateState | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const nested = record.state ?? record.update ?? record;
  if (!nested || typeof nested !== 'object') return null;
  const raw = nested as Record<string, unknown>;
  if (typeof raw.currentVersion !== 'string' || !isUpdatePhase(raw.phase)) return null;
  return {
    currentVersion: raw.currentVersion,
    channel: raw.channel === 'beta' ? 'beta' : 'stable',
    mode: raw.mode === 'portable' || raw.mode === 'git' ? raw.mode : 'manual',
    autoCheckEnabled: raw.autoCheckEnabled === true,
    updateAvailable: raw.updateAvailable === true,
    dismissedVersion: typeof raw.dismissedVersion === 'string' ? raw.dismissedVersion : null,
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : null,
    phase: raw.phase,
    progressPercent: typeof raw.progressPercent === 'number' ? raw.progressPercent : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    latest:
      raw.latest && typeof raw.latest === 'object'
        ? (raw.latest as ClientReleaseManifest)
        : null,
    rollbackAvailable: raw.rollbackAvailable === true,
    previousVersion: typeof raw.previousVersion === 'string' ? raw.previousVersion : null,
  };
}

/** 当前阶段落在四步流程的第几步，-1 表示不在流程里。 */
function updateStepIndex(phase: ClientUpdatePhase): number {
  if (phase === 'downloading') return 0;
  if (phase === 'verifying') return 1;
  if (phase === 'applying') return 2;
  if (phase === 'ready_restart' || phase === 'restarting') return 3;
  return -1;
}

function describeUpdateError(state: ClientUpdateState | null): string {
  const raw = (state?.lastError ?? state?.message ?? '').trim();
  if (!raw) return '这次更新没成功，重试一次看看。';
  const key = raw.replace(/[\s-]+/g, '_').toLowerCase();
  const hint = UPDATE_ERROR_HINTS[raw] ?? UPDATE_ERROR_HINTS[key];
  if (hint) return hint;
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw;
  return `这次更新没成功（${raw}），重试一次看看。`;
}

export function WorkbenchPage() {
  useDocumentTitle('本地工作台 · CardRadar 桌面端');
  const [token, setToken] = useState<string>(() => readBootstrapToken());
  const [tokenInput, setTokenInput] = useState('');
  const [tab, setTab] = useState<WorkbenchTab>('wallet');
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [wallet, setWallet] = useState<LocalWallet | null>(null);
  const [wishlist, setWishlist] = useState<LocalWishlistRow[]>([]);
  const [games, setGames] = useState<GameWithPrice[]>([]);
  const [collection, setCollection] = useState<CollectionResponse | null>(null);
  const [activeEntryId, setActiveEntryId] = useState('');
  // 立体展台默认就在位：进到收藏柜即可直接拖拽查看，不用先点一次才加载。
  // 收起态只是给低配机器留的开关，正常情况下不会走到。
  const [stageExpanded, setStageExpanded] = useState(true);
  const [entryForm, setEntryForm] = useState<CollectionFormState>(() => emptyCollectionForm());
  const [alertConfig, setAlertConfig] = useState<AlertConfig | null>(null);
  const [alertDraft, setAlertDraft] = useState<AlertConfig | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | 'unsupported'
  >(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });
  const [savingAlertConfig, setSavingAlertConfig] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [checkingAlerts, setCheckingAlerts] = useState(false);
  const checkingAlertsRef = useRef(false);
  const [selectedSlug, setSelectedSlug] = useState('');
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const [wishSlug, setWishSlug] = useState('');
  const [wishTarget, setWishTarget] = useState('220');
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [authMessage, setAuthMessage] = useState('');
  const [syncRevision, setSyncRevision] = useState(0);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [couponForm, setCouponForm] = useState<CouponFormState>(() => emptyCouponForm());
  const [soldEditor, setSoldEditor] = useState<{ entryId: string; value: string } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [copyHint, setCopyHint] = useState<'copied' | 'failed' | ''>('');
  const [qrSession, setQrSession] = useState<QrLoginSession | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrError, setQrError] = useState('');
  const [pddSyncBusy, setPddSyncBusy] = useState(false);
  const [claimEntries, setClaimEntries] = useState<ClaimEntry[]>(() =>
    CLAIM_ENTRY_OPTIONS.map((option) => option.value),
  );
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimMessage, setClaimMessage] = useState('');
  const [claimError, setClaimError] = useState('');
  const [claimHistory, setClaimHistory] = useState<CouponClaimResult[]>([]);
  const [claimRemainingQuota, setClaimRemainingQuota] = useState<number | null>(null);
  const [claimDailyLimit, setClaimDailyLimit] = useState<number | null>(null);
  const [claimHalted, setClaimHalted] = useState(false);
  const [claimRunning, setClaimRunning] = useState(false);
  const [updateState, setUpdateState] = useState<ClientUpdateState | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateApplying, setUpdateApplying] = useState(false);
  const [updateDismissing, setUpdateDismissing] = useState(false);
  const [updateRollingBack, setUpdateRollingBack] = useState(false);
  const [updateHint, setUpdateHint] = useState('');
  const [updateHintFailed, setUpdateHintFailed] = useState(false);
  const [updatePollStalled, setUpdatePollStalled] = useState(false);
  // 更新请求发出去后连接先断（桌面端在重启）时置位：继续轮询，直到新版本回来。
  const [updateRecovering, setUpdateRecovering] = useState(false);
  const [updateDoneVersion, setUpdateDoneVersion] = useState('');
  const qrPollBusyRef = useRef(false);
  const updatePollBusyRef = useRef(false);
  const updateReloadRef = useRef(false);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const tabRefs = useRef<Record<WorkbenchTab, HTMLButtonElement | null>>({
    cabinet: null,
    sentinel: null,
    wallet: null,
  });
  const localHost = isLocalhostHost();

  const localFetch = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const response = await fetch(url, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init?.body ? { 'content-type': 'application/json' } : {}),
          authorization: `Bearer ${token}`,
          ...(init?.headers ?? {}),
        },
      });
      if (response.status === 401) {
        try {
          sessionStorage.removeItem(TOKEN_STORAGE_KEY);
        } catch {
          // 无法访问 sessionStorage 时仍然清空内存中的解锁码并回到解锁页。
        }
        setToken('');
        setStatus(null);
        setAuthMessage(
          '本机解锁码已失效或已更新：重启桌面端会生成新的本机一次性解锁码，请把终端新打印的完整链接或解锁码粘贴到下方重新解锁。',
        );
        throw new Error('本机解锁码已失效，请重新粘贴终端打印的新解锁码。');
      }
      const json = (await response.json().catch(() => ({}))) as { message?: string } & T;
      if (!response.ok) throw new Error(json.message ?? `请求失败（HTTP ${response.status}）`);
      return json;
    },
    [token],
  );

  const loadAll = useCallback(async () => {
    if (!localHost || !token) return;
    setError('');
    try {
      const [s, w, wl, col, cfg, g] = await Promise.all([
        localFetch<LocalStatus>('/api/local/status'),
        localFetch<LocalWallet>('/api/local/wallet'),
        localFetch<{ items: LocalWishlistRow[] }>('/api/local/wishlist'),
        localFetch<CollectionResponse>('/api/local/collection'),
        localFetch<AlertConfig>('/api/local/alerts/config'),
        fetchGames(),
      ]);
      setStatus(s);
      setWallet(w);
      setWishlist(wl.items);
      setCollection(col);
      setAlertConfig(cfg);
      setAlertDraft(cfg);
      setGames(g.games);
      const priced = g.games.find((item) => item.price?.subsidyVerified) ?? g.games[0];
      const initialSlug = priced?.slug ?? '';
      setSelectedSlug((prev) => prev || initialSlug);
      setWishSlug((prev) => prev || initialSlug);
      setEntryForm((prev) => (prev.slug ? prev : { ...prev, slug: initialSlug }));
      setActiveEntryId((prev) =>
        prev && col.items.some((item) => item.id === prev) ? prev : (col.items[0]?.id ?? ''),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接桌面端失败');
    }
  }, [localFetch, localHost, token]);

  const refreshStatus = useCallback(async () => {
    if (!localHost || !token) return;
    try {
      const s = await localFetch<LocalStatus>('/api/local/status');
      setStatus(s);
    } catch {
      // 401 已由 localFetch 统一回到解锁页；其它错误由触发本次刷新的动作负责展示。
    }
  }, [localFetch, localHost, token]);

  const refreshWallet = useCallback(async () => {
    if (!localHost || !token) return;
    try {
      const next = await localFetch<LocalWallet>('/api/local/wallet');
      setWallet(next);
    } catch {
      // 券包刷新失败不打断登录流程，用户还可以手动点「同步我的券包」。
    }
  }, [localFetch, localHost, token]);

  const loadClaimHistory = useCallback(async () => {
    if (!localHost || !token) return;
    try {
      const res = await localFetch<ClaimHistoryResponse>('/api/local/pdd/claim/history');
      setClaimHistory(res.history ?? []);
      setClaimRemainingQuota(res.remainingQuota);
      setClaimDailyLimit(res.dailyLimit);
      setClaimHalted(Boolean(res.halted));
      setClaimRunning(Boolean(res.running));
    } catch {
      // 还没登录时历史接口可能拿不到数据，这里不打扰用户。
    }
  }, [localFetch, localHost, token]);

  useEffect(() => {
    void loadClaimHistory();
  }, [loadClaimHistory]);

  // 更新状态以本机快照为准：读不到（旧桌面端还没这个接口）就静默跳过，
  // 查价、记账、领券照常，不拿一个「检查失败」打扰用户。
  const loadUpdateState = useCallback(async () => {
    if (!localHost || !token) return;
    try {
      const response = await fetch(UPDATE_STATUS_URL, {
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!response.ok) return;
      const next = readUpdateState(await response.json().catch(() => null));
      if (next) setUpdateState(next);
    } catch {
      // 更新接口连不上就不显示更新提示，不影响其它功能。
    }
  }, [localHost, token]);

  useEffect(() => {
    void loadUpdateState();
  }, [loadUpdateState]);

  // 顺手的短提示别一直挂着，6 秒后自己收起来；报错提示留着让用户看清。
  useEffect(() => {
    if (!updateHint || updateHintFailed) return undefined;
    const timer = window.setTimeout(() => setUpdateHint(''), 6000);
    return () => window.clearTimeout(timer);
  }, [updateHint, updateHintFailed]);

  /** 更新类 POST 统一走这里：失败时把服务端的中文提示原样抛给调用方。 */
  const postUpdateAction = useCallback(
    async (url: string, body: Record<string, unknown>): Promise<ClientUpdateState | null> => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as {
        message?: unknown;
        error?: unknown;
      } | null;
      if (!response.ok) {
        if (response.status === 401) {
          throw new Error('本机解锁码变了，刷新页面重新解锁后再试。');
        }
        if (response.status === 404) {
          throw new Error('这个桌面端还没有更新接口，先下载新版本手动覆盖一次吧。');
        }
        const message =
          typeof payload?.message === 'string'
            ? payload.message
            : typeof payload?.error === 'string'
              ? payload.error
              : `更新请求没成功（HTTP ${response.status}）`;
        throw new Error(message);
      }
      return readUpdateState(payload);
    },
    [token],
  );

  /**
   * 更新态轮询：下载/校验/应用/重启期间每 1.5 秒看一次快照。
   * 重启时连接会被掐断，这里的失败不当作错误；连上且版本号已换就提示并刷新。
   */
  useEffect(() => {
    if (!localHost || !token) return undefined;
    const phase = updateState?.phase ?? 'idle';
    const running = UPDATE_RUNNING_PHASES.includes(phase);
    if (!running && !updateRecovering) return undefined;
    const targetVersion = updateState?.latest?.version ?? '';
    const restarting = phase === 'restarting';
    const startedAt = Date.now();
    let cancelled = false;
    let settled = false;

    const finish = (version: string) => {
      if (settled || updateReloadRef.current) return;
      settled = true;
      updateReloadRef.current = true;
      setUpdateDoneVersion(version);
      setUpdateRecovering(false);
      setUpdatePollStalled(false);
      window.setTimeout(() => window.location.reload(), 2000);
    };

    const giveUp = (message: string) => {
      if (settled) return;
      settled = true;
      setUpdateRecovering(false);
      setUpdatePollStalled(true);
      setUpdateHint(message);
      setUpdateHintFailed(true);
    };

    const poll = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (updatePollBusyRef.current) return;
      if (updateRecovering && Date.now() - startedAt > UPDATE_RECONNECT_WINDOW_MS) {
        giveUp('等了半分钟还没等到新版本。桌面端可能没起来，刷新页面重新解锁后再看一眼。');
        return;
      }
      if (restarting && Date.now() - startedAt > UPDATE_RECONNECT_WINDOW_MS) {
        setUpdatePollStalled(true);
      }
      updatePollBusyRef.current = true;
      try {
        const response = await fetch(UPDATE_STATUS_URL, {
          headers: { accept: 'application/json', authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        if (cancelled || !response.ok) return;
        const next = readUpdateState(await response.json().catch(() => null));
        if (!next || cancelled) return;
        setUpdateState(next);
        setUpdatePollStalled(false);
        if (UPDATE_RUNNING_PHASES.includes(next.phase)) setUpdateRecovering(false);
        if (next.phase === 'error') {
          setUpdateRecovering(false);
          return;
        }
        if (targetVersion && next.currentVersion === targetVersion) {
          finish(next.currentVersion);
        }
      } catch {
        // 重启过程中连接断开属于正常现象，等下一次轮询再试。
      } finally {
        updatePollBusyRef.current = false;
      }
    };

    const timer = window.setInterval(() => void poll(), UPDATE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [localHost, token, updateState?.phase, updateState?.latest?.version, updateRecovering]);

  const handleCheckUpdate = async () => {
    if (updateChecking) return;
    setUpdateChecking(true);
    setUpdateHintFailed(false);
    try {
      const next = await postUpdateAction(UPDATE_CHECK_URL, {});
      if (next) {
        setUpdateState(next);
        setUpdateHint(
          next.updateAvailable
            ? ''
            : `当前已经是最新版本 ${formatVersion(next.currentVersion)}。`,
        );
      } else {
        await loadUpdateState();
      }
    } catch (err) {
      setUpdateHint(err instanceof Error ? err.message : '检查更新没成功，稍后再试。');
      setUpdateHintFailed(true);
      await loadUpdateState();
    } finally {
      setUpdateChecking(false);
    }
  };

  const handleApplyUpdate = async () => {
    if (updateApplying) return;
    updateReloadRef.current = false;
    setUpdateApplying(true);
    setUpdateHint('');
    setUpdateHintFailed(false);
    setUpdatePollStalled(false);
    try {
      const next = await postUpdateAction(UPDATE_APPLY_URL, { restart: true });
      if (next) {
        setUpdateState(next);
        setUpdateRecovering(
          next.phase !== 'error' && !UPDATE_RUNNING_PHASES.includes(next.phase),
        );
      } else {
        await loadUpdateState();
        setUpdateRecovering(true);
      }
    } catch (err) {
      // 桌面端重启会先断掉 HTTP 连接，这时继续轮询等新版本回来。
      if (err instanceof TypeError) {
        setUpdateRecovering(true);
        setUpdateHint('更新请求发出去后连接断了，桌面端应该在重启，页面会自己等新版本回来。');
      } else {
        setUpdateHint(err instanceof Error ? err.message : '开始更新没成功，稍后再试。');
        setUpdateHintFailed(true);
        await loadUpdateState();
      }
    } finally {
      setUpdateApplying(false);
    }
  };

  const handleDismissUpdate = async () => {
    if (updateDismissing) return;
    setUpdateDismissing(true);
    setUpdateHint('');
    setUpdateHintFailed(false);
    try {
      const next = await postUpdateAction(UPDATE_DISMISS_URL, {
        version: updateState?.latest?.version ?? '',
      });
      if (next) {
        setUpdateState(next);
      } else {
        setUpdateState((prev) =>
          prev?.latest ? { ...prev, dismissedVersion: prev.latest.version } : prev,
        );
      }
    } catch (err) {
      setUpdateHint(err instanceof Error ? err.message : '稍后提醒没设置成功，再试一次。');
      setUpdateHintFailed(true);
    } finally {
      setUpdateDismissing(false);
    }
  };

  const handleRollbackUpdate = async () => {
    if (updateRollingBack) return;
    updateReloadRef.current = false;
    setUpdateRollingBack(true);
    setUpdateHint('');
    setUpdateHintFailed(false);
    try {
      const next = await postUpdateAction(UPDATE_ROLLBACK_URL, { restart: true });
      if (next) {
        setUpdateState(next);
        setUpdateRecovering(
          next.phase !== 'error' && !UPDATE_RUNNING_PHASES.includes(next.phase),
        );
      } else {
        await loadUpdateState();
        setUpdateRecovering(true);
      }
    } catch (err) {
      if (err instanceof TypeError) {
        setUpdateRecovering(true);
        setUpdateHint('回滚请求发出去后连接断了，桌面端正在换回上一版。');
      } else {
        setUpdateHint(err instanceof Error ? err.message : '回滚没成功，稍后再试。');
        setUpdateHintFailed(true);
        await loadUpdateState();
      }
    } finally {
      setUpdateRollingBack(false);
    }
  };

  // 二维码出来后每 2.5 秒问一次登录结果，登录成功、过期或遇到验证就停。
  // 依赖只取 sessionId / state 两个标量：轮询回来的新对象不会把定时器拆了重建。
  useEffect(() => {
    const sessionId = qrSession?.sessionId;
    const state = qrSession?.state;
    if (state !== 'QR_READY' && state !== 'SCANNING') return;
    if (!sessionId) return;
    let cancelled = false;
    const poll = async () => {
      // 页面不可见时跳过这一轮，省掉后台标签页的无谓请求。
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (qrPollBusyRef.current) return;
      qrPollBusyRef.current = true;
      try {
        const res = await localFetch<{
          ok: boolean;
          session: QrLoginSession;
          error?: PddApiError;
        }>(`/api/local/pdd/qr/poll?sessionId=${encodeURIComponent(sessionId)}`);
        if (cancelled) return;
        if (res.session) {
          setQrSession(res.session);
          if (res.session.state === 'LOGGED_IN') {
            setQrError('');
            setClaimMessage('');
            setClaimHalted(false);
            await refreshStatus();
            await refreshWallet();
            await loadClaimHistory();
          }
          if (res.session.state === 'NEED_VERIFY') {
            setQrError('');
            setClaimHalted(true);
          }
        }
        if (!res.ok && res.error?.message) setQrError(res.error.message);
      } catch (err) {
        if (!cancelled) {
          setQrError(err instanceof Error ? err.message : '查询扫码结果失败，请稍后再试。');
        }
      } finally {
        qrPollBusyRef.current = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [qrSession?.sessionId, qrSession?.state, localFetch, refreshStatus, refreshWallet, loadClaimHistory]);

  const handleStartQr = async () => {
    setQrBusy(true);
    setQrError('');
    try {
      const res = await localFetch<{
        ok: boolean;
        session: QrLoginSession;
        error?: PddApiError;
      }>('/api/local/pdd/qr/start', { method: 'POST', body: JSON.stringify({}) });
      if (res.session) setQrSession(res.session);
      if (!res.ok) setQrError(res.error?.message ?? '二维码没生成出来，请稍后再试。');
    } catch (err) {
      setQrError(err instanceof Error ? err.message : '二维码没生成出来，请稍后再试。');
    } finally {
      setQrBusy(false);
    }
  };

  const handleLogoutPdd = async () => {
    setQrBusy(true);
    setQrError('');
    try {
      const res = await localFetch<{ ok: boolean; session: QrLoginSession }>(
        '/api/local/pdd/logout',
        { method: 'POST', body: JSON.stringify({}) },
      );
      setQrSession(res.session ?? null);
      setClaimMessage('');
      setNotice('已退出拼多多登录。');
      await refreshStatus();
      await loadClaimHistory();
    } catch (err) {
      setQrError(err instanceof Error ? err.message : '退出登录没成功，请稍后再试。');
    } finally {
      setQrBusy(false);
    }
  };

  const handleResumeVerify = async () => {
    setQrBusy(true);
    setQrError('');
    try {
      const res = await localFetch<{ ok: boolean; session: QrLoginSession; halted: boolean }>(
        '/api/local/pdd/claim/resume',
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (res.session) setQrSession(res.session);
      setClaimHalted(Boolean(res.halted));
      setNotice(
        res.halted
          ? '还没完全恢复，请先在拼多多里把验证做完，再点一次「我已验证，继续」。'
          : '验证已确认，可以接着用了。',
      );
      await refreshStatus();
      await loadClaimHistory();
    } catch (err) {
      setQrError(err instanceof Error ? err.message : '恢复没成功，请稍后再试。');
    } finally {
      setQrBusy(false);
    }
  };

  const handleSyncPddWallet = async () => {
    setPddSyncBusy(true);
    setQrError('');
    try {
      const res = await localFetch<{
        ok: boolean;
        wallet?: LocalWallet;
        syncedCount: number;
        halted?: boolean;
        error?: PddApiError;
      }>('/api/local/pdd/wallet/sync', { method: 'POST', body: JSON.stringify({}) });
      if (res.wallet) {
        setWallet({
          accountLabel: res.wallet.accountLabel,
          updatedAt: res.wallet.updatedAt,
          items: res.wallet.items,
        });
      }
      if (res.halted) setClaimHalted(true);
      if (!res.ok) {
        setQrError(res.error?.message ?? '券包没同步成功，请稍后再试。');
        await loadClaimHistory();
        return;
      }
      setSyncRevision((revision) => revision + 1);
      setNotice(`已同步 ${res.syncedCount} 张券，下面的到手价已经按新券包重新算过。`);
      await refreshStatus();
      await loadClaimHistory();
    } catch (err) {
      setQrError(err instanceof Error ? err.message : '券包没同步成功，请稍后再试。');
    } finally {
      setPddSyncBusy(false);
    }
  };

  const handleRunClaim = async () => {
    if (claimEntries.length === 0) {
      setClaimError('先勾一个要去的入口。');
      return;
    }
    setClaimBusy(true);
    setClaimError('');
    setClaimMessage('正在按顺序去领券，每步会隔几秒，先别关页面……');
    try {
      const res = await localFetch<{
        ok: boolean;
        summary?: ClaimSummary;
        wallet?: LocalWallet;
        halted?: boolean;
        warnings?: string[];
        error?: PddApiError;
      }>('/api/local/pdd/claim/run', {
        method: 'POST',
        body: JSON.stringify({ entries: claimEntries }),
      });
      if (res.wallet) {
        setWallet({
          accountLabel: res.wallet.accountLabel,
          updatedAt: res.wallet.updatedAt,
          items: res.wallet.items,
        });
      }
      if (res.halted) setClaimHalted(true);
      if (res.summary) {
        const summaryText = `这轮走了 ${res.summary.executed} 步，领到 ${res.summary.claimed} 张，跳过 ${res.summary.skipped} 张，没领成 ${res.summary.failed} 张。`;
        const warnings = res.warnings?.filter((item) => typeof item === 'string' && item.trim()) ?? [];
        // 一张没领到、但只是某个入口暂时没券时，用柔和提示替代「全军覆没」的错觉。
        setClaimMessage(
          res.ok && res.summary.claimed === 0 && warnings.length > 0
            ? warnings.join('；')
            : summaryText,
        );
      }
      if (!res.ok) {
        // 报错时清空进度文案，避免左侧红色报错旁边还挂着「正在按顺序去领券……」。
        setClaimMessage('');
        setClaimError(res.error?.message ?? '这轮没领成，请稍后再试。');
      } else if (res.halted) {
        setClaimError('拼多多那边弹出验证，已经自动停手了。');
      }
      setSyncRevision((revision) => revision + 1);
      await refreshStatus();
      await loadClaimHistory();
    } catch (err) {
      setClaimMessage('');
      setClaimError(err instanceof Error ? err.message : '这轮没领成，请稍后再试。');
    } finally {
      setClaimBusy(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!localHost || !token || !selectedSlug) return;
    let cancelled = false;
    localFetch<EstimateResponse>(`/api/local/estimate/${encodeURIComponent(selectedSlug)}`)
      .then((res) => {
        if (!cancelled) setEstimate(res);
      })
      .catch(() => {
        if (!cancelled) setEstimate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localFetch, localHost, token, selectedSlug, wallet?.updatedAt, syncRevision]);

  const sortedGames = useMemo(
    () =>
      [...games].sort(
        (a, b) =>
          Number(Boolean(b.price?.subsidyVerified)) - Number(Boolean(a.price?.subsidyVerified)) ||
          a.titleZh.localeCompare(b.titleZh, 'zh-CN'),
      ),
    [games],
  );

  const activeEntry = useMemo(() => {
    if (!collection || collection.items.length === 0) return null;
    return collection.items.find((item) => item.id === activeEntryId) ?? collection.items[0] ?? null;
  }, [collection, activeEntryId]);

  // 收藏柜为空时，3D 展台回退展示目录中的第一款卡带，保证舞台永远有内容。
  const activeCabinetGame = useMemo<GameWithPrice | null>(() => {
    if (activeEntry) {
      const matched = games.find((game) => game.slug === activeEntry.slug);
      if (matched) return matched;
    }
    return sortedGames[0] ?? null;
  }, [activeEntry, games, sortedGames]);

  const persistCollection = useCallback(
    async (items: CollectionBaseEntry[]): Promise<CollectionResponse | null> => {
      try {
        const res = await localFetch<CollectionResponse>('/api/local/collection', {
          method: 'PUT',
          body: JSON.stringify({ items: toCollectionPayload(items) }),
        });
        setCollection(res);
        setStatus((prev) => (prev ? { ...prev, collectionCount: res.items.length } : prev));
        await refreshStatus();
        return res;
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存卡带收藏失败');
        return null;
      }
    },
    [localFetch, refreshStatus],
  );

  const handleSyncCloud = async () => {
    setSyncing(true);
    setNotice('');
    setError('');
    try {
      const res = await localFetch<{
        ok?: boolean;
        notModified?: boolean;
        imported: {
          games: number;
          observationsInserted: number;
          dailyBestUpserted: number;
          eshopUpserted: number;
        } | null;
        stats?: { games?: number };
      }>('/api/local/sync', { method: 'POST', body: JSON.stringify({}) });
      // 云端快照没变化时后端返回 304（imported: null），不能当成功数据继续读字段。
      if (res.notModified || !res.imported) {
        setNotice(
          `当前已是最新报价（云端数据未变化，本地共 ${res.stats?.games ?? 0} 款卡带）。`,
        );
        invalidateApiCache();
        setSyncRevision((revision) => revision + 1);
        await loadAll();
        return;
      }
      setNotice(
        `同步完成：目录 ${res.imported.games} 款，新增报价 ${res.imported.observationsInserted} 条，日历史 ${res.imported.dailyBestUpserted} 条，eShop ${res.imported.eshopUpserted} 条。`,
      );
      invalidateApiCache();
      setSyncRevision((revision) => revision + 1);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '同步最新报价失败');
    } finally {
      setSyncing(false);
    }
  };

  // 刚刚装好桌面端时本地目录是空的：首次加载完发现 0 款卡带就自动后台同步一次，
  // 让用户打开工作台就能看到 314 款卡带与最新报价，不用先自己找同步按钮。
  // autoSyncedRef 保证每次会话只自动触发一次（失败也不循环重试，交回给用户手动点）。
  const autoSyncedRef = useRef(false);
  useEffect(() => {
    if (!localHost || !token) return;
    if (autoSyncedRef.current) return;
    if (!status || status.stats.games !== 0) return;
    if (syncing) return;
    autoSyncedRef.current = true;
    void handleSyncCloud();
  }, [localHost, token, status, syncing]);

  const saveWalletItems = async (nextItems: LocalCouponItem[]): Promise<boolean> => {
    try {
      const next = await localFetch<LocalWallet>('/api/local/wallet', {
        method: 'PUT',
        body: JSON.stringify({ accountLabel: wallet?.accountLabel ?? '本机券包', items: nextItems }),
      });
      setWallet(next);
      await refreshStatus();
      setNotice('已更新本机券包（只存在本地，不会上传）。');
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存券包失败');
      return false;
    }
  };

  const handleAddWishlist = async () => {
    const targetPrice = Number(wishTarget);
    if (!wishSlug || !Number.isFinite(targetPrice) || targetPrice <= 0) return;
    const next = [
      ...wishlist
        .filter((item) => item.slug !== wishSlug)
        .map((item) => ({ slug: item.slug, targetPrice: item.targetPrice, note: item.note })),
      { slug: wishSlug, targetPrice },
    ];
    try {
      await localFetch('/api/local/wishlist', { method: 'PUT', body: JSON.stringify({ items: next }) });
      const refreshed = await localFetch<{ items: LocalWishlistRow[] }>('/api/local/wishlist');
      setWishlist(refreshed.items);
      await refreshStatus();
      setNotice('心愿单的目标价已更新。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存心愿单失败');
    }
  };

  const handleRemoveWishlist = async (slug: string) => {
    try {
      const next = wishlist
        .filter((item) => item.slug !== slug)
        .map((item) => ({ slug: item.slug, targetPrice: item.targetPrice, note: item.note }));
      await localFetch('/api/local/wishlist', { method: 'PUT', body: JSON.stringify({ items: next }) });
      const refreshed = await localFetch<{ items: LocalWishlistRow[] }>('/api/local/wishlist');
      setWishlist(refreshed.items);
      await refreshStatus();
      setNotice('已从心愿单移除。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除心愿单失败');
    }
  };

  const handleEntryFormSlugChange = (slug: string) => {
    const game = games.find((item) => item.slug === slug);
    setEntryForm((prev) => ({
      ...prev,
      slug,
      cardType: game?.cardType ?? prev.cardType,
    }));
  };

  const handleAddCollectionEntry = async () => {
    setError('');
    setNotice('');
    if (!entryForm.slug) {
      setError('请选择要录入的卡带。');
      return;
    }
    const purchasePrice = Number(entryForm.purchasePrice);
    if (
      entryForm.purchasePrice.trim() === '' ||
      !Number.isFinite(purchasePrice) ||
      purchasePrice < 0 ||
      purchasePrice > 10_000
    ) {
      setError('请输入 0–10000 元之间的购入价。');
      return;
    }
    let soldPrice: number | null = null;
    if (entryForm.status === 'sold' && entryForm.soldPrice.trim() !== '') {
      const parsedSold = Number(entryForm.soldPrice);
      if (!Number.isFinite(parsedSold) || parsedSold < 0 || parsedSold > 10_000) {
        setError('请输入 0–10000 元之间的回血金额。');
        return;
      }
      soldPrice = parsedSold;
    }
    const newEntry: CollectionBaseEntry = {
      id: newCollectionId(),
      slug: entryForm.slug,
      purchasePrice,
      purchaseDate: entryForm.purchaseDate || todayIsoDate(),
      region: entryForm.region.trim() || '未知',
      edition: '标准版',
      cardType: entryForm.cardType,
      channel: entryForm.channel.trim() || '未知',
      status: entryForm.status,
      soldPrice,
      soldDate: entryForm.status === 'sold' ? todayIsoDate() : null,
      updatedAt: new Date().toISOString(),
      ...(entryForm.note.trim() ? { note: entryForm.note.trim() } : {}),
    };
    const res = await persistCollection([...(collection?.items ?? []), newEntry]);
    if (!res) return;
    const added = res.items.find((item) => item.id === newEntry.id) ?? res.items[res.items.length - 1];
    if (added) setActiveEntryId(added.id);
    setEntryForm((prev) => ({
      ...prev,
      purchasePrice: '',
      soldPrice: '',
      note: '',
      status: 'playing',
    }));
    setNotice('已存进本机收藏柜，可以在 3D 展台看回血和净玩成本。');
  };

  const handleCollectionStatusChange = async (
    entry: EnrichedCollectionEntry,
    nextStatus: CollectionStatus,
  ) => {
    if (nextStatus === entry.status) return;
    setDeleteConfirmId(null);
    if (nextStatus === 'sold') {
      const suggestion =
        entry.estimatedResaleValue ?? entry.currentMarketPrice ?? Math.round(entry.purchasePrice * 0.8);
      setSoldEditor({ entryId: entry.id, value: String(suggestion) });
      return;
    }
    setSoldEditor((prev) => (prev?.entryId === entry.id ? null : prev));
    const res = await persistCollection(
      (collection?.items ?? []).map((item) =>
        item.id === entry.id
          ? { ...item, status: nextStatus, soldPrice: null, soldDate: null }
          : item,
      ),
    );
    if (!res) return;
    setNotice(
      `已将「${entry.titleZh}」改成「${COLLECTION_STATUS_LABELS[nextStatus]}」。`,
    );
  };

  const handleConfirmSold = async (entry: EnrichedCollectionEntry) => {
    if (!soldEditor || soldEditor.entryId !== entry.id) return;
    const input = soldEditor.value;
    const parsed = Number(input);
    if (input.trim() === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
      setError('回血金额不对，请填 0–10000 元。');
      return;
    }
    setError('');
    setSoldEditor(null);
    const res = await persistCollection(
      (collection?.items ?? []).map((item) =>
        item.id === entry.id
          ? { ...item, status: 'sold', soldPrice: parsed, soldDate: todayIsoDate() }
          : item,
      ),
    );
    if (!res) return;
    setNotice(`已记下「${entry.titleZh}」回血 ${formatYuan(parsed)}。`);
  };

  const handleDeleteCollectionEntry = async (entry: EnrichedCollectionEntry) => {
    setDeleteConfirmId(null);
    const res = await persistCollection(
      (collection?.items ?? []).filter((item) => item.id !== entry.id),
    );
    if (!res) return;
    if (activeEntryId === entry.id) setActiveEntryId(res.items[0]?.id ?? '');
    setNotice(`已从收藏柜移除「${entry.titleZh}」。`);
  };

  const handleExportCollection = async () => {
    setError('');
    setNotice('');
    try {
      const payload = await localFetch<unknown>('/api/local/collection/export');
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'cardradar-collection.json';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice('已导出收藏（cardradar-collection.json）。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '导出收藏失败');
    }
  };

  const handleExportBackup = async () => {
    setError('');
    setNotice('');
    setBackupBusy('export');
    try {
      const payload = await localFetch<unknown>('/api/local/backup');
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `cardradar-local-backup-${todayIsoDate()}.json`;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice(
        '已导出本机备份（只含收藏 / 心愿单 / 券包，不含解锁码、登录信息或推送地址）。',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '导出本机备份失败');
    } finally {
      setBackupBusy(null);
    }
  };

  const handleImportBackupFile = async (file: File) => {
    setError('');
    setNotice('');
    setBackupBusy('import');
    try {
      const text = await file.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('这个备份文件读不了，请换一个。');
      }
      const res = await localFetch<{
        ok: boolean;
        importedAt: string;
        counts: { collection: number; wishlist: number; wallet: number };
      }>('/api/local/backup', { method: 'POST', body: JSON.stringify(payload) });
      setNotice(
        `已导入本机备份：收藏 ${res.counts.collection} 条、心愿单 ${res.counts.wishlist} 条、券包 ${res.counts.wallet} 张，都合并进去了，原来的数据还在。`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入本机备份失败');
    } finally {
      setBackupBusy(null);
    }
  };

  const handleAddCustomCoupon = async () => {
    setError('');
    setNotice('');
    const title = couponForm.title.trim();
    if (!title) {
      setError('先写个券的名字。');
      return;
    }
    const threshold = couponForm.threshold.trim() === '' ? 0 : Number(couponForm.threshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 10_000) {
      setError('使用门槛请填 0–10000 元。');
      return;
    }
    const discount = Number(couponForm.discount);
    if (couponForm.discount.trim() === '' || !Number.isFinite(discount) || discount <= 0) {
      setError('优惠金额或折扣没填对。');
      return;
    }
    let amount: number | null = null;
    let percent: number | null = null;
    if (couponForm.discountKind === 'fixed_amount') {
      if (discount > 10_000) {
        setError('优惠金额请填 0–10000 元。');
        return;
      }
      amount = discount;
    } else {
      if (discount >= 100) {
        setError('折扣请填小于 100 的数，比如 85 就是 85 折。');
        return;
      }
      percent = Math.round((100 - discount) * 100) / 100;
    }
    const now = new Date();
    let validTo: string;
    if (couponForm.expiryDate) {
      const parsedExpiry = new Date(`${couponForm.expiryDate}T23:59:59`);
      if (Number.isNaN(parsedExpiry.getTime())) {
        setError('有效期日期不对。');
        return;
      }
      validTo = parsedExpiry.toISOString();
    } else {
      validTo = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    }
    const item: LocalCouponItem = {
      id: newCouponId(),
      type: 'promo_general',
      title,
      discountKind: couponForm.discountKind,
      amount,
      percent,
      maxDiscount: null,
      threshold,
      scope: 'all',
      scopeRefs: [],
      regionCode: null,
      shopId: null,
      validFrom: new Date(now.getTime() - 60_000).toISOString(),
      validTo,
      claimedAt: now.toISOString(),
      status: 'available',
      sourceEntry: 'coupon_center',
      stackable: couponForm.stackable,
      requiresVerify: false,
    };
    const ok = await saveWalletItems([...(wallet?.items ?? []), item]);
    if (!ok) return;
    setCouponForm(emptyCouponForm());
    setNotice('已把这张券记进本机券包（只保存在本机）。');
  };

  const handleCopyDesktopCommand = async () => {
    const command = 'pnpm desktop -- --sync --open';
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = command;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
      setCopyHint('copied');
      window.setTimeout(() => setCopyHint((current) => (current === 'copied' ? '' : current)), 2500);
    } catch {
      setCopyHint('failed');
    }
  };

  const requestNotificationPermission = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setError('这个浏览器不支持桌面通知。');
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      setNotificationPermission(permission);
      setNotice(
        permission === 'granted'
          ? '浏览器通知已打开，心愿单到了目标价会提醒你。'
          : '浏览器通知还没开，之后可以在浏览器的网站设置里允许。',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '申请通知权限失败');
    }
  };

  const runAlertCheck = useCallback(
    async (options?: { silent?: boolean; force?: boolean }) => {
      if (!localHost || !token || checkingAlertsRef.current) return;
      checkingAlertsRef.current = true;
      setCheckingAlerts(true);
      try {
        const result = await localFetch<AlertCheckResponse>('/api/local/alerts/check', {
          method: 'POST',
          body: JSON.stringify(options?.force ? { force: true } : {}),
        });
        if (result.halted) {
          const refreshedHalted = await localFetch<{ items: LocalWishlistRow[] }>('/api/local/wishlist');
          setWishlist(refreshedHalted.items);
          await refreshStatus();
          if (!options?.silent) {
            setNotice(
              '拼多多弹出安全验证，自动查价已暂停。请先在桌面端手动完成验证，之后会继续查价。',
            );
          }
          return;
        }
        let notified = 0;
        const canNotify =
          typeof window !== 'undefined' &&
          'Notification' in window &&
          Notification.permission === 'granted' &&
          alertConfig?.desktopNotifications === true;
        if (canNotify && result.newlyTriggered.length > 0) {
          for (const hit of result.newlyTriggered) {
            try {
              new Notification(`CardRadar 到价提醒：${hit.titleZh}`, {
                body: `现在 ${formatYuan(hit.currentBest ?? hit.personalizedPrice)}，目标 ${formatYuan(hit.targetPrice)}`,
                tag: `cardradar-wish-${hit.slug}`,
              });
              notified += 1;
            } catch {
              // 某些浏览器在构造函数阶段抛错时保持其余提醒继续。
            }
          }
        }
        const refreshed = await localFetch<{ items: LocalWishlistRow[] }>('/api/local/wishlist');
        setWishlist(refreshed.items);
        await refreshStatus();

        const parts: string[] = [];
        if (result.newlyTriggered.length > 0) {
          parts.push(`这次有 ${result.newlyTriggered.length} 条心愿单到了目标价`);
        } else if (result.hits.length > 0) {
          parts.push(`现在有 ${result.hits.length} 条到了目标价，没有新的提醒`);
        } else {
          parts.push('这次查价没碰到目标价');
        }
        if (notified > 0) parts.push(`发了 ${notified} 条浏览器通知`);
        if (result.newlyTriggered.length > 0 && alertConfig?.desktopNotifications && notified === 0) {
          parts.push('浏览器通知没开');
        }
        if (result.webhookSent) parts.push('推送已发出');
        if (result.webhookError) parts.push(`推送失败：${result.webhookError}`);
        if (!options?.silent || result.newlyTriggered.length > 0) setNotice(parts.join('；'));
      } catch (err) {
        if (!options?.silent) setError(err instanceof Error ? err.message : '查价提醒失败');
      } finally {
        checkingAlertsRef.current = false;
        setCheckingAlerts(false);
      }
    },
    [alertConfig, localFetch, localHost, refreshStatus, token],
  );

  // 工作台打开且页面可见时，按本机配置的间隔自动查价；卸载时清理定时器。
  useEffect(() => {
    if (!localHost || !token || !alertConfig) return undefined;
    const minutes = Math.min(1440, Math.max(5, Math.floor(alertConfig.checkIntervalMinutes || 30)));
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void runAlertCheck({ silent: true });
    }, minutes * 60_000);
    return () => window.clearInterval(timer);
  }, [alertConfig, localHost, runAlertCheck, token]);

  const handleSaveAlertConfig = async () => {
    if (!alertDraft) return;
    const minutes = Number(alertDraft.checkIntervalMinutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) {
      setError('自动查价间隔请填 5–1440 之间的整数分钟。');
      return;
    }
    const webhookUrl = alertDraft.webhookUrl?.trim() ?? '';
    if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) {
      setError('推送地址需要以 http:// 或 https:// 开头。');
      return;
    }
    setSavingAlertConfig(true);
    setError('');
    setNotice('');
    try {
      const next = await localFetch<AlertConfig>('/api/local/alerts/config', {
        method: 'PUT',
        body: JSON.stringify({
          desktopNotifications: alertDraft.desktopNotifications,
          checkIntervalMinutes: minutes,
          webhookUrl: webhookUrl || null,
          webhookFormat: alertDraft.webhookFormat,
          anonymousShareOptIn: alertDraft.anonymousShareOptIn,
        }),
      });
      setAlertConfig(next);
      setAlertDraft(next);
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              alertsConfig: {
                desktopNotifications: next.desktopNotifications,
                checkIntervalMinutes: next.checkIntervalMinutes,
                webhookFormat: next.webhookFormat,
                hasWebhook: Boolean(next.webhookUrl),
                anonymousShareOptIn: next.anonymousShareOptIn,
                anonymousShareCount: next.anonymousShareCount,
              },
            }
          : prev,
      );
      setNotice('提醒设置已保存到本机。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存提醒设置失败');
    } finally {
      setSavingAlertConfig(false);
    }
  };

  const handleTestWebhook = async () => {
    if (!alertDraft) return;
    const webhookUrl = alertDraft.webhookUrl?.trim() ?? '';
    if (!webhookUrl) {
      setError('先填推送地址，再发测试。');
      return;
    }
    if (!/^https?:\/\//i.test(webhookUrl)) {
      setError('推送地址需要以 http:// 或 https:// 开头。');
      return;
    }
    setTestingWebhook(true);
    setError('');
    setNotice('');
    try {
      const res = await localFetch<AlertTestResponse>('/api/local/alerts/test', {
        method: 'POST',
        body: JSON.stringify({ webhookUrl, webhookFormat: alertDraft.webhookFormat }),
      });
      if (res.ok) setNotice('测试推送发出去了。');
      else setError(`测试推送失败：${res.error ?? '服务返回异常'}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送测试推送失败');
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = TAB_ORDER.indexOf(tab);
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = TAB_ORDER[(index + delta + TAB_ORDER.length) % TAB_ORDER.length] ?? 'wallet';
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  const summary = collection?.summary;
  const collectionItems = collection?.items ?? [];
  const statusLoading = status === null && !error;
  const needVerify = Boolean(
    status?.halted ||
      status?.sessionState === 'NEED_VERIFY' ||
      status?.session?.state === 'NEED_VERIFY',
  );
  const notificationPermissionLabel =
    notificationPermission === 'unsupported'
      ? '当前环境不支持'
      : notificationPermission === 'granted'
        ? '已授权'
        : notificationPermission === 'denied'
          ? '已被浏览器拒绝'
          : '尚未授权';
  const updateLatest = updateState?.latest ?? null;
  const updatePhase = updateState?.phase ?? 'idle';
  const updateRunning = UPDATE_RUNNING_PHASES.includes(updatePhase);
  const updateLatestVersion = updateLatest?.version ?? '';
  const updateReleaseUrl = updateLatest?.releaseUrl ?? '';
  const updateManual = (updateState?.mode ?? 'manual') === 'manual';
  const updateProgress = updateState?.progressPercent ?? null;
  // 命中国内镜像的标记跟着发布清单走：任一平台产物配了镜像地址就算。
  const updateMirrored = Boolean(updateLatest?.assets?.some((asset) => Boolean(asset.mirrorUrl)));
  const updateAttention = Boolean(
    updateState &&
      ((updateState.updateAvailable &&
        updateLatestVersion &&
        updateLatestVersion !== (updateState.dismissedVersion ?? '')) ||
        updateRunning ||
        updatePhase === 'error'),
  );
  const showUpdateBanner = Boolean(updateState && (updateAttention || updateDoneVersion));

  const pddSessionState: QrSessionState =
    qrSession?.state ?? (status?.session.state as QrSessionState | undefined) ?? 'IDLE';
  const pddAccountLabel = qrSession?.accountLabel ?? status?.session.accountLabel ?? null;
  const pddLoggedIn = pddSessionState === 'LOGGED_IN';
  const pddNeedVerify = pddSessionState === 'NEED_VERIFY';
  // 点了「生成二维码」后 qrSession 会盖掉本机会话状态；账号其实还登着就仍按已登录算，
  // 免得右侧领券控制台因为一张待扫的码被误判成未登录。
  const pddHasAccount = pddLoggedIn || status?.session?.state === 'LOGGED_IN';
  const qrImage = qrSession?.qrImage ?? '';
  const qrShowImage = qrImage.startsWith('data:image/');
  const accountInitial = (pddAccountLabel ?? '拼').trim().slice(0, 1) || '拼';
  const pddTone: 'is-ok' | 'is-warn' | 'is-idle' = pddNeedVerify
    ? 'is-warn'
    : pddLoggedIn
      ? 'is-ok'
      : 'is-idle';
  const pddStatusText = pddNeedVerify
    ? '需安全验证'
    : pddLoggedIn
      ? `已登录${pddAccountLabel ? `（${pddAccountLabel}）` : ''}`
      : '待扫码登录';

  const walletItems = sortWalletItems(wallet?.items ?? []);
  const usableCouponCount = walletItems.filter(isUsableCoupon).length;
  const hitsCount = status?.alertHitsCount ?? wishlist.filter((item) => item.hitTarget).length;
  const ownedCount = summary?.totalOwned ?? status?.collectionCount ?? 0;
  const quotaLimit = claimDailyLimit && claimDailyLimit > 0 ? claimDailyLimit : 6;
  const quotaRemaining = claimRemainingQuota ?? quotaLimit;
  const quotaClaimed = Math.max(0, Math.min(quotaLimit, quotaLimit - quotaRemaining));
  const quotaPercent = Math.round((quotaClaimed / quotaLimit) * 100);
  const quotaExhausted = quotaRemaining <= 0;
  const lastSyncLabel = status?.syncMeta?.lastSyncedAt
    ? relativeTime(status.syncMeta.lastSyncedAt)
    : '尚未同步';
  const addPresetCoupon = (kind: CouponPresetKind) =>
    void saveWalletItems([...(wallet?.items ?? []), presetCoupon(kind)]);

  if (!localHost) {
    return (
      <div className="workbench-page">
        <div className="workbench-cloud-notice wb-landing">
          <span className="section-kicker">
            <HardDrive size={14} /> 开源桌面端
          </span>
          <h1>本地工作台</h1>
          <div className="wb-landing-split">
            <div className="wb-landing-lead">
              <p className="wb-landing-lede">
                扫码领券、盯降价、记收藏账本，全部在你自己的电脑上跑，不经过云端。
              </p>
              <ul className="wb-landing-list">
                <li>
                  <Ticket size={17} aria-hidden="true" />
                  <div>
                    <strong>拼多多扫码自动领免费券</strong>
                    <p>
                      用本机浏览器无头扫码登录，串行低频领取百亿补贴与公开免费券，落进个人券包，顺手算出「我的到手参考价」。
                      不下单、不支付、不动积分，遇到验证立刻停手。
                    </p>
                  </div>
                </li>
                <li>
                  <BellRing size={17} aria-hidden="true" />
                  <div>
                    <strong>心愿单降价提醒与推送</strong>
                    <p>
                      设好目标价，后台定时盯报价；跌破就弹桌面通知，也能推到 Bark、飞书、钉钉或自定义推送地址。
                    </p>
                  </div>
                </li>
              </ul>
              <p className="wb-landing-privacy">
                收藏柜用本机 SQLite 记账：购入价、渠道、版本都落在本地，算二手回血、通关净花费、生成卡带战报图也不上传。本地服务只监听{' '}
                <code>127.0.0.1</code>，拼多多登录信息、券包与本地价格库<strong>只留在本机</strong>，公开网页不保存任何账号数据。
              </p>
            </div>
            <aside className="wb-landing-side">
              <a
                href="https://github.com/alei37/cardradar-client/releases/latest"
                target="_blank"
                rel="noreferrer noopener"
                className="button button-primary wb-landing-cta"
              >
                <Download size={16} /> 下载安装程序
              </a>
              <p className="wb-landing-platform">
                Windows <code>.exe</code> · Linux <code>.deb</code> · macOS <code>.dmg</code>
              </p>
              <p className="wb-landing-platform is-muted">
                安装包由 GitHub Releases 提供，自带运行时，不用配环境。
              </p>
              <div className="wb-landing-cmd">
                <code>pnpm desktop -- --sync --open</code>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => void handleCopyDesktopCommand()}
                  aria-label="复制源码启动命令"
                  title="复制源码启动命令"
                >
                  <Copy size={16} />
                </button>
              </div>
              <p className="wb-landing-cmd-hint" role={copyHint === 'failed' ? 'alert' : 'status'}>
                {copyHint === 'copied'
                  ? '已复制启动命令'
                  : copyHint === 'failed'
                    ? '复制失败，请手动选中上面那条命令复制。'
                    : '想从源码跑的人用这条命令。'}
              </p>
              <p className="wb-landing-links">
                <Link to="/coupon-guide">领券指南</Link>
                <span className="wb-dot-sep" aria-hidden="true">
                  ·
                </span>
                <Link to="/catalog">全部卡带</Link>
                <span className="wb-dot-sep" aria-hidden="true">
                  ·
                </span>
                <a href="https://github.com/alei37/cardradar-client" target="_blank" rel="noreferrer noopener">
                  开源源码
                </a>
              </p>
            </aside>
          </div>
        </div>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="workbench-page">
        <div className="workbench-cloud-notice wb-landing wb-unlock">
          <span className="wb-unlock-icon" aria-hidden="true">
            <Lock size={24} />
          </span>
          <span className="section-kicker">
            <Lock size={14} /> 本机解锁
          </span>
          <h1>输入本机一次性解锁码</h1>
          <p>
            用 <code>pnpm desktop</code> 启动后，打开终端里打印的完整链接，或者把一次性解锁码粘到下面：
          </p>
          {authMessage && (
            <div className="workbench-banner is-err" role="alert">
              <AlertTriangle size={16} /> {authMessage}
            </div>
          )}
          <div className="workbench-token-form">
            <label htmlFor="wb-token-input" className="wb-sr-only">
              本机一次性解锁码
            </label>
            <input
              id="wb-token-input"
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="粘贴启动时打印的解锁码"
              aria-label="本机一次性解锁码"
              autoComplete="off"
            />
            <button
              type="button"
              className="button button-primary"
              onClick={() => {
                const cleaned = tokenInput.trim();
                if (!cleaned) return;
                sessionStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
                setToken(cleaned);
                setTokenInput('');
                setAuthMessage('');
              }}
            >
              解锁本地工作台
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="workbench-page">
      <header className="wb-hero-bar">
        <div className="wb-hero-main">
          <div className="wb-hero-badges">
            <span className="wb-conn">
              <i aria-hidden="true" />
              本机 127.0.0.1 运行中
            </span>
            {updateState && (
              <span
                className={cx('wb-version-chip', updateAttention && 'has-update')}
                title="当前客户端版本"
              >
                {formatVersion(updateState.currentVersion)}
              </span>
            )}
          </div>
          <h1 className="wb-hero-title">CardRadar 桌面工作台</h1>
          <p className="wb-hero-sub">
            <span className={cx('wb-hero-state', pddTone)}>{pddStatusText}</span>
            <span className="wb-dot-sep" aria-hidden="true">
              ·
            </span>
            <span>报价{lastSyncLabel}</span>
            <span className="wb-dot-sep" aria-hidden="true">
              ·
            </span>
            <span>登录信息与券包只留本机</span>
          </p>
        </div>
        <div className="wb-hero-actions">
          <button
            type="button"
            className="button button-primary"
            disabled={syncing}
            onClick={() => void handleSyncCloud()}
          >
            <RefreshCw size={16} className={cx(syncing && 'spin')} />
            {syncing ? '正在同步最新报价…' : '同步最新报价'}
          </button>
          <div className="wb-hero-actions-row">
            <input
              ref={backupInputRef}
              type="file"
              accept="application/json,.json"
              className="wb-sr-only"
              aria-label="选择本机备份文件"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void handleImportBackupFile(file);
              }}
            />
            <button
              type="button"
              className="button button-ghost"
              disabled={updateChecking}
              onClick={() => void handleCheckUpdate()}
            >
              <RefreshCw size={16} className={cx(updateChecking && 'spin')} />
              {updateChecking ? '正在检查…' : '检查更新'}
            </button>
            <button
              type="button"
              className="button button-ghost"
              disabled={backupBusy !== null}
              onClick={() => backupInputRef.current?.click()}
            >
              <Upload size={16} /> {backupBusy === 'import' ? '正在导入…' : '导入备份'}
            </button>
            <button
              type="button"
              className="button button-ghost"
              disabled={backupBusy !== null}
              onClick={() => void handleExportBackup()}
            >
              <Download size={16} /> {backupBusy === 'export' ? '正在导出…' : '导出备份'}
            </button>
          </div>
        </div>
      </header>

      {updateHint && !showUpdateBanner && (
        <div
          className={cx('workbench-banner', updateHintFailed ? 'is-err' : 'is-ok')}
          role="status"
        >
          {updateHint}
        </div>
      )}

      {showUpdateBanner && updateState && (
        <section
          className={cx(
            'wb-update-banner',
            updateDoneVersion && 'is-ok',
            !updateDoneVersion && updatePhase === 'error' && 'is-err',
          )}
          aria-label="客户端更新"
        >
          <div className="wb-update-head">
            <span className="wb-update-icon" aria-hidden="true">
              {updateDoneVersion ? (
                <CheckCircle2 size={18} />
              ) : updatePhase === 'error' ? (
                <AlertTriangle size={18} />
              ) : (
                <Download size={18} />
              )}
            </span>
            <div className="wb-update-title">
              <strong>
                {updateDoneVersion
                  ? `已更新到 ${formatVersion(updateDoneVersion)}`
                  : updateLatestVersion
                    ? `发现新版本 ${formatVersion(updateLatestVersion)}`
                    : '客户端更新'}
              </strong>
              <span>
                当前版本 {formatVersion(updateState.currentVersion)}
                {updateLatest?.publishedAt
                  ? ` · 发布于 ${updateLatest.publishedAt.slice(0, 10)}`
                  : ''}
                {updateManual ? ' · 手动安装版，需要自己下载覆盖' : ''}
              </span>
            </div>
            {updateMirrored && !updateDoneVersion && (
              <span className="wb-update-mirror">国内镜像加速</span>
            )}
          </div>

          {updateLatest?.notes && updateLatest.notes.length > 0 && !updateDoneVersion && (
            <ul className="wb-update-notes">
              {updateLatest.notes.map((note, index) => (
                <li key={`${index}-${note}`}>{note}</li>
              ))}
            </ul>
          )}

          {updateDoneVersion && (
            <p className="wb-update-hint" role="status">
              新版本已经跑起来了，页面马上自动刷新。
            </p>
          )}

          {!updateDoneVersion && updateRunning && (
            <div className="wb-update-steps-row">
              <ol className="wb-update-steps" aria-label="更新进度">
                {UPDATE_STEP_LABELS.map((step, index) => {
                  const activeStep = updateStepIndex(updatePhase);
                  const done = activeStep >= 0 && index < activeStep;
                  const active =
                    activeStep >= 0 && index === activeStep && updatePhase !== 'ready_restart';
                  return (
                    <li
                      key={step.phase}
                      className={cx(done && 'is-done', active && 'is-active')}
                      aria-current={active ? 'step' : undefined}
                    >
                      {step.label}
                    </li>
                  );
                })}
              </ol>
              {updateProgress !== null && (
                <div className="wb-update-progress" aria-hidden="true">
                  <i style={{ width: `${Math.max(0, Math.min(100, updateProgress))}%` }} />
                </div>
              )}
              <p className="wb-update-hint" role="status">
                {updatePollStalled
                  ? '重启比平时久一点。可以先刷新页面重新解锁，新版本应该已经在跑了。'
                  : UPDATE_PHASE_LABELS[updatePhase]}
              </p>
            </div>
          )}

          {!updateDoneVersion && !updateRunning && updatePhase === 'error' && (
            <div className="wb-update-error" role="alert">
              <AlertTriangle size={15} />
              <span>{describeUpdateError(updateState)}</span>
            </div>
          )}

          {updateHint && (
            <p className={cx('wb-update-hint', updateHintFailed && 'is-err')} role="alert">
              {updateHint}
            </p>
          )}

          {!updateDoneVersion && (
            <div className="wb-update-actions">
              {updateManual ? (
                updateReleaseUrl ? (
                  <a
                    className="button button-primary"
                    href={updateReleaseUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    <Download size={16} /> 前往发布页下载
                  </a>
                ) : null
              ) : updateLatestVersion && (updateState.updateAvailable || updateRunning) ? (
                <button
                  type="button"
                  className="button button-primary"
                  disabled={updateApplying || updatePhase === 'restarting'}
                  onClick={() => void handleApplyUpdate()}
                >
                  <Download size={16} />
                  {updatePhase === 'restarting'
                    ? '正在重启…'
                    : updateApplying
                      ? '正在准备…'
                      : updatePhase === 'error'
                        ? '重试'
                        : '立即更新并重启'}
                </button>
              ) : null}
              {updatePhase === 'error' && updateState.rollbackAvailable && (
                <button
                  type="button"
                  className="button button-ghost"
                  disabled={updateRollingBack}
                  title={
                    updateState.previousVersion
                      ? `上一版是 ${formatVersion(updateState.previousVersion)}`
                      : undefined
                  }
                  onClick={() => void handleRollbackUpdate()}
                >
                  {updateRollingBack ? '正在回滚…' : '回滚到上一版'}
                </button>
              )}
              {updatePhase === 'error' &&
                (updateManual || !updateLatestVersion || !updateState.updateAvailable) && (
                  <button
                    type="button"
                    className="button button-ghost"
                    disabled={updateChecking}
                    onClick={() => void handleCheckUpdate()}
                  >
                    <RefreshCw size={16} className={cx(updateChecking && 'spin')} /> 重新检查
                  </button>
                )}
              <button
                type="button"
                className="button button-ghost"
                disabled={updateDismissing || updateRunning}
                onClick={() => void handleDismissUpdate()}
              >
                {updateDismissing ? '正在收起…' : '稍后提醒'}
              </button>
              {updateReleaseUrl && !updateManual && (
                <a
                  className="button button-ghost"
                  href={updateReleaseUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  查看更新详情
                </a>
              )}
            </div>
          )}
        </section>
      )}

      {notice && (
        <div className="workbench-banner is-ok" role="status">
          <CheckCircle2 size={15} /> {notice}
        </div>
      )}
      {error && (
        <div className="workbench-banner is-err" role="alert">
          <AlertTriangle size={15} /> {error}
        </div>
      )}
      {needVerify && (
        <div className="workbench-banner is-err" role="alert">
          <AlertTriangle size={16} /> 拼多多弹出安全验证，自动查价已暂停。手动完成验证后会继续；这期间不会发提醒，也不会拿公开价凑数。
        </div>
      )}

      <section className="wb-overview-grid" aria-label="工作台状态概览">
        <button
          type="button"
          className={cx('wb-meter', pddTone === 'is-warn' && 'is-warn')}
          onClick={() => setTab('wallet')}
        >
          <span className="wb-meter-top">
            <span className="wb-meter-label">
              <Ticket size={15} /> 拼多多领券
            </span>
            <i
              className={cx(
                'wb-meter-dot',
                pddTone === 'is-ok' && 'is-ok',
                pddTone === 'is-warn' && 'is-warn',
              )}
              aria-hidden="true"
            />
          </span>
          <strong className="wb-meter-value">{statusLoading ? '正在读取…' : pddStatusText}</strong>
          <span className="wb-meter-sub">
            {statusLoading ? '本机状态读取中' : `今日剩余 ${quotaRemaining} / ${quotaLimit} 次`}
          </span>
          <ChevronRight size={15} className="wb-meter-go" aria-hidden="true" />
        </button>

        <button
          type="button"
          className={cx('wb-meter', hitsCount > 0 && 'is-hit')}
          onClick={() => setTab('sentinel')}
        >
          <span className="wb-meter-top">
            <span className="wb-meter-label">
              <Target size={15} /> 心愿单命中
            </span>
            {hitsCount > 0 ? <span className="wb-meter-flag">有降价</span> : null}
          </span>
          <strong className="wb-meter-value">
            {statusLoading ? '正在读取…' : `${hitsCount} 款`}
          </strong>
          <span className="wb-meter-sub">共监控 {wishlist.length} 款卡带</span>
          <ChevronRight size={15} className="wb-meter-go" aria-hidden="true" />
        </button>

        <button type="button" className="wb-meter" onClick={() => setTab('wallet')}>
          <span className="wb-meter-top">
            <span className="wb-meter-label">
              <Wallet size={15} /> 我的可用券
            </span>
          </span>
          <strong className="wb-meter-value">
            {statusLoading ? '正在读取…' : `${usableCouponCount} 张`}
          </strong>
          <span className="wb-meter-sub">自动参与到手价试算</span>
          <ChevronRight size={15} className="wb-meter-go" aria-hidden="true" />
        </button>

        <button type="button" className="wb-meter" onClick={() => setTab('cabinet')}>
          <span className="wb-meter-top">
            <span className="wb-meter-label">
              <Database size={15} /> 本地价格库
            </span>
          </span>
          <strong className="wb-meter-value">
            {statusLoading ? '正在读取…' : `${status?.stats.games ?? 0} 款卡带`}
          </strong>
          <span className="wb-meter-sub">
            {status?.stats.observations ?? 0} 条报价 · 收藏 {ownedCount} 张
          </span>
          <ChevronRight size={15} className="wb-meter-go" aria-hidden="true" />
        </button>
      </section>

      <div className="wb-tabs" role="tablist" aria-label="本地工作台功能">
        <button
          type="button"
          id="wb-tab-wallet"
          ref={(node) => {
            tabRefs.current.wallet = node;
          }}
          role="tab"
          aria-selected={tab === 'wallet'}
          aria-controls="wb-panel-wallet"
          tabIndex={tab === 'wallet' ? 0 : -1}
          className={cx('wb-tab', tab === 'wallet' && 'is-active')}
          onClick={() => setTab('wallet')}
          onKeyDown={handleTabKeyDown}
        >
          <Ticket size={16} /> 自动领券与券包
          <span className="wb-tab-count">{statusLoading ? '—' : usableCouponCount}</span>
        </button>
        <button
          type="button"
          id="wb-tab-sentinel"
          ref={(node) => {
            tabRefs.current.sentinel = node;
          }}
          role="tab"
          aria-selected={tab === 'sentinel'}
          aria-controls="wb-panel-sentinel"
          tabIndex={tab === 'sentinel' ? 0 : -1}
          className={cx('wb-tab', tab === 'sentinel' && 'is-active')}
          onClick={() => setTab('sentinel')}
          onKeyDown={handleTabKeyDown}
        >
          <BellRing size={16} /> 心愿单降价提醒
          <span className={cx('wb-tab-count', hitsCount > 0 && 'is-alert')}>
            {statusLoading ? '—' : wishlist.length}
          </span>
        </button>
        <button
          type="button"
          id="wb-tab-cabinet"
          ref={(node) => {
            tabRefs.current.cabinet = node;
          }}
          role="tab"
          aria-selected={tab === 'cabinet'}
          aria-controls="wb-panel-cabinet"
          tabIndex={tab === 'cabinet' ? 0 : -1}
          className={cx('wb-tab', tab === 'cabinet' && 'is-active')}
          onClick={() => setTab('cabinet')}
          onKeyDown={handleTabKeyDown}
        >
          <Boxes size={16} /> 卡带收藏与回血
          <span className="wb-tab-count">{statusLoading ? '—' : ownedCount}</span>
        </button>
      </div>

      {tab === 'wallet' && (
        <div
          className="wb-tabpanel"
          id="wb-panel-wallet"
          role="tabpanel"
          aria-labelledby="wb-tab-wallet"
        >
          <div className="wb-pdd-console">
            <section className="wb-card wb-account-card">
              <div className="wb-card-head">
                <h2>
                  <Lock size={17} /> 拼多多账号与扫码
                </h2>
                <span className={cx('wb-chip', pddTone)}>{pddStatusText}</span>
              </div>

              {pddNeedVerify ? (
                <div className="wb-verify-block" role="alert">
                  <AlertTriangle size={18} />
                  <div>
                    <strong>拼多多弹出安全验证，已自动停手。</strong>
                    <p>请先在拼多多里手动完成验证，再回来点下面的按钮继续。</p>
                  </div>
                </div>
              ) : null}

              {pddNeedVerify ? (
                <div className="wb-btn-row">
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={qrBusy}
                    onClick={() => void handleResumeVerify()}
                  >
                    {qrBusy ? '正在恢复…' : '我已验证，继续'}
                  </button>
                </div>
              ) : pddLoggedIn ? (
                <>
                  <div className="wb-account-row">
                    <span className="wb-avatar" aria-hidden="true">
                      {accountInitial}
                    </span>
                    <div className="wb-account-id">
                      <span className="wb-live">
                        <i aria-hidden="true" /> 已连接本机浏览器
                      </span>
                      <strong>{pddAccountLabel ?? '本机账号'}</strong>
                    </div>
                  </div>
                  <div className="wb-account-actions">
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={pddSyncBusy}
                      onClick={() => void handleSyncPddWallet()}
                    >
                      <RefreshCw size={16} className={cx(pddSyncBusy && 'spin')} />
                      {pddSyncBusy ? '正在同步券包…' : '同步我的券包'}
                    </button>
                    <button
                      type="button"
                      className="button button-ghost"
                      disabled={qrBusy}
                      onClick={() => void handleLogoutPdd()}
                    >
                      退出登录
                    </button>
                  </div>
                  <p className="wb-note">
                    点「同步我的券包」会把拼多多里现在能用的券拉到本机；右侧领券后也会自动回写，下面的到手参考价会跟着重新算。
                  </p>
                </>
              ) : pddSessionState === 'QR_READY' || pddSessionState === 'SCANNING' ? (
                <div className="wb-qr-block">
                  <div className="wb-qr-stage">
                    <span className="wb-qr-corner tl" aria-hidden="true" />
                    <span className="wb-qr-corner tr" aria-hidden="true" />
                    <span className="wb-qr-corner bl" aria-hidden="true" />
                    <span className="wb-qr-corner br" aria-hidden="true" />
                    {qrShowImage ? (
                      <img src={qrImage} alt="拼多多登录二维码" />
                    ) : (
                      <span className="wb-qr-missing">二维码还没出来，点下面刷新再试一次。</span>
                    )}
                  </div>
                  <span className="wb-qr-count">
                    <Clock size={13} /> 还有{' '}
                    <QrCountdown
                      expiresAt={qrSession?.expiresAt ?? ''}
                      active={pddSessionState === 'QR_READY' || pddSessionState === 'SCANNING'}
                    />{' '}
                    秒过期
                  </span>
                  <strong className="wb-qr-title">
                    {pddSessionState === 'SCANNING'
                      ? '已经扫到了，请在手机上点确认登录'
                      : '打开拼多多 App 扫一扫'}
                  </strong>
                  {qrSession?.message ? <p className="wb-note">{qrSession.message}</p> : null}
                  <div className="wb-btn-row">
                    <button
                      type="button"
                      className="button button-secondary"
                      disabled={qrBusy}
                      onClick={() => void handleStartQr()}
                    >
                      <RefreshCw size={16} className={cx(qrBusy && 'spin')} />
                      {qrBusy ? '正在刷新…' : '刷新二维码'}
                    </button>
                  </div>
                  <p className="wb-note">扫码只在你这台电脑上完成，登录态不会上传到任何服务器。</p>
                </div>
              ) : (
                <div className="wb-login-empty">
                  <span className="wb-login-icon" aria-hidden="true">
                    <QrCode size={26} />
                  </span>
                  <strong>
                    {pddSessionState === 'EXPIRED' ? '二维码过期了' : '还没登录拼多多'}
                  </strong>
                  <p>
                    {pddSessionState === 'EXPIRED'
                      ? '重新生成一个二维码再扫就行，登录后能直接去领免费券。'
                      : '扫码登录后，能一键去领免费券，也能把账号里现成的券同步进来算到手价。'}
                  </p>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={qrBusy}
                    onClick={() => void handleStartQr()}
                  >
                    <ScanLine size={16} />
                    {qrBusy
                      ? '正在生成…'
                      : pddSessionState === 'EXPIRED'
                        ? '重新生成拼多多登录二维码'
                        : '生成拼多多登录二维码'}
                  </button>
                  <small>登录信息只保存在本机 ~/.cardradar，退出登录就会清掉。</small>
                </div>
              )}

              {qrError ? (
                <p className="wb-inline-error" role="alert">
                  {qrError}
                </p>
              ) : null}
            </section>

            <section className="wb-card wb-claim-console">
              <div className="wb-card-head">
                <h2>
                  <Zap size={17} /> 低频自动领免费券
                </h2>
                <span className="wb-chip">每步随机停顿</span>
              </div>

              <div className={cx('wb-quota', quotaExhausted && 'is-full')}>
                <div className="wb-quota-head">
                  <span>今日领券配额</span>
                  <b>
                    {claimRemainingQuota == null
                      ? '按本机记录'
                      : `已领 ${quotaClaimed} / ${quotaLimit}`}
                  </b>
                </div>
                <div
                  className="wb-quota-track"
                  role="progressbar"
                  aria-label="今日领券配额"
                  aria-valuemin={0}
                  aria-valuemax={quotaLimit}
                  aria-valuenow={quotaClaimed}
                >
                  <i style={{ width: `${quotaPercent}%` }} />
                </div>
                <div className="wb-quota-foot">
                  <span>今天还剩 {quotaRemaining} 次</span>
                  {claimRunning ? <span className="wb-quota-live">还有一轮在跑</span> : null}
                </div>
              </div>

              <div className="wb-claim-entries" role="group" aria-label="选择要去的领券入口">
                {CLAIM_ENTRY_OPTIONS.map((option) => {
                  const on = claimEntries.includes(option.value);
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className={cx('wb-entry', on && 'is-on')}
                      aria-pressed={on}
                      onClick={() =>
                        setClaimEntries((prev) =>
                          on
                            ? prev.filter((entry) => entry !== option.value)
                            : [...prev, option.value],
                        )
                      }
                    >
                      <span className="wb-entry-check" aria-hidden="true">
                        {on ? <Check size={13} /> : null}
                      </span>
                      <span className="wb-entry-text">
                        <strong>{option.label}</strong>
                        <small>{CLAIM_ENTRY_HINTS[option.value]}</small>
                      </span>
                    </button>
                  );
                })}
              </div>

              <p className="wb-claim-rule">
                只点免费领券按钮：不兑换积分、不下单支付、每步随机间隔几秒，遇到验证立刻停手。
              </p>

              {claimHalted ? (
                <p className="wb-claim-warn">拼多多那边还在验证，先去验证完再继续。</p>
              ) : null}
              {claimError ? (
                <p className="wb-inline-error" role="alert">
                  {claimError}
                </p>
              ) : null}

              <div className="wb-claim-run">
                <button
                  type="button"
                  className="button button-primary wb-claim-run-btn"
                  disabled={
                    claimBusy ||
                    claimHalted ||
                    claimEntries.length === 0 ||
                    claimRemainingQuota === 0 ||
                    !pddHasAccount
                  }
                  onClick={() => void handleRunClaim()}
                >
                  <Zap size={16} /> {claimBusy ? '正在领券…' : '一键开始领免费券'}
                </button>
                <span className="wb-claim-progress" aria-live="polite">
                  {claimBusy
                    ? claimMessage || '正在按顺序去领券，每步会隔几秒，先别关页面……'
                    : claimMessage}
                </span>
              </div>

              {!pddHasAccount ? (
                <p className="wb-preview-note">
                  先在左侧扫码登录，登录后这里就能一键领券；下面的入口可以先选好，登录后直接开领。
                </p>
              ) : null}

              <div className="wb-timeline-block">
                <div className="wb-block-head">
                  <h3>
                    <Clock size={15} /> 今日领券记录
                  </h3>
                  <span className="wb-head-note">
                    {claimRemainingQuota != null
                      ? `今天还剩 ${claimRemainingQuota} 次`
                      : '今天还没开始领'}
                    {claimRunning ? ' · 还有一轮在跑' : ''}
                  </span>
                </div>
                {claimHistory.length > 0 ? (
                  <ol className="wb-timeline">
                    {claimHistory.map((item, index) => (
                      <li key={`${item.taskId}-${item.finishedAt}-${index}`}>
                        <span className={cx('wb-claim-status', `is-${item.status}`)}>
                          {CLAIM_RESULT_LABELS[item.status] ?? '有结果了'}
                        </span>
                        <div>
                          <strong>{item.coupon?.title ?? item.message}</strong>
                          <small>
                            {item.coupon ? `${item.message} · ` : ''}
                            {formatClock(item.finishedAt)}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="wb-empty">
                    今天还没领过。点上面的「一键开始领免费券」试试，有结果会按时间记在这里。
                  </p>
                )}
              </div>
            </section>
          </div>

          <div className="workbench-grid">
            <section className="wb-card wb-wallet-card">
              <div className="wb-card-head">
                <h2>
                  <Wallet size={17} /> 我的券包
                  <span className="wb-count">
                    {usableCouponCount}/{wallet?.items.length ?? 0}
                  </span>
                </h2>
                <span className="wb-head-note">只存本机，不上传</span>
              </div>

              <div className="wb-preset-row" aria-label="快捷添加常用券">
                {COUPON_PRESETS.map((preset) => (
                  <button
                    key={preset.kind}
                    type="button"
                    className="wb-preset-chip"
                    onClick={() => addPresetCoupon(preset.kind)}
                  >
                    <Plus size={12} /> {preset.label}
                  </button>
                ))}
              </div>

              {walletItems.length > 0 ? (
                <ul className="wb-ticket-list">
                  {walletItems.map((item) => {
                    const expired =
                      item.status === 'available' && Date.parse(item.validTo) < Date.now();
                    const stateLabel =
                      item.status !== 'available'
                        ? COUPON_STATUS_LABELS[item.status]
                        : expired
                          ? '已过期'
                          : '可用';
                    const off = stateLabel !== '可用';
                    return (
                      <li
                        key={item.id}
                        className={cx(
                          'wb-ticket',
                          item.type !== 'platform_subsidy' && 'is-amber',
                          off && 'is-expired',
                        )}
                      >
                        <div className="wb-ticket-stub">
                          <strong>{couponFaceValue(item)}</strong>
                          <small>{couponThresholdLabel(item)}</small>
                        </div>
                        <div className="wb-ticket-tear" aria-hidden="true" />
                        <div className="wb-ticket-body">
                          <div className="wb-ticket-title">
                            <strong>{item.title}</strong>
                            <span className={cx('wb-ticket-state', off ? 'is-off' : 'is-on')}>
                              {stateLabel}
                            </span>
                          </div>
                          <div className="wb-ticket-meta">
                            <span>{item.stackable ? '可叠加' : '不可叠加'}</span>
                            <span>有效期至 {item.validTo.slice(0, 10)}</span>
                            {item.requiresVerify ? <span>需验证后用</span> : null}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="wb-ticket-del"
                          aria-label={`删除券「${item.title}」`}
                          title="删除这张券"
                          onClick={() =>
                            void saveWalletItems(
                              (wallet?.items ?? []).filter((coupon) => coupon.id !== item.id),
                            )
                          }
                        >
                          <Trash2 size={14} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="wb-empty">
                  券包还是空的。把拼多多里能用的券同步进来，或点上面的快捷按钮加一张，就能算自己的到手参考价。
                </p>
              )}

              <details className="wb-manual-drawer">
                <summary>
                  <Plus size={15} /> 手动录入一张自定义券
                  <ChevronDown size={15} className="wb-drawer-arrow" aria-hidden="true" />
                </summary>
                <form
                  className="wb-manual-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleAddCustomCoupon();
                  }}
                >
                  <div className="wb-form-grid">
                    <label className="wb-field wb-form-wide">
                      <span>券标题</span>
                      <input
                        value={couponForm.title}
                        maxLength={120}
                        onChange={(event) =>
                          setCouponForm((prev) => ({ ...prev, title: event.target.value }))
                        }
                        placeholder="如：百亿补贴满300减50"
                      />
                    </label>
                    <label className="wb-field">
                      <span>券类型</span>
                      <select
                        value={couponForm.discountKind}
                        onChange={(event) =>
                          setCouponForm((prev) => ({
                            ...prev,
                            discountKind: event.target.value as CouponFormState['discountKind'],
                          }))
                        }
                      >
                        <option value="fixed_amount">满减</option>
                        <option value="percent">折扣</option>
                      </select>
                    </label>
                    <label className="wb-field">
                      <span>使用门槛（元）</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        max={10000}
                        step="0.01"
                        value={couponForm.threshold}
                        onChange={(event) =>
                          setCouponForm((prev) => ({ ...prev, threshold: event.target.value }))
                        }
                      />
                    </label>
                    <label className="wb-field">
                      <span>
                        {couponForm.discountKind === 'percent'
                          ? '折扣率（85 = 85折）'
                          : '优惠金额（元）'}
                      </span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        max={couponForm.discountKind === 'percent' ? 100 : 10000}
                        step="0.01"
                        value={couponForm.discount}
                        onChange={(event) =>
                          setCouponForm((prev) => ({ ...prev, discount: event.target.value }))
                        }
                        placeholder={couponForm.discountKind === 'percent' ? '如 85' : '如 50'}
                      />
                    </label>
                    <label className="wb-field">
                      <span>有效期至（选填）</span>
                      <input
                        type="date"
                        value={couponForm.expiryDate}
                        onChange={(event) =>
                          setCouponForm((prev) => ({ ...prev, expiryDate: event.target.value }))
                        }
                      />
                    </label>
                    <label className="wb-check wb-form-wide">
                      <input
                        type="checkbox"
                        checked={couponForm.stackable}
                        onChange={(event) =>
                          setCouponForm((prev) => ({ ...prev, stackable: event.target.checked }))
                        }
                      />
                      <span>
                        <strong>可与其他券叠加</strong>
                        <small>不勾选就当作不能和同类券一起用。</small>
                      </span>
                    </label>
                  </div>
                  <div className="wb-btn-row">
                    <button type="submit" className="button button-primary">
                      <Plus size={15} /> 加到券包
                    </button>
                  </div>
                </form>
              </details>
            </section>

            <section className="wb-card wb-estimate-card">
              <div className="wb-card-head">
                <h2>
                  <CheckCircle2 size={17} /> 试算我的到手参考价
                </h2>
                <Link to="/coupon-guide" className="wb-inline-link">
                  领券指南 <ArrowUpRight size={13} />
                </Link>
              </div>
              <label className="wb-select-row">
                <span>选择卡带</span>
                <select value={selectedSlug} onChange={(e) => setSelectedSlug(e.target.value)}>
                  {sortedGames.map((game) => (
                    <option key={game.slug} value={game.slug}>
                      {game.titleZh}{' '}
                      {game.price?.finalPrice != null
                        ? `(公开 ¥${game.price.finalPrice})`
                        : '(暂无报价)'}
                    </option>
                  ))}
                </select>
              </label>
              {estimate ? (
                <div className="wb-estimate-hero">
                  <div className="wb-estimate-line">
                    <span>公开百亿补贴价</span>
                    <strong>
                      {formatYuan(
                        estimate.publicSummary?.subsidyVerified
                          ? estimate.publicSummary.finalPrice
                          : null,
                      )}
                    </strong>
                  </div>
                  <div className="wb-estimate-main">
                    <span>叠券参考到手价</span>
                    <strong className="wb-estimate-price">
                      {formatYuan(estimate.estimate.estimatedFinalPrice)}
                    </strong>
                    {estimate.estimate.estimatedSavings > 0 && (
                      <span className="wb-save-badge">
                        省 {formatYuan(estimate.estimate.estimatedSavings)}
                      </span>
                    )}
                  </div>
                  {estimate.estimate.applied.length > 0 ? (
                    <ul className="wb-applied">
                      {estimate.estimate.applied.map((applied) => (
                        <li key={applied.couponId}>
                          <span>{applied.reason}</span>
                          <b>-¥{applied.discount}</b>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="wb-empty">
                      {estimate.estimate.blockedReason === 'no_baseline_price'
                        ? '本地还没有这张卡带的百亿补贴价，点右上角「同步最新报价」。'
                        : estimate.estimate.blockedReason === 'wallet_not_synced'
                          ? '先在左边把券加进券包，这里就能算叠券后的到手价。'
                          : estimate.estimate.blockedReason === 'session_need_verify'
                            ? '拼多多弹出安全验证，自动查价和提醒先停了。去桌面端手动完成验证后再试。'
                            : '券包里还没有能用的平台券。'}
                    </p>
                  )}
                  <small className="wb-disclaimer">{estimate.estimate.disclaimer}</small>
                </div>
              ) : (
                <p className="wb-empty">正在按你本机的券包试算…</p>
              )}
            </section>
          </div>
        </div>
      )}

      {tab === 'sentinel' && (
        <div
          className="wb-tabpanel"
          id="wb-panel-sentinel"
          role="tabpanel"
          aria-labelledby="wb-tab-sentinel"
        >
          <section className="wb-card">
            <div className="wb-card-head">
              <h2>
                <Radar size={17} /> 心愿单降价提醒
              </h2>
              <div className="wb-btn-row">
                <button
                  type="button"
                  className="button button-primary"
                  disabled={checkingAlerts}
                  onClick={() => void runAlertCheck()}
                >
                  <RefreshCw size={15} className={cx(checkingAlerts && 'spin')} />
                  {checkingAlerts ? '正在查价…' : '现在查一次'}
                </button>
                <button
                  type="button"
                  className="button button-ghost"
                  disabled={checkingAlerts}
                  onClick={() => void runAlertCheck({ force: true })}
                >
                  <BellRing size={15} /> 重新推一次提醒
                </button>
              </div>
            </div>

            <p className="wb-scheduler">
              <span>
                自动查价：
                <b>
                  {status?.scheduler.enabled
                    ? `每 ${Math.max(1, Math.round(status.scheduler.intervalMs / 60_000))} 分钟一次`
                    : '没开后台定时'}
                </b>
              </span>
              <span>
                上次检查：
                <b>
                  {status?.scheduler.lastCheckedAt
                    ? relativeTime(status.scheduler.lastCheckedAt)
                    : '尚未检查'}
                </b>
              </span>
              <span>
                上次推送：
                <b>
                  {status?.lastDelivery
                    ? `${status.lastDelivery.ok ? '成功' : '失败'}（${relativeTime(status.lastDelivery.at)}）`
                    : '还没有'}
                </b>
              </span>
              {status?.scheduler.lastError ? (
                <span>最近错误：{status.scheduler.lastError}</span>
              ) : null}
              {status?.lastDelivery?.error ? <span>推送错误：{status.lastDelivery.error}</span> : null}
            </p>

            <div className="wb-wish-bar">
              <select
                aria-label="选择心愿单卡带"
                value={wishSlug}
                onChange={(e) => setWishSlug(e.target.value)}
              >
                {sortedGames.map((game) => (
                  <option key={game.slug} value={game.slug}>
                    {game.titleZh}
                  </option>
                ))}
              </select>
              <label className="wb-price-field">
                <span aria-hidden="true">¥</span>
                <input
                  type="number"
                  min="20"
                  max="2000"
                  value={wishTarget}
                  onChange={(e) => setWishTarget(e.target.value)}
                  aria-label="目标价（元）"
                  placeholder="目标价"
                />
              </label>
              <button
                type="button"
                className="button button-primary"
                onClick={() => void handleAddWishlist()}
              >
                <Plus size={15} /> 加入监控
              </button>
            </div>

            {wishlist.length > 0 ? (
              <ul className="wb-wish-cards">
                {wishlist.map((row) => {
                  const gap = wishPriceGap(row);
                  const halted = row.haltedReason === 'session_need_verify';
                  return (
                    <li
                      key={row.slug}
                      className={cx(
                        'wb-wish-item',
                        row.hitTarget && 'is-hit',
                        !row.hitTarget && halted && 'is-halted',
                      )}
                    >
                      <div className="wb-wish-name">
                        <Link to={`/games/${row.slug}`} className="wb-wish-link">
                          <strong>{row.titleZh}</strong>
                          <ArrowUpRight size={13} aria-hidden="true" />
                        </Link>
                        {row.hitTarget ? (
                          <span className="wb-wish-badge is-hit">
                            {gap != null && gap >= 0
                              ? `已达标 · 低于目标 ${formatYuan(gap)}`
                              : '已达标'}
                          </span>
                        ) : halted ? (
                          <span className="wb-wish-badge is-halted">验证暂停</span>
                        ) : (
                          <span className="wb-wish-badge">
                            {gap != null
                              ? `距目标还差 ${formatYuan(Math.abs(gap))}`
                              : '还没有可用报价'}
                          </span>
                        )}
                      </div>
                      <div className="wb-wish-ladder">
                        <div>
                          <span>目标价</span>
                          <b>{formatYuan(row.targetPrice)}</b>
                        </div>
                        <div>
                          <span>公开价</span>
                          <b>{formatYuan(row.publicFinalPrice)}</b>
                        </div>
                        <div className="is-accent">
                          <span>我的到手价</span>
                          <b>{formatYuan(row.personalizedPrice)}</b>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="wb-wish-del"
                        aria-label={`移除心愿单「${row.titleZh}」`}
                        title="移出心愿单"
                        onClick={() => void handleRemoveWishlist(row.slug)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="wb-empty">心愿单还是空的，选张卡带，填个你能接受的价格。</p>
            )}
          </section>

          <section className="wb-card wb-settings-card">
            <div className="wb-card-head">
              <h2>
                <BellRing size={17} /> 提醒与推送
              </h2>
              <span className="wb-head-note">设置只保存在本机 ~/.cardradar/alerts.json</span>
            </div>
            <form
              className="wb-settings-form"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSaveAlertConfig();
              }}
            >
              <div className="wb-settings-grid">
                <div className="wb-settings-col">
                  <h3 className="wb-settings-title">
                    <Bell size={14} /> 桌面通知与检查频率
                  </h3>
                  <label className="wb-check">
                    <input
                      type="checkbox"
                      checked={alertDraft?.desktopNotifications ?? false}
                      onChange={(event) =>
                        setAlertDraft((prev) =>
                          prev ? { ...prev, desktopNotifications: event.target.checked } : prev,
                        )
                      }
                    />
                    <span>
                      <strong>浏览器桌面通知</strong>
                      <small>到了目标价就弹浏览器通知，需要先允许通知。</small>
                    </span>
                  </label>
                  <label className="wb-field">
                    <span>多久查一次（5–1440 分钟）</span>
                    <input
                      type="number"
                      min={5}
                      max={1440}
                      step={1}
                      value={alertDraft?.checkIntervalMinutes ?? 30}
                      onChange={(event) =>
                        setAlertDraft((prev) =>
                          prev
                            ? { ...prev, checkIntervalMinutes: Number(event.target.value) || 5 }
                            : prev,
                        )
                      }
                    />
                  </label>
                  <div className="wb-permission">
                    <span>
                      浏览器通知权限：<b>{notificationPermissionLabel}</b>
                      {notificationPermission === 'denied' && '（需在浏览器站点设置中重新允许）'}
                    </span>
                    {notificationPermission !== 'granted' &&
                      notificationPermission !== 'unsupported' && (
                        <button
                          type="button"
                          className="button button-ghost"
                          onClick={() => void requestNotificationPermission()}
                        >
                          <Bell size={15} /> 授权浏览器通知
                        </button>
                      )}
                  </div>
                </div>

                <div className="wb-settings-col">
                  <h3 className="wb-settings-title">
                    <BellRing size={14} /> 推送地址（Bark / 飞书 / 钉钉）
                  </h3>
                  <label className="wb-field">
                    <span>推送格式</span>
                    <select
                      value={alertDraft?.webhookFormat ?? 'generic'}
                      onChange={(event) =>
                        setAlertDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                webhookFormat: event.target.value as AlertWebhookFormat,
                              }
                            : prev,
                        )
                      }
                    >
                      {WEBHOOK_FORMAT_OPTIONS.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="wb-field">
                    <span>推送地址（选填）</span>
                    <input
                      type="url"
                      inputMode="url"
                      placeholder="https://…（Bark / 飞书 / 钉钉 / 通用格式）"
                      value={alertDraft?.webhookUrl ?? ''}
                      onChange={(event) =>
                        setAlertDraft((prev) =>
                          prev ? { ...prev, webhookUrl: event.target.value } : prev,
                        )
                      }
                    />
                  </label>
                  <div className="wb-btn-row">
                    <button
                      type="button"
                      className="button button-ghost"
                      disabled={!alertDraft || testingWebhook}
                      onClick={() => void handleTestWebhook()}
                    >
                      <BellRing size={15} /> {testingWebhook ? '正在发送测试…' : '发送测试推送'}
                    </button>
                  </div>
                </div>
              </div>

              <p className="wb-note">
                本地工作台开着时会按上面的间隔自动查价（切到别的标签页就暂停）。推送只带公开价格和心愿单目标价，不会带上解锁码、登录信息或账号名。也可以随时点「现在查一次」。
              </p>

              <div className="wb-settings-actions">
                <button
                  type="submit"
                  className="button button-primary"
                  disabled={!alertDraft || savingAlertConfig}
                >
                  <Save size={15} /> {savingAlertConfig ? '正在保存…' : '保存提醒设置'}
                </button>
              </div>

              <div className="wb-anon">
                <label className="wb-check">
                  <input
                    type="checkbox"
                    checked={alertDraft?.anonymousShareOptIn ?? false}
                    onChange={(event) =>
                      setAlertDraft((prev) =>
                        prev ? { ...prev, anonymousShareOptIn: event.target.checked } : prev,
                      )
                    }
                  />
                  <span>
                    <strong>匿名分享报价（默认关闭）</strong>
                    <small>
                      开启后只上传游戏、价格、来源和时间这些公开信息，不会带上登录信息或账号名。
                    </small>
                  </span>
                </label>
                <span className="wb-anon-count">
                  本机已分享 <b>{alertConfig?.anonymousShareCount ?? 0}</b> 条匿名报价
                </span>
              </div>
            </form>
          </section>
        </div>
      )}

      {tab === 'cabinet' && (
        <div
          className="wb-tabpanel"
          id="wb-panel-cabinet"
          role="tabpanel"
          aria-labelledby="wb-tab-cabinet"
        >
          <section className="wb-kpi-grid" aria-label="收藏账本核心指标">
            <div className="wb-kpi-card">
              <span>在手卡带数</span>
              <strong>
                {statusLoading ? (
                  '—'
                ) : (
                  <>
                    {summary?.totalOwned ?? 0}
                    <small> 张</small>
                  </>
                )}
              </strong>
              <em>
                共 {summary?.totalEntries ?? 0} 条记录 · 已售 {summary?.totalSold ?? 0}
              </em>
            </div>
            <div className="wb-kpi-card">
              <span>累计投入</span>
              <strong>{statusLoading ? '—' : formatYuan(summary?.totalInvested)}</strong>
              <em>所有录入卡带的购入价合计</em>
            </div>
            <div className="wb-kpi-card">
              <span>现在值多少（含已卖出的）</span>
              <strong>{statusLoading ? '—' : formatYuan(summary?.totalResaleValue)}</strong>
              <em>按本地市场价和卡带形态估算</em>
            </div>
            <div className="wb-kpi-card">
              <span>已回血</span>
              <strong>{statusLoading ? '—' : formatYuan(summary?.totalRealizedReturn)}</strong>
              <em>已售出卡带的实际回款</em>
            </div>
            <div className="wb-kpi-card is-accent">
              <span>平均每张净玩成本</span>
              <strong>{statusLoading ? '—' : formatYuan(summary?.avgNetPlayCost)}</strong>
              <em>购入价 − 预估回血 / 实际回款</em>
            </div>
            <div className={cx('wb-kpi-card', (summary?.keyCardCount ?? 0) > 0 && 'is-warn')}>
              <span>钥匙卡数量</span>
              <strong>
                {statusLoading ? (
                  '—'
                ) : (
                  <>
                    {summary?.keyCardCount ?? 0}
                    <small> 张</small>
                  </>
                )}
              </strong>
              <em>钥匙卡二手大概只值 55%</em>
            </div>
          </section>

          <div className="cabinet-layout">
            <section className="wb-card cabinet-stage-card">
              <div className="wb-card-head">
                <h2>
                  <Boxes size={18} /> 卡带收藏柜
                </h2>
                <span className="cabinet-stage-tag">
                  {activeEntry ? `正在展示：${activeEntry.titleZh}` : '先看看目录 · 还没录入卡带'}
                </span>
              </div>
              {!activeCabinetGame ? (
                <p className="wb-empty">本地还没有卡带数据，点上面的「同步最新报价」。</p>
              ) : stageExpanded ? (
                <StageCard
                  game={activeCabinetGame}
                  variant="detail"
                  activeCardType={activeEntry?.cardType}
                />
              ) : (
                <button
                  type="button"
                  className="cabinet-stage-open"
                  onClick={() => setStageExpanded(true)}
                >
                  <Boxes size={22} />
                  <strong>点击展开 3D 展台</strong>
                  <small>默认不初始化 WebGL，点开才加载 3D 模型和贴图，不点就不占显卡</small>
                </button>
              )}
              {activeEntry ? (
                <div className="cabinet-stage-info">
                  <div className="cabinet-info-row">
                    <span>
                      购入价 <b>{formatYuan(activeEntry.purchasePrice)}</b>
                    </span>
                    <span>
                      当前市场 <b>{formatYuan(activeEntry.currentMarketPrice)}</b>{' '}
                      <small>（{MARKET_SOURCE_LABELS[activeEntry.marketSource]}）</small>
                    </span>
                    <span>
                      {activeEntry.status === 'sold' ? '实际回血' : '预估回血'}{' '}
                      <b>
                        {formatYuan(
                          activeEntry.status === 'sold'
                            ? activeEntry.soldPrice
                            : activeEntry.estimatedResaleValue,
                        )}
                      </b>
                    </span>
                    <span>
                      净玩成本 <b>{formatYuan(activeEntry.netPlayCost)}</b>
                    </span>
                  </div>
                  {activeEntry.keyCardWarning && (
                    <p className="cabinet-callout is-warn">
                      <AlertTriangle size={15} />
                      <span>
                        钥匙卡第一次玩要先联网下载完整内容，二手卖价也比完整实体卡低不少（这里按约 55% 估算）。
                      </span>
                    </p>
                  )}
                  {activeEntry.ns2UpgradeHint && (
                    <p className="cabinet-callout is-hint">
                      <InfoHintIcon />
                      <span>NS2 升级提示：{activeEntry.ns2UpgradeHint}</span>
                    </p>
                  )}
                  <div className="cabinet-compare">
                    <h3>实体卡带与 eShop 数字版对比</h3>
                    <div className="cabinet-compare-grid">
                      <div>
                        <span>港服数字版</span>
                        <strong>{formatYuan(activeEntry.eshopHkCny)}</strong>
                      </div>
                      <div>
                        <span>数字版最低区</span>
                        <strong>{formatYuan(activeEntry.eshopLowestCny)}</strong>
                      </div>
                      <div>
                        <span>实体净玩成本</span>
                        <strong>{formatYuan(activeEntry.netPlayCost)}</strong>
                      </div>
                    </div>
                    <small>
                      数字版按当时的汇率估算，只方便比较各区价格；实体净玩成本 = 购入价 −
                      预估回血或实际回款。
                    </small>
                  </div>
                </div>
              ) : (
                <p className="wb-empty">
                  还没录入卡带，展台先放着目录里的「{activeCabinetGame?.titleZh ?? '第一款卡带'}」。在右边
                  填一张，就能换成你自己的收藏。
                </p>
              )}
            </section>

            <section className="wb-card cabinet-form-card">
              <div className="wb-card-head">
                <h2>
                  <Plus size={18} /> 录入卡带
                </h2>
                <span className="wb-head-note">仅保存到本机</span>
              </div>
              <form
                className="cabinet-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleAddCollectionEntry();
                }}
              >
                <label className="wb-field wb-field-wide">
                  <span>卡带</span>
                  <select
                    value={entryForm.slug}
                    onChange={(event) => handleEntryFormSlugChange(event.target.value)}
                  >
                    {sortedGames.map((game) => (
                      <option key={game.slug} value={game.slug}>
                        {game.titleZh}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="wb-field">
                  <span>购入价（元）</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={10000}
                    step="0.01"
                    required
                    value={entryForm.purchasePrice}
                    onChange={(event) =>
                      setEntryForm((prev) => ({ ...prev, purchasePrice: event.target.value }))
                    }
                    placeholder="如 219"
                  />
                </label>
                <label className="wb-field">
                  <span>购入日期</span>
                  <input
                    type="date"
                    value={entryForm.purchaseDate}
                    onChange={(event) =>
                      setEntryForm((prev) => ({ ...prev, purchaseDate: event.target.value }))
                    }
                  />
                </label>
                <label className="wb-field">
                  <span>版本</span>
                  <input
                    list="wb-region-options"
                    value={entryForm.region}
                    maxLength={40}
                    onChange={(event) =>
                      setEntryForm((prev) => ({ ...prev, region: event.target.value }))
                    }
                  />
                  <datalist id="wb-region-options">
                    {REGION_OPTIONS.map((region) => (
                      <option key={region} value={region} />
                    ))}
                  </datalist>
                </label>
                <label className="wb-field">
                  <span>卡带形态</span>
                  <select
                    value={entryForm.cardType}
                    onChange={(event) =>
                      setEntryForm((prev) => ({
                        ...prev,
                        cardType: event.target.value as CardType,
                      }))
                    }
                  >
                    {CARD_TYPE_OPTIONS.map((cardType) => (
                      <option key={cardType} value={cardType}>
                        {cardTypeLabel(cardType)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="wb-field">
                  <span>购入渠道</span>
                  <input
                    list="wb-channel-options"
                    value={entryForm.channel}
                    maxLength={80}
                    onChange={(event) =>
                      setEntryForm((prev) => ({ ...prev, channel: event.target.value }))
                    }
                  />
                  <datalist id="wb-channel-options">
                    {CHANNEL_OPTIONS.map((channel) => (
                      <option key={channel} value={channel} />
                    ))}
                  </datalist>
                </label>
                <label className="wb-field">
                  <span>状态</span>
                  <select
                    value={entryForm.status}
                    onChange={(event) =>
                      setEntryForm((prev) => ({
                        ...prev,
                        status: event.target.value as CollectionStatus,
                      }))
                    }
                  >
                    {STATUS_OPTIONS.map((status) => (
                      <option key={status} value={status}>
                        {COLLECTION_STATUS_LABELS[status]}
                      </option>
                    ))}
                  </select>
                </label>
                {entryForm.status === 'sold' && (
                  <label className="wb-field wb-field-wide">
                    <span>回血金额（元，选填）</span>
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={10000}
                      step="0.01"
                      value={entryForm.soldPrice}
                      onChange={(event) =>
                        setEntryForm((prev) => ({ ...prev, soldPrice: event.target.value }))
                      }
                      placeholder="如 180"
                    />
                  </label>
                )}
                <label className="wb-field wb-field-wide">
                  <span>备注（选填）</span>
                  <input
                    value={entryForm.note}
                    maxLength={240}
                    onChange={(event) =>
                      setEntryForm((prev) => ({ ...prev, note: event.target.value }))
                    }
                    placeholder="如：带特典 / 港版中文"
                  />
                </label>
                <div className="cabinet-form-actions wb-field-wide">
                  <button type="submit" className="button button-primary">
                    <Plus size={16} /> 存入收藏柜
                  </button>
                  <button
                    type="button"
                    className="button button-ghost"
                    onClick={() => setEntryForm(emptyCollectionForm(sortedGames[0]?.slug ?? ''))}
                  >
                    清空表单
                  </button>
                </div>
              </form>
            </section>
          </div>

          <section className="wb-card cabinet-list-card">
            <div className="wb-card-head">
              <h2>
                <Boxes size={18} /> 我的卡带收藏（{collectionItems.length}）
              </h2>
              <div className="wb-btn-row">
                <button
                  type="button"
                  className="button button-ghost"
                  onClick={() => void handleExportCollection()}
                >
                  <Download size={16} /> 导出收藏
                </button>
                <CollectionShareButton
                  items={collectionItems}
                  summary={
                    summary ?? {
                      totalOwned: 0,
                      totalInvested: 0,
                      totalResaleValue: 0,
                      totalRealizedReturn: 0,
                      avgNetPlayCost: null,
                    }
                  }
                  disabled={!collection}
                />
              </div>
            </div>
            {collectionItems.length > 0 ? (
              <div className="cabinet-list" role="list">
                {collectionItems.map((entry) => {
                  const isActive = activeEntry?.id === entry.id;
                  const pendingSold = soldEditor?.entryId === entry.id;
                  const pendingDelete = deleteConfirmId === entry.id;
                  return (
                    <article
                      key={entry.id}
                      role="listitem"
                      className={cx(
                        'cabinet-item',
                        isActive && 'is-active',
                        entry.keyCardWarning && 'is-keycard',
                      )}
                    >
                      <button
                        type="button"
                        className="cabinet-item-preview"
                        onClick={() => setActiveEntryId(entry.id)}
                        aria-pressed={isActive}
                        aria-label={`在 3D 展台预览「${entry.titleZh}」`}
                        title="在 3D 展台预览"
                      >
                        {entry.cover ? (
                          <img src={mediaUrl(entry.cover ?? undefined)} alt="" loading="lazy" />
                        ) : (
                          <Boxes size={22} />
                        )}
                      </button>
                      <div className="cabinet-item-main">
                        <div className="cabinet-item-title-row">
                          <button
                            type="button"
                            className="cabinet-title-button"
                            onClick={() => setActiveEntryId(entry.id)}
                          >
                            <strong>{entry.titleZh}</strong>
                          </button>
                          {entry.keyCardWarning && <span className="wb-badge is-keycard">钥匙卡</span>}
                          <span className={cx('wb-status-badge', `is-${entry.status}`)}>
                            {COLLECTION_STATUS_LABELS[entry.status]}
                          </span>
                        </div>
                        <div className="cabinet-item-meta">
                          <span>{cardTypeShortLabel(entry.cardType)}</span>
                          <span>{entry.region}</span>
                          <span>{entry.channel}</span>
                          <span>{entry.purchaseDate}</span>
                        </div>
                        <div className="cabinet-item-nums">
                          <span>
                            购入 <b>{formatYuan(entry.purchasePrice)}</b>
                          </span>
                          <span>
                            {entry.status === 'sold' ? '实际回血' : '预估回血'}{' '}
                            <b>
                              {formatYuan(
                                entry.status === 'sold'
                                  ? entry.soldPrice
                                  : entry.estimatedResaleValue,
                              )}
                            </b>
                          </span>
                          <span>
                            净玩成本 <b>{formatYuan(entry.netPlayCost)}</b>
                          </span>
                        </div>
                      </div>
                      <div className="cabinet-item-actions">
                        <label className="wb-status-select">
                          <span className="wb-sr-only">修改状态</span>
                          <select
                            aria-label={`修改「${entry.titleZh}」的状态`}
                            value={pendingSold ? 'sold' : entry.status}
                            onChange={(event) =>
                              void handleCollectionStatusChange(
                                entry,
                                event.target.value as CollectionStatus,
                              )
                            }
                          >
                            {STATUS_OPTIONS.map((status) => (
                              <option key={status} value={status}>
                                {COLLECTION_STATUS_LABELS[status]}
                              </option>
                            ))}
                          </select>
                        </label>
                        {pendingSold && soldEditor && (
                          <div className="wb-btn-row">
                            <label className="wb-field">
                              <span>回血金额（元）</span>
                              <input
                                type="number"
                                inputMode="decimal"
                                min={0}
                                max={10000}
                                step="0.01"
                                value={soldEditor.value}
                                onChange={(event) =>
                                  setSoldEditor((prev) =>
                                    prev?.entryId === entry.id
                                      ? { ...prev, value: event.target.value }
                                      : prev,
                                  )
                                }
                                autoFocus
                              />
                            </label>
                            <button
                              type="button"
                              className="button button-primary"
                              onClick={() => void handleConfirmSold(entry)}
                            >
                              确认售出
                            </button>
                            <button
                              type="button"
                              className="button button-ghost"
                              onClick={() => setSoldEditor(null)}
                            >
                              取消
                            </button>
                          </div>
                        )}
                        {pendingDelete ? (
                          <div className="wb-btn-row">
                            <button
                              type="button"
                              className="button button-primary"
                              onClick={() => void handleDeleteCollectionEntry(entry)}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="button button-ghost"
                              onClick={() => setDeleteConfirmId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`删除收藏「${entry.titleZh}」`}
                            title="删除收藏"
                            onClick={() => {
                              setSoldEditor(null);
                              setDeleteConfirmId(entry.id);
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <p className="wb-empty">
                收藏柜还空着。在上面选张卡带、填上购入价，就能开始记回血、看 3D 展台和生成卡带战报图。
              </p>
            )}
          </section>
        </div>
      )}

      <section className="wb-guardrails" aria-label="本机安全状态">
        <div className="wb-guardrails-head">
          <ShieldCheck size={14} /> 本机状态与安全底线
        </div>
        <div className="wb-guard-pills">
          <span className="wb-guard-pill">
            <HardDrive size={13} /> 数据目录 <b>{status?.dataDir ?? '~/.cardradar'}</b>
          </span>
          <span className="wb-guard-pill">
            <Database size={13} /> 价格库 <b>{status?.dbPath ?? '~/.cardradar/cardradar.db'}</b>
          </span>
          <span className="wb-guard-pill">
            扫码状态 <b>{sessionStateLabel(status?.session.state ?? 'IDLE')}</b>
          </span>
          <span className="wb-guard-pill">
            浏览器锁{' '}
            <b>
              {status?.profileLock
                ? `${status.profileLock.owner} (pid ${status.profileLock.pid})`
                : '空闲'}
            </b>
          </span>
          <span className="wb-guard-pill">
            匿名报价 <b>{alertConfig?.anonymousShareOptIn ? '已开启' : '关闭'}</b>
          </span>
          <span className="wb-guard-pill is-safety">
            底线 <b>不付款 · 不下单 · 登录信息只留本机 · 遇到验证就停</b>
          </span>
        </div>
      </section>
    </div>
  );
}

/** 行内提示图标：一个干净的 i 指示符，不用装饰性星星。 */
function InfoHintIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" />
      <path d="M12 11.2v5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="8.1" r="0.95" fill="currentColor" />
    </svg>
  );
}
