/**
 * 领券页：内置拼多多领券助手的入口、会话状态、本机券包与领券日志。
 *
 * 安全边界固定为：不下单、不支付、遇安全验证即停手、登录态只留本机。
 * 页面本身没有任何商品或支付请求，打开领券浏览器是唯一会跳到外部的动作。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  ChevronRight,
  Egg,
  LogOut,
  Plus,
  ShieldCheck,
  Smartphone,
  Ticket,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  getPddSessionState,
  isNativeApp,
  logoutPddSession,
  openCouponBrowser,
  type NativePddSession,
  type OpenCouponBrowserResult,
} from '../bridge/native.ts';
import { buildMaskedAccountLabel, parseCouponCardsFromText } from '../core/pdd-guardrails.ts';
import { appendClaimLog, readClaimLogs } from '../core/storage.ts';
import type {
  MobileClaimEntry,
  MobileClaimLog,
  MobileCouponDiscountKind,
  MobileCouponItem,
  MobileCouponType,
  MobileWallet,
} from '../core/types.ts';
import {
  CLAIM_ENTRY_LABELS,
  COUPON_STATUS_LABELS,
  COUPON_TYPE_LABELS,
  EmptyState,
  Sheet,
  formatDate,
  formatDateTime,
  formatPrice,
  localDateKey,
  type NoticeHandler,
} from './shared.tsx';

interface EntryDefinition {
  entry: MobileClaimEntry;
  label: string;
  hint: string;
  Icon: typeof BadgeCheck;
}

const ENTRY_LIST: readonly EntryDefinition[] = [
  {
    entry: 'brand_subsidy_activity',
    label: '百亿补贴活动页',
    hint: '只领活动页上文案明确的免费券',
    Icon: BadgeCheck,
  },
  {
    entry: 'coupon_center',
    label: '领券中心',
    hint: '逐个领取可用的平台券',
    Icon: Ticket,
  },
  {
    entry: 'checkin_page',
    label: '每日签到',
    hint: '签到领红包，不碰付费月卡',
    Icon: CheckCircle2,
  },
  {
    entry: 'egg_smash_page',
    label: '超级满减 / 互动红包',
    hint: '官方满减专场与免费互动红包，遇付费弹窗即停',
    Icon: Egg,
  },
  {
    entry: 'personal_center',
    label: '拼多多登录页',
    hint: '扫码登录，登录态只留本机',
    Icon: Smartphone,
  },
];

const CLAIM_LOG_LABELS: Record<MobileClaimLog['status'], string> = {
  claimed: '已领取',
  already_claimed: '已领过',
  no_coupon_found: '未找到券',
  skipped: '已跳过',
  need_verify: '遇验证停手',
  failed: '失败',
};

type CouponDraft = {
  title: string;
  type: MobileCouponType;
  discountKind: MobileCouponDiscountKind;
  amount: string;
  percent: string;
  maxDiscount: string;
  threshold: string;
  validTo: string;
};

function defaultValidTo(): string {
  const date = new Date();
  date.setDate(date.getDate() + 7);
  return localDateKey(date);
}

function emptyDraft(): CouponDraft {
  return {
    title: '',
    type: 'promo_general',
    discountKind: 'fixed_amount',
    amount: '',
    percent: '',
    maxDiscount: '',
    threshold: '0',
    validTo: defaultValidTo(),
  };
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** 会话状态的展示文案与语气。 */
function sessionPresentation(session: NativePddSession | null, native: boolean) {
  if (!native) {
    return {
      tone: 'muted' as const,
      title: '功能受限',
      detail: '请在 Android App 内使用内置拼多多领券。',
    };
  }
  if (!session) {
    return { tone: 'muted' as const, title: '正在读取登录态…', detail: '只读取本机 WebView 的会话状态。' };
  }
  switch (session.state) {
    case 'LOGGED_IN':
      return {
        tone: 'ok' as const,
        title: '已登录',
        detail: session.accountLabel
          ? `账号 ${maskAccountLabel(session.accountLabel)}`
          : '登录态只保存在本机 WebView。',
      };
    case 'NEED_VERIFY':
      return {
        tone: 'warn' as const,
        title: '需人工完成安全验证',
        detail: session.message || '遇到滑块或安全验证，已停手，请手动完成后重试。',
      };
    case 'QR_READY':
    case 'SCANNING':
      return {
        tone: 'muted' as const,
        title: '等待登录',
        detail: session.message || '请在内置浏览器里完成扫码登录。',
      };
    case 'EXPIRED':
      return {
        tone: 'warn' as const,
        title: '登录已过期',
        detail: session.message || '重新打开登录页扫码即可。',
      };
    case 'IDLE':
    default:
      return {
        tone: 'muted' as const,
        title: '未登录',
        detail: session.message || '打开「拼多多登录页」扫码登录后即可领券。',
      };
  }
}

function maskAccountLabel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^pdd\*\*\*/i.test(trimmed)) return trimmed;
  return buildMaskedAccountLabel(trimmed);
}

/** 原生结果里可能附带的券面文本（字符串或带 title 的对象）都转成可解析文本。 */
function readCouponTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push(text);
      continue;
    }
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const pieces: string[] = [];
      for (const key of ['title', 'couponText', 'text', 'message']) {
        const field = record[key];
        if (typeof field === 'string' && field.trim()) pieces.push(field.trim());
      }
      if (typeof record.threshold === 'number') pieces.push(`满${record.threshold}可用`);
      if (typeof record.amount === 'number') pieces.push(`减${record.amount}`);
      if (typeof record.percent === 'number') pieces.push(`${record.percent}%`);
      const joined = pieces.join(' ');
      if (joined) out.push(joined);
    }
  }
  return out;
}

const CLAIM_STATUS_VALUES: ReadonlyArray<MobileClaimLog['status']> = [
  'claimed',
  'already_claimed',
  'need_verify',
  'failed',
  'skipped',
  'no_coupon_found',
];

const CLAIM_STATUS_FALLBACK_TEXT: Record<MobileClaimLog['status'], string> = {
  claimed: '已领取 1 张券',
  already_claimed: '页面显示这张券已经领过，本次没有重复领取',
  need_verify: '遇到安全验证，已停手，请手动完成验证后再试',
  failed: '本次领券动作失败',
  skipped: '已跳过，未做任何领取动作',
  no_coupon_found: '没有找到可领的券，已跳过',
};

/** 原生 `claimResults[].status` 归一化到本机领券日志的状态集合。 */
function normalizeClaimStatus(value: unknown): MobileClaimLog['status'] {
  if (typeof value !== 'string') return 'skipped';
  const status = value.trim().toLowerCase();
  return (CLAIM_STATUS_VALUES as readonly string[]).includes(status)
    ? (status as MobileClaimLog['status'])
    : 'skipped';
}

/** 原生入口 id 归一化到本机领券日志的入口集合（`login` 归到登录页）。 */
function normalizeClaimEntry(value: unknown, fallback: MobileClaimEntry): MobileClaimEntry {
  const entry = typeof value === 'string' ? value.trim().toLowerCase() : '';
  switch (entry) {
    case 'brand_subsidy_activity':
    case 'coupon_center':
    case 'checkin_page':
    case 'egg_smash_page':
    case 'monthly_card':
    case 'personal_center':
      return entry;
    case 'login':
      return 'personal_center';
    default:
      return fallback;
  }
}

function claimLogMessage(raw: { buttonText?: unknown; message?: unknown }, status: MobileClaimLog['status']): string {
  const buttonText = typeof raw.buttonText === 'string' ? raw.buttonText.trim() : '';
  const detail = typeof raw.message === 'string' ? raw.message.trim() : '';
  const pieces = [buttonText ? `按钮「${buttonText}」` : '', detail].filter(Boolean);
  return pieces.length > 0 ? pieces.join('；') : CLAIM_STATUS_FALLBACK_TEXT[status];
}

/** 原生结果里的时间戳非法时回退到当前时间，避免写坏本机日志。 */
function claimLogAt(value: unknown): string {
  if (typeof value !== 'string') return new Date().toISOString();
  const parsed = new Date(value.trim());
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function mergeCoupons(wallet: MobileWallet | null, incoming: MobileCouponItem[]): MobileWallet {
  const byId = new Map((wallet?.items ?? []).map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return {
    accountLabel: wallet?.accountLabel && wallet.accountLabel.trim() ? wallet.accountLabel : '本机券包',
    updatedAt: new Date().toISOString(),
    items: Array.from(byId.values()).slice(0, 100),
  };
}

export interface CouponsViewProps {
  wallet: MobileWallet | null;
  onWalletChange: (wallet: MobileWallet | null) => Promise<void>;
  notify: NoticeHandler;
}

export function CouponsView({ wallet, onWalletChange, notify }: CouponsViewProps) {
  const native = isNativeApp();
  const [session, setSession] = useState<NativePddSession | null>(null);
  const [logs, setLogs] = useState<MobileClaimLog[]>([]);
  const [busyEntry, setBusyEntry] = useState<MobileClaimEntry | null>(null);
  const [cruiseBusy, setCruiseBusy] = useState(false);
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState<CouponDraft>(emptyDraft);
  const [formError, setFormError] = useState('');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    async function load() {
      const [nextSession, nextLogs] = await Promise.all([getPddSessionState(), readClaimLogs()]);
      if (!alive) return;
      setSession(nextSession);
      setLogs(nextLogs);
    }
    void load();
    return () => {
      alive = false;
    };
  }, []);

  const presentation = sessionPresentation(session, native);
  const loggedIn = session?.state === 'LOGGED_IN';
  const items = wallet?.items ?? [];

  const todayLogs = useMemo(() => {
    const today = localDateKey();
    return logs
      .filter((log) => {
        const date = new Date(log.at);
        return !Number.isNaN(date.getTime()) && localDateKey(date) === today;
      })
      .slice()
      .sort((left, right) => right.at.localeCompare(left.at));
  }, [logs]);

  async function refreshSession() {
    const next = await getPddSessionState();
    setSession(next);
    return next;
  }

  async function handleEntry(
    entry: MobileClaimEntry,
    options?: { autoSweep?: boolean },
  ) {
    setBusyEntry(entry);
    setCruiseBusy(options?.autoSweep === true);
    setVerifyNotice(null);
    const logs: MobileClaimLog[] = [];
    let verifyMessage = '';
    try {
      const result = await openCouponBrowser(entry, options);
      if (!result.opened) {
        logs.push(buildLog(entry, 'failed', result.message || '内置浏览器没有打开'));
      } else {
        const runtime = result as OpenCouponBrowserResult & { alreadyClaimed?: boolean; status?: string };
        // 原生侧新契约是 rawCouponCards；旧实现只回传 coupons，这里保留回退读取。
        const couponTexts = readCouponTexts(result.rawCouponCards ?? runtime.coupons);
        const parsed = parseCouponCardsFromText(couponTexts, entry);
        const nextSession = await refreshSession();
        const needVerify = result.needVerify === true || nextSession.state === 'NEED_VERIFY';
        const verifyReason = typeof result.verifyReason === 'string' ? result.verifyReason.trim() : '';
        const alreadyClaimed =
          runtime.alreadyClaimed === true ||
          runtime.status === 'already_claimed' ||
          couponTexts.some((text) => /已领取|已领过/.test(text));

        if (parsed.length > 0) {
          await onWalletChange(mergeCoupons(wallet, parsed));
          notify(`已从${CLAIM_ENTRY_LABELS[entry]}合并 ${parsed.length} 张券到本机券包`, 'ok');
        }

        if (needVerify) {
          verifyMessage = verifyReason
            ? `需人工完成安全验证（${verifyReason}）：内置浏览器已停手，请手动完成验证后再试。`
            : '需人工完成安全验证：内置浏览器已停手，请手动完成验证后再试。';
          // 会话状态同步切到 NEED_VERIFY：顶部状态行与内联告警都必须醒目提示。
          setSession((current) => ({
            state: 'NEED_VERIFY',
            accountLabel: current?.accountLabel ?? null,
            message: verifyMessage,
          }));
          setVerifyNotice(verifyMessage);
        }

        const claimResults = Array.isArray(result.claimResults) ? result.claimResults : [];
        for (const raw of claimResults) {
          if (!raw || typeof raw !== 'object') continue;
          const status = normalizeClaimStatus(raw.status);
          const base = buildLog(entry, status, claimLogMessage(raw, status));
          logs.push({
            ...base,
            entry: normalizeClaimEntry(raw.entry, entry),
            at: claimLogAt(raw.at),
          });
        }

        if (logs.length === 0) {
          if (needVerify) {
            logs.push(
              buildLog(
                entry,
                'need_verify',
                '内置浏览器遇到安全验证，已停手。请手动完成验证后再试，不会自动拖拽或重试。',
              ),
            );
          } else if (parsed.length > 0) {
            logs.push(buildLog(entry, 'claimed', `已合并 ${parsed.length} 张券到本机券包`));
          } else if (alreadyClaimed) {
            logs.push(buildLog(entry, 'already_claimed', '页面显示这张券已经领过，本次没有重复领取。'));
          } else if (result.message) {
            logs.push(buildLog(entry, 'skipped', result.message));
          } else {
            logs.push(
              buildLog(
                entry,
                'skipped',
                `已打开${CLAIM_ENTRY_LABELS[entry]}，请在内置浏览器里手动完成领取，结果会在下次返回时核对。`,
              ),
            );
          }
        }
      }
    } catch (error) {
      logs.push(
        buildLog(
          entry,
          'failed',
          `打开领券浏览器失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    } finally {
      setBusyEntry(null);
      setCruiseBusy(false);
    }

    for (const log of logs) await appendClaimLog(log);
    setLogs((current) => [...current, ...logs].slice(-200));

    const primary = logs.find((log) => log.status === 'failed') ?? logs[0];
    if (verifyMessage) {
      // 安全验证优先于任何领券结果提示，避免被“已跳过”之类的文案盖掉。
      notify(verifyMessage, 'warn');
    } else if (primary) {
      const tone =
        primary.status === 'need_verify' ? 'warn' : primary.status === 'failed' ? 'error' : 'ok';
      notify(primary.message, tone);
    }
  }

  async function handleLogout() {
    setBusyEntry(null);
    const result = await logoutPddSession();
    await refreshSession();
    setVerifyNotice(null);
    notify(result.message, result.ok ? 'ok' : 'warn');
  }

  async function removeCoupon(id: string) {
    if (!wallet) return;
    if (pendingDeleteId !== id) {
      setPendingDeleteId(id);
      return;
    }
    const next: MobileWallet = {
      ...wallet,
      updatedAt: new Date().toISOString(),
      items: wallet.items.filter((item) => item.id !== id),
    };
    await onWalletChange(next);
    setPendingDeleteId(null);
    notify('已从本机券包删除这张券', 'ok');
  }

  function openAddSheet() {
    setDraft(emptyDraft());
    setFormError('');
    setAddOpen(true);
  }

  async function saveDraft() {
    const title = draft.title.trim();
    if (!title) {
      setFormError('请填写券面标题');
      return;
    }
    const threshold = Number(draft.threshold);
    if (!Number.isFinite(threshold) || threshold < 0) {
      setFormError('使用门槛需要是不小于 0 的数字');
      return;
    }
    let amount: number | null = null;
    let percent: number | null = null;
    let maxDiscount: number | null = null;
    if (draft.discountKind === 'fixed_amount') {
      const value = Number(draft.amount);
      if (!Number.isFinite(value) || value <= 0) {
        setFormError('满减金额需要大于 0');
        return;
      }
      amount = round2(value);
    } else {
      const value = Number(draft.percent);
      if (!Number.isFinite(value) || value <= 0 || value > 100) {
        setFormError('优惠百分比需要在 0–100 之间（填 10 表示减 10%）');
        return;
      }
      percent = round2(value);
      if (draft.maxDiscount.trim()) {
        const max = Number(draft.maxDiscount);
        if (!Number.isFinite(max) || max <= 0) {
          setFormError('最高抵扣需要大于 0，留空表示不封顶');
          return;
        }
        maxDiscount = round2(max);
      }
    }
    const validToDate = new Date(`${draft.validTo}T23:59:59.999`);
    if (Number.isNaN(validToDate.getTime())) {
      setFormError('请选择有效期');
      return;
    }
    const coupon: MobileCouponItem = {
      id: `manual:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`,
      type: draft.type,
      title: title.slice(0, 120),
      discountKind: draft.discountKind,
      amount,
      percent,
      maxDiscount,
      threshold: round2(threshold),
      scope:
        draft.type === 'shop'
          ? 'shop'
          : draft.type === 'regional'
            ? 'region'
            : 'all',
      scopeRefs: [],
      regionCode: null,
      shopId: null,
      validFrom: new Date().toISOString(),
      validTo: validToDate.toISOString(),
      claimedAt: new Date().toISOString(),
      status: 'available',
      sourceEntry: 'coupon_center',
      stackable: draft.type !== 'platform_subsidy',
      requiresVerify: false,
    };
    await onWalletChange(mergeCoupons(wallet, [coupon]));
    setAddOpen(false);
    notify('已手动添加一张券，券后价会立即重算', 'ok');
  }

  return (
    <section className="view" aria-label="领券">
      <div className="coupons-layout">
        <div className="coupons-primary">
          <div className="assistant-card">
        <div className="assistant-head">
          <div>
            <p className="eyebrow">内置领券助手</p>
            <h1>拼多多优惠券</h1>
          </div>
          <span className={`tag ${native ? 'tag-ok' : 'tag-muted'}`}>
            {native ? 'Android 原生' : '浏览器预览'}
          </span>
        </div>

        <div className="session-row">
          <span className={`status-dot is-${presentation.tone}`} />
          <div className="session-text">
            <strong>{presentation.title}</strong>
            <span>{presentation.detail}</span>
          </div>
          {native && !loggedIn ? (
            <button
              type="button"
              className="button button-primary session-action"
              disabled={busyEntry !== null}
              onClick={() => void handleEntry('personal_center')}
            >
              {busyEntry === 'personal_center' ? '打开中…' : '去登录'}
            </button>
          ) : null}
          {native && loggedIn ? (
            <button type="button" className="icon-button" onClick={() => void handleLogout()} aria-label="退出拼多多登录">
              <LogOut size={18} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {session?.message && session.state === 'NEED_VERIFY' ? (
          <p className="inline-alert" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            {session.message}
          </p>
        ) : null}
        {verifyNotice ? (
          <p className="inline-alert" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            {verifyNotice}
          </p>
        ) : null}

        <ul className="safety-list">
          <li>不下单</li>
          <li>不支付</li>
          <li>遇验证即停</li>
          <li>登录态留本机</li>
        </ul>

          </div>

          <section className="panel">
            <div className="section-head">
              <h2>领券入口</h2>
              <span>单次单点 · 5 个入口</span>
            </div>
            <button
              type="button"
              className="button button-primary button-block cruise-button"
              disabled={busyEntry !== null}
              onClick={() => {
                // 未登录时主按钮只做一件事：先把账号登进内置浏览器，再谈巡航。
                if (native && !loggedIn) {
                  void handleEntry('personal_center');
                  return;
                }
                void handleEntry('brand_subsidy_activity', { autoSweep: true });
              }}
            >
              <Zap size={17} aria-hidden="true" />
              {native && !loggedIn
                ? busyEntry === 'personal_center'
                  ? '打开中…'
                  : '先登录拼多多账号'
                : cruiseBusy
                  ? '正在依次巡航 4 个入口…'
                  : '一键巡航领全部免费券'}
            </button>
            <p className="fine-print">
              {native && !loggedIn
                ? '登录拼多多后，即可一键依次巡航百亿补贴 → 领券中心 → 每日签到 → 超级满减，逐页领取通过护栏校验的免费券。'
                : '依次打开百亿补贴 → 领券中心 → 每日签到 → 超级满减，逐页领取通过护栏校验的免费券；未登录或遇到安全验证会立即停手。'}
            </p>
            <div className="entry-list">
              {ENTRY_LIST.map(({ entry, label, hint, Icon }) => (
                <button
                  key={entry}
                  type="button"
                  className="entry-button"
                  disabled={busyEntry !== null}
                  onClick={() => void handleEntry(entry)}
                >
                  <span className="entry-icon">
                    <Icon size={20} strokeWidth={2} aria-hidden="true" />
                  </span>
                  <span className="entry-text">
                    <strong>{label}</strong>
                    <span>{hint}</span>
                  </span>
                  <span className="entry-tail">
                    {busyEntry === entry ? '打开中…' : <ChevronRight size={18} aria-hidden="true" />}
                  </span>
                </button>
              ))}
            </div>
            <p className="fine-print">
              只点击「立即领取 / 免费领取」这类明确免费按钮；支付、下单、月卡、会员、积分兑换与购物车一律不点。每页最多 12 次，遇验证即停。
            </p>
          </section>
        </div>

        <div className="coupons-secondary">
      <section className="panel">
        <div className="section-head">
          <h2>本机可用券包</h2>
          <span>{items.length} 张</span>
        </div>
        {items.length === 0 ? (
          <EmptyState
            title="券包还是空的"
            description="领到的券会自动合并进来；也可以手动补一张，离线估算券后价。"
            action={
              <button type="button" className="button" onClick={openAddSheet}>
                <Plus size={16} aria-hidden="true" />
                手动添加一张券
              </button>
            }
          />
        ) : (
          <>
            <ul className="coupon-list">
              {items.map((item) => (
                <li key={item.id} className="coupon-item">
                  <div className="coupon-item-main">
                    <div className="coupon-item-head">
                      <strong>{item.title}</strong>
                      <span className={`tag tag-${couponStatusTone(item)}`}>
                        {COUPON_STATUS_LABELS[item.status]}
                      </span>
                    </div>
                    <p className="coupon-item-value">
                      {COUPON_TYPE_LABELS[item.type]} · {couponValueText(item)} · {couponThresholdText(item)}
                    </p>
                    <p className="coupon-item-meta">
                      有效期至 {formatDate(item.validTo)}
                      {item.scope === 'shop' ? ' · 店铺券不参与券后价' : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`icon-button ${pendingDeleteId === item.id ? 'is-danger' : ''}`}
                    onClick={() => void removeCoupon(item.id)}
                    aria-label={pendingDeleteId === item.id ? `确认删除 ${item.title}` : `删除 ${item.title}`}
                  >
                    <Trash2 size={17} aria-hidden="true" />
                  </button>
                  {pendingDeleteId === item.id ? <p className="delete-hint">再点一次删除</p> : null}
                </li>
              ))}
            </ul>
            <button type="button" className="button button-block" onClick={openAddSheet}>
              <Plus size={16} aria-hidden="true" />
              手动添加一张券
            </button>
          </>
        )}
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>今日领券日志</h2>
          <span>{todayLogs.length} 条</span>
        </div>
        {todayLogs.length === 0 ? (
          <p className="section-empty">今天还没有领券记录。打开上面的入口后，每次领券动作都会留一条本机日志。</p>
        ) : (
          <ul className="log-list">
            {todayLogs.map((log) => (
              <li key={log.id} className="log-item">
                <div className="log-head">
                  <span className={`tag tag-${claimLogTone(log.status)}`}>{CLAIM_LOG_LABELS[log.status]}</span>
                  <span className="log-time">{formatDateTime(log.at)}</span>
                </div>
                <p className="log-title">{CLAIM_ENTRY_LABELS[log.entry]}</p>
                <p className="log-message">{log.message}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
        </div>
      </div>

      <Sheet
        open={addOpen}
        title="手动添加一张券"
        description="只保存在本机，用于离线估算券后价。"
        onClose={() => setAddOpen(false)}
      >
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveDraft();
          }}
        >
          <label className="field">
            <span>券面标题</span>
            <input
              type="text"
              value={draft.title}
              maxLength={120}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              placeholder="例如：平台通用满 300 减 50"
              required
            />
          </label>

          <label className="field">
            <span>券类型</span>
            <select
              value={draft.type}
              onChange={(event) => setDraft({ ...draft, type: event.target.value as MobileCouponType })}
            >
              {Object.entries(COUPON_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>

          <div className="field">
            <span>优惠形式</span>
            <div className="segmented">
              <button
                type="button"
                className={draft.discountKind === 'fixed_amount' ? 'is-active' : ''}
                aria-pressed={draft.discountKind === 'fixed_amount'}
                onClick={() => setDraft({ ...draft, discountKind: 'fixed_amount' })}
              >
                满减金额
              </button>
              <button
                type="button"
                className={draft.discountKind === 'percent' ? 'is-active' : ''}
                aria-pressed={draft.discountKind === 'percent'}
                onClick={() => setDraft({ ...draft, discountKind: 'percent' })}
              >
                百分比
              </button>
            </div>
          </div>

          <div className="form-grid">
            {draft.discountKind === 'fixed_amount' ? (
              <label className="field">
                <span>立减金额（元）</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="0.01"
                  value={draft.amount}
                  onChange={(event) => setDraft({ ...draft, amount: event.target.value })}
                  required
                />
              </label>
            ) : (
              <>
                <label className="field">
                  <span>优惠百分比（%）</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    max="100"
                    step="0.01"
                    value={draft.percent}
                    onChange={(event) => setDraft({ ...draft, percent: event.target.value })}
                    placeholder="填 10 表示减 10%"
                    required
                  />
                </label>
                <label className="field">
                  <span>最高抵扣（可选）</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="0.01"
                    value={draft.maxDiscount}
                    onChange={(event) => setDraft({ ...draft, maxDiscount: event.target.value })}
                    placeholder="留空不封顶"
                  />
                </label>
              </>
            )}
            <label className="field">
              <span>使用门槛（元）</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                value={draft.threshold}
                onChange={(event) => setDraft({ ...draft, threshold: event.target.value })}
              />
            </label>
            <label className="field">
              <span>有效期至</span>
              <input
                type="date"
                value={draft.validTo}
                onChange={(event) => setDraft({ ...draft, validTo: event.target.value })}
                required
              />
            </label>
          </div>

          {formError ? <p className="form-error" role="alert">{formError}</p> : null}

          <div className="inline-actions">
            <button type="submit" className="button button-primary">
              保存到本机券包
            </button>
            <button type="button" className="button button-quiet" onClick={() => setAddOpen(false)}>
              取消
            </button>
          </div>
        </form>
        <p className="fine-print">
          <ShieldCheck size={14} aria-hidden="true" /> 券包只保存在本机 IndexedDB；不会上传，也不会写进任何公开快照。
        </p>
      </Sheet>
    </section>
  );
}

function buildLog(
  entry: MobileClaimEntry,
  status: MobileClaimLog['status'],
  message: string,
): MobileClaimLog {
  return {
    id: `claim:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    entry,
    status,
    message,
    gameSlug: null,
  };
}

function couponStatusTone(item: MobileCouponItem): string {
  if (item.status === 'available') return 'ok';
  if (item.status === 'pending_claim') return 'warn';
  if (item.status === 'claim_failed') return 'danger';
  return 'muted';
}

function claimLogTone(status: MobileClaimLog['status']): string {
  if (status === 'claimed') return 'ok';
  if (status === 'already_claimed') return 'muted';
  if (status === 'need_verify') return 'warn';
  if (status === 'failed') return 'danger';
  return 'muted';
}

function couponValueText(item: MobileCouponItem): string {
  if (item.discountKind === 'percent') {
    const capped = item.maxDiscount != null ? `，最高减 ${formatPrice(item.maxDiscount)}` : '';
    return `减 ${item.percent ?? 0}%${capped}`;
  }
  return `减 ${formatPrice(item.amount)}`;
}

function couponThresholdText(item: MobileCouponItem): string {
  return item.threshold > 0 ? `满 ${formatPrice(item.threshold)} 可用` : '无门槛';
}
