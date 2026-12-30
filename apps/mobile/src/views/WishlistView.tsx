/**
 * 心愿单页：目标价命中判断、Android 后台盯价配置与可选 Webhook 推送。
 *
 * 后台检查与通知调度完全交给原生 WorkManager；网页预览只展示配置与降级提示。
 * Webhook 地址只保存在本机，不写进备份，也不参与任何公开快照。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Pencil,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_CLOUD_URL,
  getPriceWatchStatus,
  isNativeApp,
  requestNotificationPermission,
  runPriceWatchCheckNow,
  testPriceWatchWebhook,
  type PriceWatchStatus,
} from '../bridge/native.ts';
import { validateWebhookUrl } from '../core/alerts.ts';
import { estimateMobilePrice } from '../core/estimator.ts';
import type {
  MobileAlertConfig,
  MobileAlertHit,
  MobileGameSummary,
  MobileWebhookFormat,
  MobileWishlistItem,
  MobileWallet,
} from '../core/types.ts';
import {
  EmptyState,
  formatDateTime,
  formatPrice,
  formatRelative,
  type NoticeHandler,
} from './shared.tsx';

const INTERVAL_OPTIONS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 30, label: '30 分钟' },
  { minutes: 60, label: '1 小时' },
  { minutes: 180, label: '3 小时' },
  { minutes: 360, label: '6 小时' },
];

const WEBHOOK_OPTIONS: ReadonlyArray<{ format: MobileWebhookFormat; label: string; hint: string }> = [
  { format: 'bark', label: 'Bark', hint: 'iOS 推送' },
  { format: 'feishu', label: '飞书', hint: '自定义机器人' },
  { format: 'dingtalk', label: '钉钉', hint: '自定义机器人' },
  { format: 'generic', label: '通用 HTTPS', hint: 'JSON POST' },
];

export interface WishlistViewProps {
  games: MobileGameSummary[];
  wallet: MobileWallet | null;
  wishlist: MobileWishlistItem[];
  alertConfig: MobileAlertConfig;
  alertHits: MobileAlertHit[];
  onSaveWishlist: (item: MobileWishlistItem) => Promise<void>;
  onRemoveWishlist: (slug: string) => Promise<void>;
  onUpdateAlertConfig: (
    next: MobileAlertConfig,
  ) => Promise<{ scheduled: boolean; message?: string }>;
  onRefreshHits: () => Promise<void>;
  notify: NoticeHandler;
}

export function WishlistView({
  games,
  wallet,
  wishlist,
  alertConfig,
  alertHits,
  onSaveWishlist,
  onRemoveWishlist,
  onUpdateAlertConfig,
  onRefreshHits,
  notify,
}: WishlistViewProps) {
  const native = isNativeApp();
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [targetDraft, setTargetDraft] = useState('');
  const [pendingRemove, setPendingRemove] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const [watchStatus, setWatchStatus] = useState<PriceWatchStatus | null>(null);
  const [watchMessage, setWatchMessage] = useState('');
  const [busy, setBusy] = useState<'config' | 'permission' | 'check' | null>(null);
  const [webhookFormat, setWebhookFormat] = useState<MobileWebhookFormat>(alertConfig.webhookFormat);
  const [webhookUrl, setWebhookUrl] = useState(alertConfig.webhookUrl);
  const [webhookError, setWebhookError] = useState('');
  const [webhookBusy, setWebhookBusy] = useState<'save' | 'test' | null>(null);

  useEffect(() => {
    let alive = true;
    async function loadStatus() {
      const status = await getPriceWatchStatus();
      if (!alive) return;
      if ('scheduled' in status) {
        setWatchStatus(status);
        setWatchMessage('');
      } else {
        setWatchStatus(null);
        setWatchMessage(status.message);
      }
    }
    void loadStatus();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setWebhookFormat(alertConfig.webhookFormat);
    setWebhookUrl(alertConfig.webhookUrl);
  }, [alertConfig.webhookFormat, alertConfig.webhookUrl]);

  const gamesBySlug = useMemo(() => new Map(games.map((game) => [game.slug, game])), [games]);

  const rows = useMemo(() => {
    return wishlist.map((item) => {
      const game = gamesBySlug.get(item.slug) ?? null;
      const quote = game?.bestOffer?.finalPrice ?? game?.price?.finalPrice ?? null;
      const estimate = estimateMobilePrice(quote, wallet);
      const reference = estimate.finalPrice ?? quote;
      const hit = reference != null && reference <= item.targetPrice;
      return { item, game, quote, estimate, reference, hit };
    });
  }, [wishlist, gamesBySlug, wallet]);

  const hitCount = rows.filter((row) => row.hit).length;
  const recentHits = useMemo(
    () =>
      alertHits
        .slice()
        .sort((left, right) => right.hitAt.localeCompare(left.hitAt))
        .slice(0, 20),
    [alertHits],
  );

  const webhookValidation = webhookUrl.trim() ? validateWebhookUrl(webhookUrl) : null;
  const intervalOptions = INTERVAL_OPTIONS.some((option) => option.minutes === alertConfig.intervalMinutes)
    ? INTERVAL_OPTIONS
    : [
        ...INTERVAL_OPTIONS,
        { minutes: alertConfig.intervalMinutes, label: `${alertConfig.intervalMinutes} 分钟` },
      ].sort((left, right) => left.minutes - right.minutes);

  async function refreshWatchStatus() {
    const status = await getPriceWatchStatus();
    if ('scheduled' in status) {
      setWatchStatus(status);
    } else {
      setWatchStatus(null);
      setWatchMessage(status.message);
    }
  }

  async function applyConfig(next: MobileAlertConfig, successText: string) {
    setBusy('config');
    setWatchMessage('');
    try {
      const result = await onUpdateAlertConfig(next);
      if (result.message) setWatchMessage(result.message);
      notify(
        result.scheduled ? `${successText}，后台检查已同步` : successText,
        result.message ? 'warn' : 'ok',
      );
      await refreshWatchStatus();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handlePermission() {
    setBusy('permission');
    try {
      const result = await requestNotificationPermission();
      setWatchMessage(result.message);
      notify(result.message, result.granted ? 'ok' : 'warn');
      await refreshWatchStatus();
    } finally {
      setBusy(null);
    }
  }

  async function handleCheckNow() {
    setBusy('check');
    try {
      // 手动检查同样把最新云端地址与精简心愿单注入原生侧，避免读到过期的 SharedPreferences。
      const result = await runPriceWatchCheckNow({ cloudUrl: DEFAULT_CLOUD_URL, wishlist });
      setWatchMessage(result.message);
      await onRefreshHits();
      notify(result.message, result.hits > 0 ? 'warn' : result.checked > 0 ? 'ok' : 'warn');
      await refreshWatchStatus();
    } finally {
      setBusy(null);
    }
  }

  function beginEdit(item: MobileWishlistItem) {
    setEditingSlug(item.slug);
    setTargetDraft(String(item.targetPrice));
    setFormError('');
    setPendingRemove(null);
  }

  async function saveTarget(item: MobileWishlistItem) {
    const target = Number(targetDraft);
    if (!Number.isFinite(target) || target <= 0 || target > 100_000) {
      setFormError('目标价需要是 1–100000 之间的数字');
      return;
    }
    await onSaveWishlist({
      ...item,
      targetPrice: Math.round(target * 100) / 100,
    });
    setEditingSlug(null);
    setFormError('');
    notify('已更新目标价', 'ok');
  }

  async function removeItem(slug: string) {
    if (pendingRemove !== slug) {
      setPendingRemove(slug);
      return;
    }
    await onRemoveWishlist(slug);
    setPendingRemove(null);
    notify('已移出心愿单', 'ok');
  }

  async function saveWebhook() {
    if (webhookUrl.trim() && !webhookValidation?.ok) {
      setWebhookError(
        webhookValidation && !webhookValidation.ok ? webhookValidation.reason : 'Webhook 地址不合法',
      );
      return;
    }
    setWebhookBusy('save');
    setWebhookError('');
    try {
      const next: MobileAlertConfig = {
        ...alertConfig,
        webhookFormat,
        webhookUrl: webhookUrl.trim(),
      };
      const result = await onUpdateAlertConfig(next);
      notify(result.message ?? '推送设置已保存，只存本机', result.message ? 'warn' : 'ok');
      await refreshWatchStatus();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setWebhookBusy(null);
    }
  }

  async function testWebhook() {
    const validation = validateWebhookUrl(webhookUrl);
    if (!validation.ok) {
      setWebhookError(validation.reason);
      return;
    }
    setWebhookBusy('test');
    setWebhookError('');
    try {
      // 原生 Android 走插件后台线程发包（零 CORS），浏览器预览才回退到 fetch。
      const result = await testPriceWatchWebhook(webhookFormat, validation.url);
      if (result.ok) notify(result.message, 'ok');
      else {
        setWebhookError(result.message);
        notify(result.message, 'error');
      }
    } finally {
      setWebhookBusy(null);
    }
  }

  return (
    <section className="view" aria-label="心愿单">
      <div className="page-intro">
        <div>
          <p className="eyebrow">降价提醒</p>
          <h1>心愿单</h1>
        </div>
        <span className={`tag ${hitCount > 0 ? 'tag-yellow' : 'tag-muted'}`}>{hitCount} 个命中</span>
      </div>

      <div className="wishlist-layout">
        <div className="wishlist-primary">
          {rows.length === 0 ? (
            <EmptyState
              title="心愿单还是空的"
              description="去「查价」页打开任意游戏详情，设定目标价后，后台检查命中会在这里记录。"
            />
          ) : (
            <ul className="wish-list">
          {rows.map(({ item, game, quote, estimate, reference, hit }) => (
            <li key={item.slug} className={`wish-item ${hit ? 'is-hit' : ''}`}>
              <div className="wish-head">
                <div className="wish-title">
                  <h3>{game?.titleZh ?? item.slug}</h3>
                  <span>{game?.titleOriginal ?? '本机未找到这款游戏'}</span>
                </div>
                <span className={`tag ${hit ? 'tag-ok' : quote == null ? 'tag-muted' : 'tag-warn'}`}>
                  {hit ? '已跌破目标价' : quote == null ? '暂无近期报价' : '未到目标价'}
                </span>
              </div>

              <div className="wish-prices">
                <div>
                  <span>48h 最低</span>
                  <strong>{formatPrice(quote)}</strong>
                </div>
                <div>
                  <span>券后预估</span>
                  <strong>{formatPrice(estimate.finalPrice)}</strong>
                </div>
                <div>
                  <span>目标价</span>
                  <strong>{formatPrice(item.targetPrice)}</strong>
                </div>
              </div>

              {reference != null ? (
                <p className="wish-basis">
                  {hit
                    ? `参考价 ${formatPrice(reference)}，低于目标 ${formatPrice(item.targetPrice - reference)}`
                    : `离目标价还差 ${formatPrice(reference - item.targetPrice)}`}
                  {estimate.savings > 0 ? ' · 已按本机券包估算' : ''}
                </p>
              ) : (
                <p className="wish-basis">48 小时内没有有效报价，暂时无法判断是否命中。</p>
              )}

              {editingSlug === item.slug ? (
                <form
                  className="inline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveTarget(item);
                  }}
                >
                  <label className="field">
                    <span>新的目标价（元）</span>
                    <input
                      type="number"
                      inputMode="decimal"
                      min="1"
                      max="100000"
                      step="0.01"
                      value={targetDraft}
                      onChange={(event) => setTargetDraft(event.target.value)}
                      required
                    />
                  </label>
                  {formError ? <p className="form-error" role="alert">{formError}</p> : null}
                  <div className="inline-actions">
                    <button type="submit" className="button button-primary">
                      保存目标价
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => {
                        setEditingSlug(null);
                        setFormError('');
                      }}
                    >
                      取消
                    </button>
                  </div>
                </form>
              ) : (
                <div className="inline-actions">
                  <button type="button" className="button button-quiet" onClick={() => beginEdit(item)}>
                    <Pencil size={15} aria-hidden="true" />
                    修改目标价
                  </button>
                  <button
                    type="button"
                    className={`button button-quiet ${pendingRemove === item.slug ? 'is-danger' : ''}`}
                    onClick={() => void removeItem(item.slug)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    {pendingRemove === item.slug ? '再点一次移除' : '移除'}
                  </button>
                </div>
              )}
            </li>
          ))}
            </ul>
          )}
        </div>

        <div className="wishlist-secondary">
      <section className="panel">
        <div className="section-head">
          <h2>Android 后台定时盯价</h2>
          <span>{native ? 'WorkManager' : '仅原生可用'}</span>
        </div>

        <div className="switch-row">
          <div className="switch-copy">
            <strong>后台检查心愿单</strong>
            <span>按间隔读取 48h 有效报价，跌破目标价时发系统通知。</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={alertConfig.enabled}
            aria-label="后台检查心愿单"
            className={`switch ${alertConfig.enabled ? 'is-on' : ''}`}
            disabled={busy !== null}
            onClick={() =>
              void applyConfig(
                { ...alertConfig, enabled: !alertConfig.enabled },
                alertConfig.enabled ? '已关闭后台检查' : '已开启后台检查',
              )
            }
          >
            <span />
          </button>
        </div>

        <div className="field">
          <span>检查间隔</span>
          <div className="chip-row">
            {intervalOptions.map((option) => (
              <button
                key={option.minutes}
                type="button"
                className={`chip ${alertConfig.intervalMinutes === option.minutes ? 'is-active' : ''}`}
                aria-pressed={alertConfig.intervalMinutes === option.minutes}
                disabled={busy !== null}
                onClick={() =>
                  void applyConfig(
                    { ...alertConfig, intervalMinutes: option.minutes },
                    `检查间隔已改为 ${option.label}`,
                  )
                }
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="watch-status">
          <div>
            <span>调度状态</span>
            <strong>{watchStatus ? (watchStatus.scheduled ? '已排程' : '未排程') : '未读取到'}</strong>
          </div>
          <div>
            <span>上次检查</span>
            <strong>{formatRelative(watchStatus?.lastRunAt)}</strong>
          </div>
          <div>
            <span>下次检查</span>
            <strong>{formatDateTime(watchStatus?.nextRunAt)}</strong>
          </div>
          <div>
            <span>通知权限</span>
            <strong>
              {watchStatus ? (watchStatus.notificationsEnabled ? '已开启' : '未开启') : '—'}
            </strong>
          </div>
        </div>

        {watchMessage ? <p className="inline-alert is-soft">{watchMessage}</p> : null}

        <div className="inline-actions">
          <button
            type="button"
            className="button"
            disabled={busy !== null}
            onClick={() => void handlePermission()}
          >
            <Bell size={16} aria-hidden="true" />
            {busy === 'permission' ? '请求中…' : '申请通知权限'}
          </button>
          <button
            type="button"
            className="button button-primary"
            disabled={busy !== null}
            onClick={() => void handleCheckNow()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {busy === 'check' ? '检查中…' : '立即检查一次'}
          </button>
        </div>

        <p className="fine-print">
          后台检查由 Android 系统调度，省电模式或厂商限制可能延后；命中记录按「游戏 + 当天」去重。应用不会在后台下单或支付。
        </p>
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>可选 Webhook 推送</h2>
          <span>只存本机</span>
        </div>

        <div className="field">
          <span>推送格式</span>
          <div className="segmented is-wrap">
            {WEBHOOK_OPTIONS.map((option) => (
              <button
                key={option.format}
                type="button"
                className={webhookFormat === option.format ? 'is-active' : ''}
                aria-pressed={webhookFormat === option.format}
                onClick={() => setWebhookFormat(option.format)}
              >
                {option.label}
                <small>{option.hint}</small>
              </button>
            ))}
          </div>
        </div>

        <label className="field">
          <span>Webhook 地址</span>
          <input
            type="url"
            inputMode="url"
            value={webhookUrl}
            onChange={(event) => {
              setWebhookUrl(event.target.value);
              setWebhookError('');
            }}
            placeholder="https://example.com/webhook"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {webhookUrl.trim() ? (
          webhookValidation?.ok ? (
            <p className="field-hint is-ok">
              <CheckCircle2 size={14} aria-hidden="true" /> 地址通过校验，只允许 https 公网地址
            </p>
          ) : (
            <p className="field-hint is-error">
              <AlertTriangle size={14} aria-hidden="true" />
              {webhookValidation && !webhookValidation.ok ? webhookValidation.reason : '地址不合法'}
            </p>
          )
        ) : (
          <p className="field-hint">留空表示不启用 Webhook；地址只保存在本机，不写进备份。</p>
        )}
        {webhookError ? <p className="form-error" role="alert">{webhookError}</p> : null}

        <div className="inline-actions">
          <button
            type="button"
            className="button button-primary"
            disabled={webhookBusy !== null}
            onClick={() => void saveWebhook()}
          >
            {webhookBusy === 'save' ? '保存中…' : '保存推送设置'}
          </button>
          <button
            type="button"
            className="button"
            disabled={webhookBusy !== null}
            onClick={() => void testWebhook()}
          >
            <Send size={16} aria-hidden="true" />
            {webhookBusy === 'test' ? '发送中…' : '测试推送'}
          </button>
        </div>
        <p className="fine-print">
          <ShieldCheck size={14} aria-hidden="true" /> 只接受 https 公网地址，拒绝本机、回环与私网目标；载荷只含游戏名、目标价与当前参考价。
        </p>
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>降价命中历史</h2>
          <span>最近 {recentHits.length} 条</span>
        </div>
        {recentHits.length === 0 ? (
          <p className="section-empty">还没有命中记录。心愿单价格跌破目标价后会在这里留痕。</p>
        ) : (
          <ul className="hit-list">
            {recentHits.map((hit) => (
              <li key={`${hit.slug}:${hit.date}:${hit.hitAt}`}>
                <div className="hit-main">
                  <strong>{hit.titleZh ?? hit.slug}</strong>
                  <span>
                    参考价 {formatPrice(hit.price)} · 目标 {formatPrice(hit.targetPrice)}
                    {hit.basis === 'estimate' ? ' · 叠券估算' : ' · 当前报价'}
                  </span>
                </div>
                <span className="hit-time">{formatDateTime(hit.hitAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
        </div>
      </div>
    </section>
  );
}
