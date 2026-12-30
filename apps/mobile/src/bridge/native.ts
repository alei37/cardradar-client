/**
 * Capacitor 原生桥接（Android WebView 领券插件 + WorkManager 后台降价提醒）。
 *
 * 普通浏览器预览（`vite dev`）里没有原生实现，所有调用都会返回带中文提示的降级结果，
 * 保证 Web 预览不抛异常、不白屏；原生侧只负责打开拼多多页面、读取会话状态与后台
 * 通知调度，付款 / 下单 / 加购等能力在原生插件里同样不存在。
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { sendWebhookNotification, validateWebhookUrl } from '../core/alerts.ts';
import type { MobileUpdateInfo } from '../core/updater.ts';
import type { MobileAlertConfig, MobileAlertHit } from '../core/types.ts';

/** 后台盯价默认云端地址（与 Android 侧 `PriceWatchWorker.DEFAULT_CLOUD_URL` 逐字一致）。 */
export const DEFAULT_CLOUD_URL = 'https://cardradar.cc';

// ---------------------------------------------------------------------------
// 1. 插件契约
// ---------------------------------------------------------------------------

/** 原生侧会话状态（与本地状态机同名同义）。 */
export type NativePddSessionState =
  | 'IDLE'
  | 'QR_READY'
  | 'SCANNING'
  | 'LOGGED_IN'
  | 'NEED_VERIFY'
  | 'EXPIRED';

export interface NativePddSession {
  state: NativePddSessionState;
  accountLabel: string | null;
  message: string;
}

/** 原生侧一次领券动作的结果（与 `PddCouponActivity.kt` 的 `claimResults` 对齐）。 */
export interface NativeCouponClaimResult {
  status?: string;
  buttonText?: string;
  message?: string;
  at?: string;
  entry?: string;
}

/**
 * 领券浏览器返回值，字段与 `PddWebViewPlugin.kt` 的 `openCouponBrowserResult` 完全对齐。
 *
 * `opened` / `message` 是契约必需字段，其余字段为原生侧附带的展示信息：
 * 扫描到的券卡片文案、领券动作记录、登录态与安全验证状态。
 */
export interface OpenCouponBrowserResult {
  opened: boolean;
  ok?: boolean;
  message: string;
  loggedIn?: boolean;
  accountLabel?: string | null;
  needVerify?: boolean;
  verifyReason?: string | null;
  rawCouponCards?: string[];
  claimResults?: NativeCouponClaimResult[];
  /** 旧版原生实现遗留的券卡片字段，仅作回退读取；新代码请用 `rawCouponCards`。 */
  coupons?: unknown;
}

/** 打开领券浏览器时的可选行为：`autoSweep` 表示页面就绪后自动巡航 4 个免费入口。 */
export interface OpenCouponBrowserOptions {
  autoSweep?: boolean;
}

export interface PddWebViewBridgePlugin {
  openCouponBrowser(options?: { entry?: string; autoSweep?: boolean }): Promise<OpenCouponBrowserResult>;
  getSessionState(): Promise<NativePddSession>;
  logout(): Promise<{ ok: boolean; message: string }>;
}

export interface PriceWatchStatus {
  scheduled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  notificationsEnabled: boolean;
}

/** 注入原生 WorkManager 的最小心愿单条目：只有 slug / 目标价 / 中文标题。 */
export interface NativeWishlistEntry {
  slug: string;
  targetPrice: number;
  titleZh?: string;
}

/** 后台盯价同步时可选的云端地址 / 心愿单 / ETag 附加信息。 */
export interface PriceWatchSyncExtra {
  cloudUrl?: string;
  wishlist?: ReadonlyArray<NativeWishlistEntry>;
  etag?: string | null;
}

export interface PriceWatchBridgePlugin {
  syncWatchConfig(options: {
    enabled: boolean;
    intervalMinutes: number;
    webhookFormat: MobileAlertConfig['webhookFormat'];
    webhookUrl: string;
    cloudUrl?: string;
    wishlist?: NativeWishlistEntry[];
    etag?: string | null;
  }): Promise<{ scheduled: boolean; intervalMinutes: number }>;
  requestNotificationPermission(): Promise<{ granted: boolean; message: string }>;
  runCheckNow(options?: {
    cloudUrl?: string;
    wishlist?: NativeWishlistEntry[];
  }): Promise<{ checked: number; hits: number; message: string }>;
  testWebhook(options: {
    webhookFormat: MobileAlertConfig['webhookFormat'];
    webhookUrl: string;
  }): Promise<{ ok: boolean; message: string }>;
  getStatus(): Promise<PriceWatchStatus>;
}

/** App 内更新流程的进度阶段（与 `AppUpdaterPlugin.kt` 的 `updateProgress` 载荷一致）。 */
export type AppUpdaterPhase = 'downloading' | 'verifying' | 'installing';

/** 原生下载安装进度事件。 */
export interface AppUpdaterProgress {
  phase: AppUpdaterPhase;
  /** 0–100；拿不到 `Content-Length` 时下载阶段保持 0。 */
  percent: number;
  bytesReceived: number;
  totalBytes: number;
  /** 本次是否使用国内镜像地址下载。 */
  usedMirror: boolean;
  message: string;
}

/** 原生安装结果状态。 */
export type AppUpdaterInstallStatus =
  | 'installer_launched'
  | 'permission_required'
  | 'browser_fallback'
  | 'error';

/** 与 `AppUpdaterPlugin.kt` 的 `downloadAndInstall` 返回值逐字对齐。 */
export interface AppUpdaterInstallResult {
  ok: boolean;
  status: AppUpdaterInstallStatus;
  message: string;
  usedMirror?: boolean;
  /** 是否直接复用了已校验的缓存安装包。 */
  cached?: boolean;
}

/** `downloadAndInstallApk` 需要的更新信息子集；直接传 `MobileUpdateInfo` 即可。 */
export type AppUpdaterInstallTarget = Pick<
  MobileUpdateInfo,
  'downloadUrl' | 'fallbackUrl' | 'sha256' | 'filename' | 'latestVersion'
>;

/** UI 层一键安装状态（App 与收藏柜设置页共享）。 */
export type UpdateInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'permission_required'
  | 'error';

export interface UpdateInstallState {
  phase: UpdateInstallPhase;
  /** 0–100；非下载阶段保持当前进度或 100。 */
  percent: number;
  message: string;
}

export const INITIAL_UPDATE_INSTALL_STATE: UpdateInstallState = {
  phase: 'idle',
  percent: 0,
  message: '',
};

export interface AppUpdaterBridgePlugin {
  canInstallPackages(): Promise<{ canInstall: boolean; apiLevel: number; message: string }>;
  downloadAndInstall(options: {
    url: string;
    fallbackUrl?: string;
    sha256: string;
    filename: string;
    version: string;
  }): Promise<AppUpdaterInstallResult>;
  addListener(
    eventName: 'updateProgress',
    listener: (progress: AppUpdaterProgress) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

const PddWebViewBridge = registerPlugin<PddWebViewBridgePlugin>('PddWebViewBridge');
const PriceWatchBridge = registerPlugin<PriceWatchBridgePlugin>('PriceWatchBridge');
const AppUpdaterBridge = registerPlugin<AppUpdaterBridgePlugin>('AppUpdaterBridge');

// ---------------------------------------------------------------------------
// 2. 降级工具
// ---------------------------------------------------------------------------

const WEB_PREVIEW_NOTICE = '当前是浏览器预览模式，该功能只在 Android App 内可用。';

/** 是否运行在原生容器里（Android / iOS WebView）。 */
export function isNativeApp(): boolean {
  try {
    return typeof Capacitor?.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/** 当前平台标识。 */
export function nativePlatformName(): string {
  try {
    return Capacitor.getPlatform();
  } catch {
    return 'web';
  }
}

function webPreviewUnavailable<T extends { message: string }>(fallback: T): T {
  return { ...fallback, message: WEB_PREVIEW_NOTICE };
}

// ---------------------------------------------------------------------------
// 3. 领券浏览器
// ---------------------------------------------------------------------------

/**
 * 打开内置拼多多领券浏览器（只领券，不支付、不下单）。
 *
 * @param entry 固定入口 id；`egg_smash_page` 为砸金蛋红包页。
 * @param options.autoSweep 为 true 时，原生页面加载就绪后自动依次巡航
 *   `brand_subsidy_activity → coupon_center → checkin_page → egg_smash_page`，
 *   每页只领通过护栏校验的免费券；遇到安全验证或未登录立即停手。
 */
export async function openCouponBrowser(
  entry?: string,
  options?: OpenCouponBrowserOptions,
): Promise<OpenCouponBrowserResult> {
  if (!isNativeApp()) {
    return { opened: false, message: WEB_PREVIEW_NOTICE };
  }
  try {
    const payload: { entry?: string; autoSweep?: boolean } = {};
    if (typeof entry === 'string' && entry.trim()) payload.entry = entry.trim();
    if (options?.autoSweep === true) payload.autoSweep = true;
    return await PddWebViewBridge.openCouponBrowser(
      Object.keys(payload).length > 0 ? payload : undefined,
    );
  } catch (error) {
    return {
      opened: false,
      message: `打开领券浏览器失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 读取原生侧会话状态。 */
export async function getPddSessionState(): Promise<NativePddSession> {
  if (!isNativeApp()) {
    return webPreviewUnavailable<NativePddSession>({
      state: 'IDLE',
      accountLabel: null,
      message: WEB_PREVIEW_NOTICE,
    });
  }
  try {
    return await PddWebViewBridge.getSessionState();
  } catch (error) {
    return {
      state: 'IDLE',
      accountLabel: null,
      message: `读取登录状态失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 退出登录并清空本机 WebView Cookie。 */
export async function logoutPddSession(): Promise<{ ok: boolean; message: string }> {
  if (!isNativeApp()) {
    return { ok: false, message: WEB_PREVIEW_NOTICE };
  }
  try {
    return await PddWebViewBridge.logout();
  } catch (error) {
    return {
      ok: false,
      message: `退出登录失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// 4. 后台降价提醒
// ---------------------------------------------------------------------------

/**
 * 精简心愿单：只保留 `slug / targetPrice / titleZh`，绝不携带备注、Cookie 或任何凭证。
 */
function compactWishlist(items: ReadonlyArray<NativeWishlistEntry> | undefined): NativeWishlistEntry[] {
  if (!Array.isArray(items)) return [];
  const compacted: NativeWishlistEntry[] = [];
  for (const item of items) {
    if (!item || typeof item.slug !== 'string') continue;
    const slug = item.slug.trim();
    const targetPrice = Number(item.targetPrice);
    if (!slug || !Number.isFinite(targetPrice) || targetPrice <= 0) continue;
    const titleZh = typeof item.titleZh === 'string' ? item.titleZh.trim() : '';
    compacted.push(titleZh ? { slug, targetPrice, titleZh } : { slug, targetPrice });
  }
  return compacted;
}

function resolveCloudUrl(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  return trimmed || DEFAULT_CLOUD_URL;
}

/**
 * 把提醒配置同步给 Android WorkManager。
 *
 * 同时把云端地址、精简心愿单与快照 ETag 注入原生 `SharedPreferences`，
 * 保证后台周期检查与前台看到的是同一份数据。
 */
export async function syncPriceWatchConfig(
  config: MobileAlertConfig,
  extra?: PriceWatchSyncExtra,
): Promise<{ scheduled: boolean; intervalMinutes: number; message?: string }> {
  const cloudUrl = resolveCloudUrl(extra?.cloudUrl);
  const wishlist = compactWishlist(extra?.wishlist);
  const etag = typeof extra?.etag === 'string' && extra.etag.trim() ? extra.etag.trim() : null;
  if (!isNativeApp()) {
    return {
      scheduled: false,
      intervalMinutes: config.intervalMinutes,
      message: WEB_PREVIEW_NOTICE,
    };
  }
  try {
    const result = await PriceWatchBridge.syncWatchConfig({
      enabled: config.enabled,
      intervalMinutes: config.intervalMinutes,
      webhookFormat: config.webhookFormat,
      webhookUrl: config.webhookUrl,
      cloudUrl,
      wishlist,
      etag,
    });
    return { scheduled: result.scheduled, intervalMinutes: result.intervalMinutes };
  } catch (error) {
    return {
      scheduled: false,
      intervalMinutes: config.intervalMinutes,
      message: `同步后台提醒失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 请求通知权限（Android 13+ 需要运行时授权）。 */
export async function requestNotificationPermission(): Promise<{ granted: boolean; message: string }> {
  if (!isNativeApp()) {
    return { granted: false, message: WEB_PREVIEW_NOTICE };
  }
  try {
    return await PriceWatchBridge.requestNotificationPermission();
  } catch (error) {
    return {
      granted: false,
      message: `请求通知权限失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 立即执行一次心愿单检查（前台手动触发）。 */
export async function runPriceWatchCheckNow(extra?: {
  cloudUrl?: string;
  wishlist?: ReadonlyArray<NativeWishlistEntry>;
}): Promise<{
  checked: number;
  hits: number;
  message: string;
}> {
  const cloudUrl = resolveCloudUrl(extra?.cloudUrl);
  const wishlist = compactWishlist(extra?.wishlist);
  if (!isNativeApp()) {
    return { checked: 0, hits: 0, message: WEB_PREVIEW_NOTICE };
  }
  try {
    return await PriceWatchBridge.runCheckNow({ cloudUrl, wishlist });
  } catch (error) {
    return {
      checked: 0,
      hits: 0,
      message: `立即检查失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 读取后台调度状态。 */
export async function getPriceWatchStatus(): Promise<PriceWatchStatus | { message: string }> {
  if (!isNativeApp()) {
    return { message: WEB_PREVIEW_NOTICE };
  }
  try {
    return await PriceWatchBridge.getStatus();
  } catch (error) {
    return { message: `读取后台状态失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 发送一条测试 Webhook。
 *
 * - 原生 Android：走 `PriceWatchBridge.testWebhook`，由原生后台线程直接发包，零 CORS 限制；
 * - 浏览器预览：回退到 `sendWebhookNotification`（浏览器 fetch，可能受 CORS 限制）；
 * - 两种路径都先经过 `validateWebhookUrl` 的 https 公网地址校验。
 */
export async function testPriceWatchWebhook(
  format: MobileAlertConfig['webhookFormat'],
  url: string,
): Promise<{ ok: boolean; status?: number; message: string }> {
  const validation = validateWebhookUrl(url);
  if (!validation.ok) {
    return { ok: false, message: validation.reason };
  }
  if (isNativeApp()) {
    try {
      const result = await PriceWatchBridge.testWebhook({
        webhookFormat: format,
        webhookUrl: validation.url,
      });
      return { ok: result.ok, message: result.message };
    } catch (error) {
      return {
        ok: false,
        message: `测试推送失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const now = new Date();
  const hit: MobileAlertHit = {
    slug: 'cardradar-test',
    date: now.toISOString().slice(0, 10),
    titleZh: '测试推送',
    targetPrice: 100,
    price: 99,
    basis: 'quote',
    hitAt: now.toISOString(),
  };
  const result = await sendWebhookNotification({
    url: validation.url,
    format,
    hit,
  });
  if (result.ok) {
    return {
      ok: true,
      status: result.status,
      message: `测试推送已发送（HTTP ${result.status ?? 200}）`,
    };
  }
  return {
    ok: false,
    status: result.status,
    message: result.error ?? '测试推送失败',
  };
}

// ---------------------------------------------------------------------------
// 5. App 内一键下载并安装更新
// ---------------------------------------------------------------------------

/**
 * 在 App 内下载 APK、实时回传进度、校验 SHA-256 并唤起系统安装器。
 *
 * - 原生 Android：订阅 `updateProgress` 后调用 `AppUpdaterBridge.downloadAndInstall`，
 *   无论成功失败都在 `finally` 里移除监听句柄，避免内存泄漏与重复回调；
 * - 浏览器预览：没有原生实现，返回 `browser_fallback`，由 UI 降级为直链下载。
 *
 * 原生侧会先尝试 `downloadUrl`（国内镜像优先），失败后按需自动切到 `fallbackUrl`
 * （GitHub Release），并复用已通过 SHA-256 校验的缓存安装包。
 */
export async function downloadAndInstallApk(
  info: AppUpdaterInstallTarget,
  onProgress?: (progress: AppUpdaterProgress) => void,
): Promise<AppUpdaterInstallResult> {
  if (!isNativeApp()) {
    return { ok: false, status: 'browser_fallback', message: WEB_PREVIEW_NOTICE };
  }

  let handle: PluginListenerHandle | null = null;
  try {
    if (onProgress) {
      handle = await AppUpdaterBridge.addListener('updateProgress', (progress) => {
        onProgress(progress);
      });
    }
    const options: {
      url: string;
      fallbackUrl?: string;
      sha256: string;
      filename: string;
      version: string;
    } = {
      url: info.downloadUrl,
      sha256: info.sha256,
      filename: info.filename,
      version: info.latestVersion,
    };
    // 只有与主地址不同的回退地址才透传给原生，避免重复下载同一个地址。
    if (info.fallbackUrl && info.fallbackUrl !== info.downloadUrl) {
      options.fallbackUrl = info.fallbackUrl;
    }
    return await AppUpdaterBridge.downloadAndInstall(options);
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: `下载安装包失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (handle) {
      try {
        await handle.remove();
      } catch {
        // 移除监听失败不影响下载结果，下一次调用会重新订阅。
      }
    }
  }
}
