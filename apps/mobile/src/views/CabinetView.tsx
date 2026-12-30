/**
 * 收藏柜与设置页：实体卡带统计、增删改、备份导入导出、主题与更新检查。
 *
 * 备份格式与桌面端保持同构（collection / wishlist / wallet），导入前后都会做
 * 递归脱敏与结构校验；备份里不会出现登录态、Webhook 地址或任何凭证。
 */
import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  CheckCircle2,
  CloudDownload,
  Copy,
  Download,
  ExternalLink,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import type { CardType } from '@cardradar/shared';
import {
  exportSanitizedBackup,
  importSanitizedBackup,
  serializeBackup,
  type MobileTheme,
} from '../core/storage.ts';
import type { MobileUpdateCheckResult, MobileUpdateInfo } from '../core/updater.ts';
import type { UpdateInstallState } from '../bridge/native.ts';
import type {
  MobileCollectionItem,
  MobileCollectionStatus,
  MobileGameSummary,
} from '../core/types.ts';
import {
  APP_VERSION,
  CARD_TYPE_LABELS,
  COLLECTION_STATUS_LABELS,
  CoverImage,
  EmptyState,
  PLATFORM_LABELS,
  PUBLIC_REPO_URL,
  Sheet,
  formatDate,
  formatDateTime,
  formatPrice,
  formatRelative,
  localDateKey,
  type NoticeHandler,
} from './shared.tsx';

type CollectionFilter = 'all' | MobileCollectionStatus;

/** 与顶部更新条同口径的按钮文案。 */
function installButtonLabel(state: UpdateInstallState): string {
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

const FILTERS: ReadonlyArray<{ key: CollectionFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'playing', label: '在玩' },
  { key: 'backlog', label: '吃灰' },
  { key: 'beaten', label: '通关' },
  { key: 'sold', label: '已出' },
];

export interface CabinetViewProps {
  games: MobileGameSummary[];
  collection: MobileCollectionItem[];
  theme: MobileTheme;
  lastSyncedAt: string | null;
  syncing: boolean;
  updateInfo: MobileUpdateInfo | null;
  onThemeChange: (theme: MobileTheme) => Promise<void>;
  onSync: () => Promise<void>;
  onCollectionChange: (items: MobileCollectionItem[]) => Promise<void>;
  onReload: () => Promise<void>;
  onCheckUpdate: () => Promise<MobileUpdateCheckResult | null>;
  updateInstallState: UpdateInstallState;
  /** 原生 Android 下为 App 内一键安装；浏览器预览为 null，降级为直链下载。 */
  onInstallUpdate: (() => Promise<void>) | null;
  notify: NoticeHandler;
}

export function CabinetView({
  games,
  collection,
  theme,
  lastSyncedAt,
  syncing,
  updateInfo,
  onThemeChange,
  onSync,
  onCollectionChange,
  onReload,
  onCheckUpdate,
  updateInstallState,
  onInstallUpdate,
  notify,
}: CabinetViewProps) {
  const [filter, setFilter] = useState<CollectionFilter>('all');
  const [editor, setEditor] = useState<{ mode: 'add' | 'edit'; item: MobileCollectionItem | null } | null>(
    null,
  );
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportText, setExportText] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importNote, setImportNote] = useState('');
  const [updateBusy, setUpdateBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const gamesBySlug = useMemo(() => new Map(games.map((game) => [game.slug, game])), [games]);

  const stats = useMemo(() => {
    let held = 0;
    let investment = 0;
    let recovered = 0;
    for (const item of collection) {
      if (item.status !== 'sold') held += 1;
      investment += Number.isFinite(item.purchasePrice) ? item.purchasePrice : 0;
      if (typeof item.soldPrice === 'number' && Number.isFinite(item.soldPrice)) {
        recovered += item.soldPrice;
      }
    }
    return {
      held,
      investment,
      recovered,
      net: investment - recovered,
    };
  }, [collection]);

  const rows = useMemo(() => {
    return collection
      .filter((item) => filter === 'all' || item.status === filter)
      .slice()
      .sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
  }, [collection, filter]);

  async function saveEditor(item: MobileCollectionItem) {
    const exists = collection.some((entry) => entry.id === item.id);
    const next = exists
      ? collection.map((entry) => (entry.id === item.id ? item : entry))
      : [...collection, item];
    await onCollectionChange(next);
    setEditor(null);
    notify(exists ? '收藏条目已更新' : '已加入收藏柜', 'ok');
  }

  async function deleteItem(id: string) {
    if (pendingDeleteId !== id) {
      setPendingDeleteId(id);
      return;
    }
    await onCollectionChange(collection.filter((item) => item.id !== id));
    setPendingDeleteId(null);
    notify('已从收藏柜移除', 'ok');
  }

  async function handleExport() {
    setExportBusy(true);
    try {
      const payload = await exportSanitizedBackup();
      const text = serializeBackup(payload);
      setExportText(text);
      setExportOpen(true);

      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `cardradar-backup-${localDateKey()}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      notify('已生成脱敏备份；若浏览器没有开始下载，可在弹窗里复制 JSON', 'ok');
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setExportBusy(false);
    }
  }

  async function copyExport() {
    try {
      await navigator.clipboard.writeText(exportText);
      notify('备份 JSON 已复制到剪贴板', 'ok');
    } catch {
      notify('复制失败，请手动全选弹窗里的 JSON 文本', 'warn');
    }
  }

  async function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setImportBusy(true);
    setImportNote('');
    try {
      const text = await file.text();
      const result = await importSanitizedBackup(text);
      await onReload();
      const note = `导入完成：收藏柜 ${result.collection} 条，心愿单 ${result.wishlist} 条${
        result.wallet ? '，券包已合并' : ''
      }。`;
      setImportNote(note);
      notify(note, 'ok');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setImportNote(message);
      notify(message, 'error');
    } finally {
      setImportBusy(false);
      input.value = '';
    }
  }

  async function handleCheckUpdate() {
    setUpdateBusy(true);
    try {
      const result = await onCheckUpdate();
      if (!result) {
        notify('检查更新失败：请检查网络后重试', 'error');
        return;
      }
      if (!result.ok) {
        notify(result.error, 'error');
        return;
      }
      if (result.updateAvailable) {
        notify(`发现新版本 v${result.latestVersion}，可在顶部更新条一键下载并安装`, 'warn');
      } else {
        notify(`已是最新版本 v${APP_VERSION}`, 'ok');
      }
    } finally {
      setUpdateBusy(false);
    }
  }

  return (
    <section className="view" aria-label="收藏柜">
      <div className="page-intro">
        <div>
          <p className="eyebrow">实体卡带</p>
          <h1>收藏柜</h1>
        </div>
        <button
          type="button"
          className="button button-primary"
          onClick={() => setEditor({ mode: 'add', item: null })}
        >
          <Plus size={16} aria-hidden="true" />
          记一张
        </button>
      </div>

      <div className="stat-grid">
        <div className="stat-cell">
          <span>持有数</span>
          <strong>{stats.held}</strong>
          <small>不含已出</small>
        </div>
        <div className="stat-cell">
          <span>总投入</span>
          <strong>{formatPrice(stats.investment)}</strong>
          <small>{collection.length} 条记录</small>
        </div>
        <div className="stat-cell">
          <span>已回血</span>
          <strong>{formatPrice(stats.recovered)}</strong>
          <small>卖出金额</small>
        </div>
        <div className={`stat-cell ${stats.net > 0 ? 'is-cost' : 'is-ok'}`}>
          <span>净成本</span>
          <strong>{formatPrice(stats.net)}</strong>
          <small>总投入 − 已回血</small>
        </div>
      </div>

      <div className="filter-row is-wrap" role="group" aria-label="收藏状态筛选">
        {FILTERS.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`chip ${filter === item.key ? 'is-active' : ''}`}
            aria-pressed={filter === item.key}
            onClick={() => setFilter(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title={collection.length === 0 ? '收藏柜还是空的' : '这个状态下没有卡带'}
          description={
            collection.length === 0
              ? '记录购入价与状态，统计会立即算出来；也可以从游戏详情里一键收入。'
              : '切回「全部」看看，或给现有条目改一个状态。'
          }
          action={
            collection.length === 0 ? (
              <button
                type="button"
                className="button"
                onClick={() => setEditor({ mode: 'add', item: null })}
              >
                <Plus size={16} aria-hidden="true" />
                记一张卡带
              </button>
            ) : null
          }
        />
      ) : (
        <ul className="cabinet-list">
          {rows.map((item) => {
            const game = gamesBySlug.get(item.slug) ?? null;
            const sold = typeof item.soldPrice === 'number' ? item.soldPrice : null;
            return (
              <li key={item.id ?? `${item.slug}:${item.cardType}`} className="cabinet-item">
                <CoverImage src={game?.cover ?? null} alt={`${game?.titleZh ?? item.slug} 封面`} />
                <div className="cabinet-main">
                  <div className="cabinet-head">
                    <h3>{game?.titleZh ?? item.slug}</h3>
                    <span className={`tag tag-${collectionTone(item.status)}`}>
                      {COLLECTION_STATUS_LABELS[item.status]}
                    </span>
                  </div>
                  <p className="cabinet-meta">
                    {CARD_TYPE_LABELS[item.cardType]}
                    {game ? ` · ${PLATFORM_LABELS[game.platform]}` : ''}
                    {item.purchaseDate ? ` · 购入 ${formatDate(item.purchaseDate)}` : ''}
                  </p>
                  <div className="cabinet-prices">
                    <span>
                      购入 <strong>{formatPrice(item.purchasePrice)}</strong>
                    </span>
                    {sold != null ? (
                      <span>
                        卖出 <strong>{formatPrice(sold)}</strong>
                      </span>
                    ) : null}
                    {sold != null ? (
                      <span className={sold - item.purchasePrice >= 0 ? 'is-ok' : 'is-cost'}>
                        {sold - item.purchasePrice >= 0 ? '回血 +' : '净投入 '}
                        {formatPrice(Math.abs(sold - item.purchasePrice))}
                      </span>
                    ) : null}
                  </div>
                  {item.note ? <p className="cabinet-note">{item.note}</p> : null}
                  <div className="inline-actions">
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => setEditor({ mode: 'edit', item })}
                    >
                      <Pencil size={15} aria-hidden="true" />
                      编辑
                    </button>
                    <button
                      type="button"
                      className={`button button-quiet ${pendingDeleteId === item.id ? 'is-danger' : ''}`}
                      onClick={() => void deleteItem(item.id ?? `${item.slug}:${item.cardType}`)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                      {pendingDeleteId === item.id ? '再点一次删除' : '删除'}
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <section className="panel">
        <div className="section-head">
          <h2>数据与设置</h2>
          <span>全部在本机</span>
        </div>

        <div className="setting-row">
          <div>
            <strong>最新公开报价</strong>
            <span>{lastSyncedAt ? `最近同步 ${formatRelative(lastSyncedAt)}` : '还没有同步过'}</span>
          </div>
          <button
            type="button"
            className="button"
            disabled={syncing}
            onClick={() => void onSync()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {syncing ? '同步中…' : '立即同步'}
          </button>
        </div>

        <div className="setting-block">
          <div className="setting-copy">
            <strong>外观主题</strong>
            <span>跟随系统，或固定浅色 / 深色。</span>
          </div>
          <div className="segmented">
            <button
              type="button"
              className={theme === 'system' ? 'is-active' : ''}
              aria-pressed={theme === 'system'}
              onClick={() => void onThemeChange('system')}
            >
              <Monitor size={15} aria-hidden="true" /> 跟随
            </button>
            <button
              type="button"
              className={theme === 'light' ? 'is-active' : ''}
              aria-pressed={theme === 'light'}
              onClick={() => void onThemeChange('light')}
            >
              <Sun size={15} aria-hidden="true" /> 浅色
            </button>
            <button
              type="button"
              className={theme === 'dark' ? 'is-active' : ''}
              aria-pressed={theme === 'dark'}
              onClick={() => void onThemeChange('dark')}
            >
              <Moon size={15} aria-hidden="true" /> 深色
            </button>
          </div>
        </div>

        <div className="setting-block">
          <div className="setting-copy">
            <strong>JSON 备份</strong>
            <span>与桌面端格式互通；导出前递归剥离凭证，登录态、Webhook 地址与主题不会进备份。</span>
          </div>
          <div className="inline-actions">
            <button
              type="button"
              className="button"
              disabled={exportBusy}
              onClick={() => void handleExport()}
            >
              <Download size={16} aria-hidden="true" />
              {exportBusy ? '导出中…' : '导出备份'}
            </button>
            <button
              type="button"
              className="button"
              disabled={importBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={16} aria-hidden="true" />
              {importBusy ? '导入中…' : '导入备份'}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="visually-hidden"
              onChange={(event) => void handleImportFile(event)}
            />
          </div>
          {importNote ? <p className="field-hint is-ok">{importNote}</p> : null}
        </div>

        <div className="setting-block">
          <div className="setting-copy">
            <strong>Android 新版本</strong>
            <span>
              当前 v{APP_VERSION}
              {updateInfo ? ` · 可升级到 v${updateInfo.latestVersion}` : ' · 启动时会静默检查'}
            </span>
          </div>
          <div className="inline-actions">
            <button
              type="button"
              className="button"
              disabled={updateBusy}
              onClick={() => void handleCheckUpdate()}
            >
              <CloudDownload size={16} aria-hidden="true" />
              {updateBusy ? '检查中…' : '检查新版本'}
            </button>
            {updateInfo ? (
              onInstallUpdate ? (
                <button
                  type="button"
                  className="button button-primary"
                  disabled={isInstallBusy(updateInstallState)}
                  onClick={() => void onInstallUpdate()}
                >
                  <CloudDownload size={16} aria-hidden="true" />
                  {installButtonLabel(updateInstallState)}
                </button>
              ) : (
                <a
                  className="button button-primary"
                  href={updateInfo.downloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  下载新版 APK
                </a>
              )
            ) : null}
            {updateInfo ? (
              <a
                className="button button-quiet"
                href={updateInfo.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                发布说明
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            ) : null}
          </div>
          {updateInfo ? (
            <p className="field-hint is-ok">
              {updateInfo.mirrorPreferred ? '优先国内镜像' : 'GitHub Release'} · {updateInfo.filename}
            </p>
          ) : null}
          {updateInfo && onInstallUpdate && updateInstallState.message ? (
            <p className="field-hint">{updateInstallState.message}</p>
          ) : null}
        </div>

        <div className="about-box">
          <p>
            <ShieldCheck size={16} aria-hidden="true" /> MIT License · 开放源码
          </p>
          <p>
            登录态只留在本机 WebView；券包、心愿单与收藏柜存放在本机 IndexedDB；同步只拉取公开价格快照。备份经递归脱敏，不含任何凭证。
          </p>
          <a href={PUBLIC_REPO_URL} target="_blank" rel="noopener noreferrer" className="text-link">
            查看开源仓库
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        </div>
      </section>

      <Sheet
        open={exportOpen}
        title="JSON 备份"
        description="已递归脱敏；可直接粘贴到桌面端导入。"
        onClose={() => setExportOpen(false)}
      >
        <textarea
          className="backup-text"
          value={exportText}
          readOnly
          rows={14}
          aria-label="备份 JSON 文本"
        />
        <div className="inline-actions">
          <button type="button" className="button button-primary" onClick={() => void copyExport()}>
            <Copy size={16} aria-hidden="true" />
            复制 JSON
          </button>
          <button type="button" className="button button-quiet" onClick={() => setExportOpen(false)}>
            关闭
          </button>
        </div>
        <p className="fine-print">
          包含 collection / wishlist / wallet 三部分，version 为 1；不包含登录态、Webhook 地址、主题与任何日志。
        </p>
      </Sheet>

      {editor ? (
        <CollectionEditorSheet
          key={editor.mode === 'edit' ? editor.item?.id ?? 'edit' : 'add'}
          mode={editor.mode}
          initial={editor.item}
          games={games}
          onClose={() => setEditor(null)}
          onSave={saveEditor}
        />
      ) : null}
    </section>
  );
}

function collectionTone(status: MobileCollectionStatus): string {
  if (status === 'playing') return 'ok';
  if (status === 'beaten') return 'red';
  if (status === 'sold') return 'muted';
  return 'warn';
}

interface CollectionEditorSheetProps {
  mode: 'add' | 'edit';
  initial: MobileCollectionItem | null;
  games: MobileGameSummary[];
  onClose: () => void;
  onSave: (item: MobileCollectionItem) => Promise<void>;
}

function CollectionEditorSheet({
  mode,
  initial,
  games,
  onClose,
  onSave,
}: CollectionEditorSheetProps) {
  const sortedGames = useMemo(
    () => games.slice().sort((left, right) => left.titleZh.localeCompare(right.titleZh, 'zh-Hans-CN')),
    [games],
  );
  const [slug, setSlug] = useState(initial?.slug ?? sortedGames[0]?.slug ?? '');
  const [purchasePrice, setPurchasePrice] = useState(initial ? String(initial.purchasePrice) : '');
  const [soldPrice, setSoldPrice] = useState(
    initial?.soldPrice != null ? String(initial.soldPrice) : '',
  );
  const [cardType, setCardType] = useState<CardType>(
    initial?.cardType ?? sortedGames.find((game) => game.slug === slug)?.cardType ?? 'ns1',
  );
  const [status, setStatus] = useState<MobileCollectionStatus>(initial?.status ?? 'backlog');
  const [purchaseDate, setPurchaseDate] = useState(initial?.purchaseDate ?? localDateKey());
  const [soldDate, setSoldDate] = useState(initial?.soldDate ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const slugOptions = useMemo(() => {
    if (!slug || sortedGames.some((game) => game.slug === slug)) return sortedGames;
    return [
      ...sortedGames,
      {
        id: `local:${slug}`,
        slug,
        titleZh: `${slug}（本机目录未收录）`,
        titleOriginal: '',
        platform: 'switch' as const,
        cardType: null,
        cardTypes: [],
        cover: null,
        releaseDate: null,
        price: null,
        bestOffer: null,
        offers: [],
        eshop: [],
        dailyHistory: [],
      },
    ];
  }, [slug, sortedGames]);

  async function submit() {
    if (!slug) {
      setError('请选择一张卡带');
      return;
    }
    const purchase = Number(purchasePrice);
    if (!Number.isFinite(purchase) || purchase < 0 || purchase > 100_000) {
      setError('购入价需要是 0–100000 之间的数字');
      return;
    }
    let sold: number | null = null;
    if (soldPrice.trim()) {
      const value = Number(soldPrice);
      if (!Number.isFinite(value) || value < 0 || value > 100_000) {
        setError('卖出价需要是 0–100000 之间的数字，留空表示未卖');
        return;
      }
      sold = Math.round(value * 100) / 100;
    }
    if (status === 'sold' && sold == null) {
      setError('状态是「已出」时请填写卖出价');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const now = new Date();
      const item: MobileCollectionItem = {
        id: initial?.id ?? `${slug}:${cardType}:${now.getTime()}`,
        slug,
        purchasePrice: Math.round(purchase * 100) / 100,
        purchaseDate: purchaseDate || undefined,
        cardType,
        status,
        updatedAt: now.toISOString(),
      };
      if (sold != null) {
        item.soldPrice = sold;
        item.soldDate = soldDate || localDateKey(now);
      }
      if (note.trim()) item.note = note.trim().slice(0, 240);
      await onSave(item);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open
      title={mode === 'add' ? '记一张卡带' : '编辑收藏条目'}
      description="购入价、卖出价与备注只保存在本机。"
      onClose={onClose}
    >
      <form
        className="inline-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span>游戏</span>
          <select
            value={slug}
            onChange={(event) => {
              const nextSlug = event.target.value;
              setSlug(nextSlug);
              const game = sortedGames.find((entry) => entry.slug === nextSlug);
              if (game?.cardType) setCardType(game.cardType);
            }}
            required
          >
            {slugOptions.map((game) => (
              <option key={game.slug} value={game.slug}>
                {game.titleZh}
              </option>
            ))}
          </select>
        </label>

        <div className="form-grid">
          <label className="field">
            <span>购入价（元）</span>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              max="100000"
              step="0.01"
              value={purchasePrice}
              onChange={(event) => setPurchasePrice(event.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>卡带形态</span>
            <select
              value={cardType}
              onChange={(event) => setCardType(event.target.value as CardType)}
            >
              {Object.entries(CARD_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>状态</span>
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value as MobileCollectionStatus)}
            >
              {Object.entries(COLLECTION_STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>购入日期</span>
            <input
              type="date"
              value={purchaseDate}
              onChange={(event) => setPurchaseDate(event.target.value)}
            />
          </label>
          <label className="field">
            <span>卖出价（元，可选）</span>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              max="100000"
              step="0.01"
              value={soldPrice}
              onChange={(event) => setSoldPrice(event.target.value)}
              placeholder="留空表示还没卖"
            />
          </label>
          <label className="field">
            <span>卖出日期（可选）</span>
            <input
              type="date"
              value={soldDate}
              onChange={(event) => setSoldDate(event.target.value)}
            />
          </label>
        </div>

        <label className="field">
          <span>备注（可选）</span>
          <textarea
            value={note}
            rows={3}
            maxLength={240}
            onChange={(event) => setNote(event.target.value)}
            placeholder="版本、渠道、成色或出给谁"
          />
        </label>

        {error ? <p className="form-error" role="alert">{error}</p> : null}

        <div className="inline-actions">
          <button type="submit" className="button button-primary" disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
          <button type="button" className="button button-quiet" onClick={onClose}>
            取消
          </button>
        </div>
      </form>

      {mode === 'edit' && initial?.updatedAt ? (
        <p className="fine-print">上次更新：{formatDateTime(initial.updatedAt)}</p>
      ) : null}
      <p className="fine-print">
        <CheckCircle2 size={14} aria-hidden="true" /> 统计口径：净成本 = 全部购入价 − 已填写的卖出价。
      </p>
    </Sheet>
  );
}
