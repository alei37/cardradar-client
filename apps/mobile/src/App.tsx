/**
 * 移动工作台外壳：统一加载本机快照与用户状态、首轮自动同步、Android 更新提示，
 * 以及底部 4-Tab 导航。
 *
 * 页面只读写本机 IndexedDB；联网动作只有公开快照同步、APK 更新清单检查，
 * 以及用户在领券页主动打开的拼多多 WebView。
 */
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import {
  Bell,
  CloudDownload,
  Package,
  Search,
  Ticket,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  DEFAULT_CLOUD_URL,
  INITIAL_UPDATE_INSTALL_STATE,
  downloadAndInstallApk,
  isNativeApp,
  nativePlatformName,
  syncPriceWatchConfig,
  type UpdateInstallState,
} from './bridge/native.ts';
import {
  OFFER_MAX_AGE_MS,
  buildMobileGameSummaries,
  clearMobileStorage,
  readAlertConfig,
  readAlertHits,
  readCollection,
  readSnapshotState,
  readTheme,
  readWallet,
  readWishlist,
  syncSnapshotFromCloud,
  writeAlertConfig,
  writeCollection,
  writeTheme,
  writeWallet,
  writeWishlist,
  type MobileTheme,
} from './core/storage.ts';
import { estimateMobilePrice } from './core/estimator.ts';
import {
  checkMobileUpdate,
  type MobileUpdateCheckResult,
  type MobileUpdateInfo,
} from './core/updater.ts';
import type {
  MobileAlertConfig,
  MobileAlertHit,
  MobileCollectionItem,
  MobileGameSummary,
  MobileSnapshotState,
  MobileWishlistItem,
  MobileWallet,
} from './core/types.ts';
import { CabinetView } from './views/CabinetView.tsx';
import { CouponsView } from './views/CouponsView.tsx';
import { PricesView } from './views/PricesView.tsx';
import { WishlistView } from './views/WishlistView.tsx';
import {
  APP_VERSION,
  CLOUD_BASE_URL,
  formatRelative,
  type NoticeTone,
} from './views/shared.tsx';

type TabKey = 'prices' | 'coupons' | 'wishlist' | 'cabinet';

interface TabDefinition {
  key: TabKey;
  label: string;
  Icon: LucideIcon;
}

const TABS: readonly TabDefinition[] = [
  { key: 'prices', label: '查价', Icon: Search },
  { key: 'coupons', label: '领券', Icon: Ticket },
  { key: 'wishlist', label: '心愿单', Icon: Bell },
  { key: 'cabinet', label: '收藏柜', Icon: Package },
];

const DEFAULT_ALERT_CONFIG: MobileAlertConfig = {
  enabled: false,
  intervalMinutes: 360,
  webhookFormat: 'generic',
  webhookUrl: '',
};

interface ToastState {
  id: number;
  message: string;
  tone: NoticeTone;
}

/** 顶部更新条 / 设置页按钮文案：原生下载安装流程的实时状态。 */
function updateInstallLabel(state: UpdateInstallState): string {
  switch (state.phase) {
    case 'downloading':
      return `下载中 ${state.percent}%`;
    case 'verifying':
      return '校验中…';
    case 'installing':
      return '打开安装器…';
    case 'permission_required':
      return '继续安装';
    case 'error':
      return '重试下载并安装';
    default:
      return '一键下载并安装';
  }
}

function isInstallBusy(state: UpdateInstallState): boolean {
  return state.phase === 'downloading' || state.phase === 'verifying';
}

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  resetting: boolean;
}

/** 渲染崩溃兜底：绝不永久白屏，提供「清空本机缓存并重试」的自愈入口。 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '', resetting: false };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('CardRadar 移动端渲染异常：', error, info);
  }

  private handleReset = async () => {
    this.setState({ resetting: true });
    try {
      await clearMobileStorage();
    } catch {
      // 清理失败也要继续重载，避免停在白屏。
    }
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="app">
        <main className="boot-screen">
          <div>
            <p className="boot-title">页面遇到了问题</p>
            <p className="boot-desc">
              本机数据可能已损坏。清空本机缓存后重试即可恢复，云端公开报价会重新同步。
            </p>
            {this.state.message ? <p className="boot-desc">{this.state.message}</p> : null}
            <button
              type="button"
              className="button button-primary"
              disabled={this.state.resetting}
              onClick={() => void this.handleReset()}
            >
              {this.state.resetting ? '正在清理…' : '清空本机缓存并重试'}
            </button>
          </div>
        </main>
      </div>
    );
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <MobileApp />
    </ErrorBoundary>
  );
}

function MobileApp() {
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>('prices');
  const [snapshot, setSnapshot] = useState<MobileSnapshotState | null>(null);
  const [wallet, setWallet] = useState<MobileWallet | null>(null);
  const [wishlist, setWishlist] = useState<MobileWishlistItem[]>([]);
  const [collection, setCollection] = useState<MobileCollectionItem[]>([]);
  const [alertConfig, setAlertConfig] = useState<MobileAlertConfig>(DEFAULT_ALERT_CONFIG);
  const [alertHits, setAlertHits] = useState<MobileAlertHit[]>([]);
  const [theme, setTheme] = useState<MobileTheme>('system');
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [updateInfo, setUpdateInfo] = useState<MobileUpdateInfo | null>(null);
  const [updateBarDismissed, setUpdateBarDismissed] = useState(false);
  const [updateInstallState, setUpdateInstallState] = useState<UpdateInstallState>(
    INITIAL_UPDATE_INSTALL_STATE,
  );
  const mainRef = useRef<HTMLElement | null>(null);
  const toastTimer = useRef<number | null>(null);
  const bootedRef = useRef(false);
  const autoSyncRef = useRef(false);
  const alertSyncKeyRef = useRef('');
  const installBusyRef = useRef(false);
  // APK 一键安装只在原生 Android 容器里可用；浏览器预览继续走直链下载。
  const nativeUpdateSupported = isNativeApp() && nativePlatformName() === 'android';

  const notify = useCallback((message: string, tone: NoticeTone = 'ok') => {
    setToast({ id: Date.now(), message, tone });
    if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
      document.documentElement.dataset.theme = resolved;
      document.documentElement.style.colorScheme = resolved;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', resolved === 'dark' ? '#121417' : '#f7f7f8');
    };
    apply();
    if (theme === 'system') {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    return undefined;
  }, [theme]);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  const reloadUserData = useCallback(async () => {
    const [nextWallet, nextWishlist, nextCollection, nextAlertConfig, nextHits] = await Promise.all([
      readWallet(),
      readWishlist(),
      readCollection(),
      readAlertConfig(),
      readAlertHits(),
    ]);
    setWallet(nextWallet);
    setWishlist(nextWishlist);
    setCollection(nextCollection);
    setAlertConfig(nextAlertConfig);
    setAlertHits(nextHits);
  }, []);

  const performSync = useCallback(
    async (automatic: boolean): Promise<void> => {
      setSyncing(true);
      try {
        const current = await readSnapshotState();
        const result = await syncSnapshotFromCloud({
          cloudUrl: CLOUD_BASE_URL,
          etag: current.etag,
        });
        if (!result.ok) {
          notify(
            automatic ? `首轮自动同步失败：${result.error}` : result.error,
            automatic ? 'warn' : 'error',
          );
          return;
        }
        const next = await readSnapshotState();
        setSnapshot(next);
        if (result.notModified) {
          notify('公开报价已是最新，不需要重复下载', 'ok');
        } else {
          notify(`同步完成：${result.games} 个游戏 / ${result.offers} 条报价`, 'ok');
        }
      } catch (error) {
        notify(
          `同步失败：${error instanceof Error ? error.message : String(error)}`,
          automatic ? 'warn' : 'error',
        );
      } finally {
        setSyncing(false);
      }
    },
    [notify],
  );

  const checkForUpdate = useCallback(
    async (silent: boolean): Promise<MobileUpdateCheckResult | null> => {
      try {
        const result = await checkMobileUpdate({ currentVersion: APP_VERSION });
        if (!result.ok) {
          if (!silent) notify(result.error, 'error');
          return result;
        }
        if (result.updateAvailable) {
          setUpdateInfo(result);
          setUpdateBarDismissed(false);
          if (!silent) notify(`发现新版本 v${result.latestVersion}`, 'warn');
        } else {
          setUpdateInfo(null);
          if (!silent) notify(`已是最新版本 v${APP_VERSION}`, 'ok');
        }
        return result;
      } catch (error) {
        if (!silent) {
          notify(`检查更新失败：${error instanceof Error ? error.message : String(error)}`, 'error');
        }
        return null;
      }
    },
    [notify],
  );

  // 发现 / 切换到另一个版本时重置一键安装状态，避免沿用上一个版本的成功或错误提示。
  useEffect(() => {
    setUpdateInstallState(INITIAL_UPDATE_INSTALL_STATE);
    installBusyRef.current = false;
  }, [updateInfo?.latestVersion]);

  /**
   * App 内一键下载并安装：原生负责流式下载、SHA-256 校验与唤起系统安装器，
   * 这里只维护 UI 状态并节流展示进度。`permission_required` 时把按钮切成「继续安装」，
   * 用户去系统设置打开「允许安装未知应用」再返回点击即可复用已校验的缓存包。
   */
  const handleInstallUpdate = useCallback(async (): Promise<void> => {
    if (!updateInfo || !nativeUpdateSupported) return;
    if (installBusyRef.current) return;
    installBusyRef.current = true;
    setUpdateInstallState({
      phase: 'downloading',
      percent: 0,
      message: '正在下载安装包…',
    });
    try {
      const result = await downloadAndInstallApk(updateInfo, (progress) => {
        const percent = Number.isFinite(progress.percent)
          ? Math.min(100, Math.max(0, Math.round(progress.percent)))
          : 0;
        setUpdateInstallState({
          phase: progress.phase,
          percent,
          message: progress.message,
        });
      });
      if (!result.ok) {
        setUpdateInstallState({ phase: 'error', percent: 0, message: result.message });
        notify(result.message, 'error');
        return;
      }
      if (result.status === 'permission_required') {
        setUpdateInstallState({ phase: 'permission_required', percent: 100, message: result.message });
        notify(result.message, 'warn');
        return;
      }
      setUpdateInstallState({ phase: 'installing', percent: 100, message: result.message });
      notify(result.message, 'ok');
    } catch (error) {
      const message = `安装更新失败：${error instanceof Error ? error.message : String(error)}`;
      setUpdateInstallState({ phase: 'error', percent: 0, message });
      notify(message, 'error');
    } finally {
      installBusyRef.current = false;
    }
  }, [nativeUpdateSupported, notify, updateInfo]);

  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    let alive = true;
    void (async () => {
      try {
        const preference = await readTheme();
        if (alive) setTheme(preference);
        const [nextSnapshot, nextWallet, nextWishlist, nextCollection, nextConfig, nextHits] =
          await Promise.all([
            readSnapshotState(),
            readWallet(),
            readWishlist(),
            readCollection(),
            readAlertConfig(),
            readAlertHits(),
          ]);
        if (!alive) return;
        setSnapshot(nextSnapshot);
        setWallet(nextWallet);
        setWishlist(nextWishlist);
        setCollection(nextCollection);
        setAlertConfig(nextConfig);
        setAlertHits(nextHits);
        setLoading(false);

        // 本机没有快照时只自动同步一次；之后交给用户主动同步，避免重复请求。
        if (nextSnapshot.gameCount === 0 && !autoSyncRef.current) {
          autoSyncRef.current = true;
          void performSync(true);
        }
        void checkForUpdate(true);
      } catch (error) {
        if (!alive) return;
        setBootError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [performSync, checkForUpdate]);

  const games = useMemo(
    () => buildMobileGameSummaries(snapshot?.payload ?? null),
    [snapshot?.payload],
  );

  const subsidySlugs = useMemo(() => {
    const result = new Set<string>();
    const payload = snapshot?.payload;
    if (!payload) return result;
    const slugById = new Map(payload.games.map((game) => [game.id, game.slug]));
    const now = Date.now();
    for (const observation of payload.observations) {
      if (!observation.subsidy && !observation.verifiedSubsidy) continue;
      if (!observation.observedAt) continue;
      const observedAt = Date.parse(observation.observedAt);
      if (!Number.isFinite(observedAt) || now - observedAt > OFFER_MAX_AGE_MS) continue;
      const slug = observation.gameId ? slugById.get(observation.gameId) : undefined;
      if (slug) result.add(slug);
    }
    return result;
  }, [snapshot?.payload]);

  const wishlistHitCount = useMemo(() => {
    const bySlug = new Map(games.map((game) => [game.slug, game]));
    let count = 0;
    for (const item of wishlist) {
      const game = bySlug.get(item.slug);
      if (!game) continue;
      const quote = game.bestOffer?.finalPrice ?? game.price?.finalPrice ?? null;
      if (quote == null) continue;
      const estimate = estimateMobilePrice(quote, wallet);
      const reference = estimate.finalPrice ?? quote;
      if (reference <= item.targetPrice) count += 1;
    }
    return count;
  }, [wishlist, games, wallet]);

  const saveWishlistItem = useCallback(
    async (item: MobileWishlistItem) => {
      const index = wishlist.findIndex((entry) => entry.slug === item.slug);
      const next =
        index >= 0
          ? wishlist.map((entry) => (entry.slug === item.slug ? item : entry))
          : [...wishlist, item];
      await writeWishlist(next);
      setWishlist(next);
    },
    [wishlist],
  );

  const removeWishlistItem = useCallback(
    async (slug: string) => {
      const next = wishlist.filter((item) => item.slug !== slug);
      await writeWishlist(next);
      setWishlist(next);
    },
    [wishlist],
  );

  const changeWallet = useCallback(async (next: MobileWallet | null) => {
    await writeWallet(next);
    setWallet(next);
  }, []);

  const addCollectionItem = useCallback(
    async (item: MobileCollectionItem) => {
      const next = [...collection, item];
      await writeCollection(next);
      setCollection(next);
    },
    [collection],
  );

  const changeCollection = useCallback(async (items: MobileCollectionItem[]) => {
    await writeCollection(items);
    setCollection(items);
  }, []);

  /** 影响原生后台盯价的数据指纹：任一字段变化都要重新同步。 */
  const buildAlertSyncKey = useCallback(
    (config: MobileAlertConfig, items: MobileWishlistItem[], etagValue: string | null) =>
      JSON.stringify({
        enabled: config.enabled,
        intervalMinutes: config.intervalMinutes,
        webhookFormat: config.webhookFormat,
        webhookUrl: config.webhookUrl,
        wishlist: items.map((item) => [item.slug, item.targetPrice]),
        etag: etagValue,
      }),
    [],
  );

  const updateAlertConfig = useCallback(
    async (next: MobileAlertConfig): Promise<{ scheduled: boolean; message?: string }> => {
      await writeAlertConfig(next);
      setAlertConfig(next);
      const etag = snapshot?.etag ?? null;
      // 先记指纹，避免 state 变化触发的 effect 在 await 期间重复同步一次。
      alertSyncKeyRef.current = next.enabled ? buildAlertSyncKey(next, wishlist, etag) : '';
      const result = await syncPriceWatchConfig(next, {
        cloudUrl: DEFAULT_CLOUD_URL,
        wishlist,
        etag,
      });
      return {
        scheduled: result.scheduled,
        ...(result.message ? { message: result.message } : {}),
      };
    },
    [buildAlertSyncKey, snapshot?.etag, wishlist],
  );

  /**
   * 心愿单 / 提醒配置 / 快照 ETag 任一变化，都把最新的云端地址、精简心愿单与 ETag
   * 注入 WorkManager 的 SharedPreferences，避免后台盯价用旧心愿单或旧 ETag 检查。
   */
  useEffect(() => {
    if (loading || !alertConfig.enabled) return;
    const etag = snapshot?.etag ?? null;
    const key = buildAlertSyncKey(alertConfig, wishlist, etag);
    if (alertSyncKeyRef.current === key) return;
    alertSyncKeyRef.current = key;
    void syncPriceWatchConfig(alertConfig, {
      cloudUrl: DEFAULT_CLOUD_URL,
      wishlist,
      etag,
    });
  }, [alertConfig, buildAlertSyncKey, loading, snapshot?.etag, wishlist]);

  const refreshAlertHits = useCallback(async () => {
    const hits = await readAlertHits();
    setAlertHits(hits);
  }, []);

  const changeTheme = useCallback(async (next: MobileTheme) => {
    await writeTheme(next);
    setTheme(next);
  }, []);

  const manualSync = useCallback(async () => {
    await performSync(false);
  }, [performSync]);

  if (loading) {
    return (
      <div className="app">
        <Sidebar tab="prices" wishlistHitCount={0} onSelect={() => undefined} />
        <div className="app-shell">
          <Topbar />
          <main className="boot-screen">
            <div>
              <p className="boot-title">正在读取本机数据</p>
              <p className="boot-desc">公开报价快照、券包、心愿单与收藏柜都从本机 IndexedDB 读取。</p>
            </div>
          </main>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="app">
        <Sidebar tab="prices" wishlistHitCount={0} onSelect={() => undefined} />
        <div className="app-shell">
          <Topbar />
          <main className="boot-screen">
            <div>
              <p className="boot-title">本机数据读取失败</p>
              <p className="boot-desc">{bootError}</p>
              <button type="button" className="button button-primary" onClick={() => window.location.reload()}>
                重新加载
              </button>
            </div>
          </main>
        </div>
      </div>
    );
  }

  const updateInstallBusy = isInstallBusy(updateInstallState);
  const showUpdateProgress =
    updateInstallBusy || updateInstallState.phase === 'permission_required';

  return (
    <div className="app">
      <Sidebar tab={tab} wishlistHitCount={wishlistHitCount} onSelect={setTab} />
      <div className="app-shell">
        <Topbar />

        {updateInfo && !updateBarDismissed ? (
          <div className={`update-bar${updateInstallBusy ? ' is-busy' : ''}`}>
            <CloudDownload size={18} aria-hidden="true" />
            <div className="update-copy">
              <strong>发现新版本 v{updateInfo.latestVersion}</strong>
              <span>
                当前 v{APP_VERSION}
                {updateInfo.mirrorPreferred ? ' · 优先国内镜像' : ' · 开源仓库 Release'}
              </span>
              {nativeUpdateSupported && updateInstallState.message ? (
                <span className="update-status" role="status">
                  {updateInstallState.message}
                </span>
              ) : null}
            </div>
            {nativeUpdateSupported ? (
              <button
                type="button"
                className="update-button"
                disabled={updateInstallBusy}
                onClick={() => void handleInstallUpdate()}
              >
                {updateInstallLabel(updateInstallState)}
              </button>
            ) : (
              <a
                className="update-link"
                href={updateInfo.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                下载新版 APK
              </a>
            )}
            <button
              type="button"
              className="icon-button"
              onClick={() => setUpdateBarDismissed(true)}
              aria-label="关闭更新提示"
            >
              <X size={18} aria-hidden="true" />
            </button>
            {showUpdateProgress ? (
              <span
                className="update-progress"
                role="progressbar"
                aria-label="更新下载进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={updateInstallState.percent}
              >
                <span
                  className="update-progress-fill"
                  style={{ width: `${updateInstallState.percent}%` }}
                />
              </span>
            ) : null}
          </div>
        ) : null}

        <main className="app-main" ref={mainRef}>
          <div className="app-main-inner">
            {tab === 'prices' ? (
              <PricesView
                games={games}
                wallet={wallet}
                wishlist={wishlist}
                subsidySlugs={subsidySlugs}
                fxRates={snapshot?.payload?.fxRates ?? {}}
                lastSyncedAt={snapshot?.lastSyncedAt ?? null}
                syncing={syncing}
                onSync={manualSync}
                onSaveWishlist={saveWishlistItem}
                onAddCollection={addCollectionItem}
                notify={notify}
              />
            ) : null}

            {tab === 'coupons' ? (
              <CouponsView wallet={wallet} onWalletChange={changeWallet} notify={notify} />
            ) : null}

            {tab === 'wishlist' ? (
              <WishlistView
                games={games}
                wallet={wallet}
                wishlist={wishlist}
                alertConfig={alertConfig}
                alertHits={alertHits}
                onSaveWishlist={saveWishlistItem}
                onRemoveWishlist={removeWishlistItem}
                onUpdateAlertConfig={updateAlertConfig}
                onRefreshHits={refreshAlertHits}
                notify={notify}
              />
            ) : null}

            {tab === 'cabinet' ? (
              <CabinetView
                games={games}
                collection={collection}
                theme={theme}
                lastSyncedAt={snapshot?.lastSyncedAt ?? null}
                syncing={syncing}
                updateInfo={updateInfo}
                onThemeChange={changeTheme}
                onSync={manualSync}
                onCollectionChange={changeCollection}
                onReload={reloadUserData}
                onCheckUpdate={() => checkForUpdate(false)}
                updateInstallState={updateInstallState}
                onInstallUpdate={nativeUpdateSupported ? handleInstallUpdate : null}
                notify={notify}
              />
            ) : null}
          </div>
        </main>

        <nav className="tabbar" aria-label="主导航">
          <div className="tabbar-inner">
            {TABS.map(({ key, label, Icon }) => {
              const active = tab === key;
              const badge = key === 'wishlist' ? wishlistHitCount : 0;
              return (
                <button
                  key={key}
                  type="button"
                  className={`tab ${active ? 'is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  aria-label={badge > 0 ? `${label}，${badge} 个命中` : label}
                  onClick={() => setTab(key)}
                >
                  <span className="tab-icon">
                    <Icon size={21} strokeWidth={active ? 2.2 : 1.9} aria-hidden="true" />
                    {badge > 0 ? (
                      <span className="tab-badge" aria-hidden="true">
                        {badge > 99 ? '99+' : badge}
                      </span>
                    ) : null}
                  </span>
                  <span className="tab-label">{label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>

      {toast ? (
        <div className={`toast is-${toast.tone}`} role="status" key={toast.id}>
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}

/** 平板横屏侧边栏：顶部红条品牌 + 4 个纵向大触控 Tab（含心愿单徽标）+ 底部版本芯片。 */
function Sidebar({
  tab,
  wishlistHitCount,
  onSelect,
}: {
  tab: TabKey;
  wishlistHitCount: number;
  onSelect: (next: TabKey) => void;
}) {
  return (
    <aside className="sidebar" aria-label="侧边导航">
      <div className="sidebar-brand">
        <span className="sidebar-brand-mark" aria-hidden="true" />
        <span className="sidebar-brand-text">
          <strong>卡带雷达</strong>
          <span>移动查价工作台</span>
        </span>
      </div>
      <nav className="sidebar-nav" aria-label="主导航">
        {TABS.map(({ key, label, Icon }) => {
          const active = tab === key;
          const badge = key === 'wishlist' ? wishlistHitCount : 0;
          return (
            <button
              key={key}
              type="button"
              className={`sidebar-tab ${active ? 'is-active' : ''}`}
              aria-current={active ? 'page' : undefined}
              aria-label={badge > 0 ? `${label}，${badge} 个命中` : label}
              onClick={() => onSelect(key)}
            >
              <span className="sidebar-tab-icon">
                <Icon size={22} strokeWidth={active ? 2.2 : 1.9} aria-hidden="true" />
              </span>
              <span className="sidebar-tab-label">{label}</span>
              {badge > 0 ? (
                <span className="sidebar-badge" aria-hidden="true">
                  {badge > 99 ? '99+' : badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>
      <div className="sidebar-foot">
        <span className="version-chip">v{APP_VERSION}</span>
        <span className="sidebar-foot-note">本机数据 · 不下单</span>
      </div>
    </aside>
  );
}

function Topbar() {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-text">
            <strong>卡带雷达</strong>
            <span>移动查价工作台</span>
          </span>
        </div>
        <span className="version-chip">v{APP_VERSION}</span>
      </div>
    </header>
  );
}
