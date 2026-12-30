/**
 * 移动端视图共用的小工具：格式化、封面、底部抽屉与空状态。
 *
 * 这里只做展示层，不读写任何业务存储；所有价格都按本机时区展示，
 * 但报价时效判定仍然沿用核心层的 48 小时口径。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { CardType } from '@cardradar/shared';
import type {
  MobileClaimEntry,
  MobileCollectionStatus,
  MobileCouponStatus,
  MobileCouponType,
  MobileEshopPriceInput,
} from '../core/types.ts';

/** 公开数据与 APK 下载的云端根地址。 */
export const CLOUD_BASE_URL = 'https://cardradar.cc';

/** 开源仓库地址（MIT 许可说明与更新清单同源）。 */
export const PUBLIC_REPO_URL = 'https://github.com/alei37/cardradar-client';

/** 当前展示版本：构建期由 Vite define 注入 apps/mobile/package.json 的 version。 */
export const APP_VERSION = typeof __CARDRADAR_APP_VERSION__ === 'string' && __CARDRADAR_APP_VERSION__ ? __CARDRADAR_APP_VERSION__ : '0.1.0';

/** 提示条语气。 */
export type NoticeTone = 'ok' | 'warn' | 'error';

export type NoticeHandler = (message: string, tone?: NoticeTone) => void;

export const CARD_TYPE_LABELS: Record<CardType, string> = {
  ns1: 'NS1 卡带',
  ns2_full: 'NS2 红卡',
  ns2_hybrid: 'NS2 双兼容',
  key_card: '钥匙卡',
};

export const PLATFORM_LABELS = {
  switch: 'Switch',
  switch2: 'Switch 2',
} as const;

export const COLLECTION_STATUS_LABELS: Record<MobileCollectionStatus, string> = {
  playing: '在玩',
  backlog: '吃灰',
  beaten: '通关',
  sold: '已出',
};

export const COUPON_TYPE_LABELS: Record<MobileCouponType, string> = {
  platform_subsidy: '百亿补贴券',
  promo_general: '平台通用券',
  regional: '地区消费券',
  checkin: '签到红包',
  egg_smash: '砸金蛋红包',
  shop: '店铺券',
  payment_instant: '支付立减',
};

export const COUPON_STATUS_LABELS: Record<MobileCouponStatus, string> = {
  available: '可用',
  used: '已使用',
  expired: '已过期',
  pending_claim: '待领取',
  claim_failed: '领取失败',
};

export const CLAIM_ENTRY_LABELS: Record<MobileClaimEntry, string> = {
  brand_subsidy_activity: '百亿补贴活动页',
  coupon_center: '领券中心',
  checkin_page: '每日签到',
  egg_smash_page: '砸金蛋',
  monthly_card: '省钱月卡',
  personal_center: '拼多多登录页',
};

export const ESHOP_COUNTRY_LABELS: Record<string, string> = {
  HK: '港服',
  JP: '日服',
  US: '美服',
  EU: '欧服',
};

/** 把金额格式化成不带货币符号的数字，整数不补小数位。 */
export function formatAmount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

/** 价格文本，统一使用人民币符号。 */
export function formatPrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '暂无';
  if (value < 0) return `-¥${formatAmount(Math.abs(value))}`;
  return `¥${formatAmount(value)}`;
}

/** 两位小数的精确金额（叠券明细用）。 */
export function formatExactAmount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

/** 本地日期时间，例如 `12-29 21:48`。 */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/** 本地日期，例如 `2026-12-29`。 */
export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/** 今日的本地日期键，用于「今日领券日志」。 */
export function localDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期。 */
export function formatRelative(value: string | null | undefined, now: Date = new Date()): string {
  if (!value) return '—';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '—';
  const diff = Math.max(0, now.getTime() - time);
  const minute = 60_000;
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`;
  if (diff < 7 * 24 * 60 * minute) return `${Math.floor(diff / (24 * 60 * minute))} 天前`;
  return formatDateTime(value);
}

/** 安全地拼出封面地址：相对路径统一走云端公开图片。 */
export function resolveCoverUrl(cover: string | null | undefined): string | null {
  const value = typeof cover === 'string' ? cover.trim() : '';
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  return `${CLOUD_BASE_URL}${value.startsWith('/') ? '' : '/'}${value}`;
}

/** 只允许浏览器可打开的外链。 */
export function isHttpUrl(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

/** eShop 数字版参考价（含货币与原币金额）。 */
export function eshopPriceOf(quote: MobileEshopPriceInput): number | null {
  const discounted = typeof quote.discountPrice === 'number' ? quote.discountPrice : null;
  const regular = typeof quote.regularPrice === 'number' ? quote.regularPrice : null;
  return discounted ?? regular;
}

/** 封面图：加载失败时显示明确的文字占位，不留空白框。 */
export function CoverImage({
  src,
  alt,
  className = '',
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const url = resolveCoverUrl(src);
  useEffect(() => {
    setFailed(false);
  }, [url]);
  if (!url || failed) {
    return (
      <span className={`cover cover-fallback ${className}`.trim()} aria-hidden="true">
        封面缺失
      </span>
    );
  }
  return (
    <img
      className={`cover ${className}`.trim()}
      src={url}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

/** 空状态：一句事实 + 一个明确的下一步。 */
export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <p className="empty-title">{title}</p>
      <p className="empty-desc">{description}</p>
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export interface SheetProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

/**
 * 底部抽屉：实色面板 + 细描边，不使用毛玻璃与发光。
 *
 * 只在移动端视口内展开；点击遮罩、按 Esc 或点关闭按钮都会收起。
 */
export function Sheet({ open, title, description, onClose, children, footer }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const timer = window.setTimeout(() => panelRef.current?.focus({ preventScroll: true }), 40);
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = previous;
      window.clearTimeout(timer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="sheet-layer"
      onClick={() => onClose()}
      role="presentation"
    >
      <div
        ref={panelRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="sheet-head">
          <div className="sheet-heading">
            <h2>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={20} strokeWidth={2} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">{children}</div>
        {footer ? <footer className="sheet-foot">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
