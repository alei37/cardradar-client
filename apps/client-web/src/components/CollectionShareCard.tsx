import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, Loader2 } from 'lucide-react';
import { cardTypeShortLabel, formatYuan, type CardType } from '@cardradar/shared';
import { cx } from '../format';

/** 战报图需要的最小收藏条目字段（EnrichedCollectionEntry 可直接传入）。 */
export interface CollectionShareItem {
  titleZh: string;
  cardType: CardType;
  status: 'playing' | 'backlog' | 'beaten' | 'sold';
  purchasePrice: number;
  estimatedResaleValue: number | null;
  soldPrice: number | null;
  netPlayCost: number | null;
  region?: string;
}

/** 战报图需要的组合汇总字段（CollectionPortfolioSummary 可直接传入）。 */
export interface CollectionShareSummary {
  totalOwned: number;
  totalInvested: number;
  totalResaleValue: number;
  totalRealizedReturn: number;
  avgNetPlayCost: number | null;
  keyCardCount?: number;
}

export const SHARE_CARD_FILENAME = 'cardradar-cabinet-report.png';

const CARD_WIDTH = 1080;
const CARD_MIN_HEIGHT = 706;
const SCALE = 2;
const POSTER_MARGIN = 24;
const POSTER_RADIUS = 36;
const CONTENT_X = 72;
const CONTENT_WIDTH = CARD_WIDTH - CONTENT_X * 2;
const HEADER_HEIGHT = 210;
const MAX_SHARE_ROWS = 10;
const ROW_HEIGHT = 84;
const ROW_GAP = 10;
const FONT = '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", "Inter", system-ui, sans-serif';

const STATUS_META: Record<
  CollectionShareItem['status'],
  { label: string; background: string; color: string }
> = {
  playing: { label: '在玩', background: '#dcfce7', color: '#166534' },
  backlog: { label: '待玩', background: '#dbeafe', color: '#1d4ed8' },
  beaten: { label: '已通关', background: '#ede9fe', color: '#6d28d9' },
  sold: { label: '已售出', background: '#fee2e2', color: '#b91c1c' },
};

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  fill: string,
  stroke?: string,
): void {
  roundedRectPath(ctx, x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${text.slice(0, mid)}…`;
    if (ctx.measureText(candidate).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${text.slice(0, low)}…` : '…';
}

function fitFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  weight: number,
  maxSize: number,
  minSize = 14,
): number {
  let size = maxSize;
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 2;
  }
  return size;
}

function formatShareYuan(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? formatYuan(value) : '—';
}

function localDateLabel(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function platformBadgeLabel(items: readonly CollectionShareItem[]): string {
  const hasSwitch1 = items.some((item) => item.cardType === 'ns1');
  const hasSwitch2 = items.some((item) => item.cardType !== 'ns1');
  if (hasSwitch1 && hasSwitch2) return 'NINTENDO SWITCH / SWITCH 2';
  if (hasSwitch2) return 'NINTENDO SWITCH 2';
  if (hasSwitch1) return 'NINTENDO SWITCH';
  return 'NINTENDO SWITCH / SWITCH 2';
}

/**
 * 在离屏 Canvas 上以 2x 尺寸绘制竖版卡带账单战报图。
 * 纯 Canvas 2D 实现，不依赖任何第三方库，也不上传任何数据。
 */
export function renderCollectionShareCard(
  items: readonly CollectionShareItem[],
  summary: CollectionShareSummary,
): HTMLCanvasElement {
  const ranked = [...items]
    .sort((a, b) => b.purchasePrice - a.purchasePrice)
    .slice(0, MAX_SHARE_ROWS);

  const listTop = 478;
  const listHeight =
    ranked.length > 0 ? ranked.length * ROW_HEIGHT + (ranked.length - 1) * ROW_GAP : ROW_HEIGHT;
  const dividerY = listTop + listHeight + 30;
  const footerTextY = dividerY + 42;
  const height = Math.max(CARD_MIN_HEIGHT, footerTextY + 72);

  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH * SCALE;
  canvas.height = height * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('这个浏览器画不了图，换个浏览器试试');
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';

  // 画布底：浅灰蓝渐变，让白色账单卡片浮起来。
  const pageGradient = ctx.createLinearGradient(0, 0, 0, height);
  pageGradient.addColorStop(0, '#eef1f5');
  pageGradient.addColorStop(1, '#e4e8ef');
  ctx.fillStyle = pageGradient;
  ctx.fillRect(0, 0, CARD_WIDTH, height);

  const posterX = POSTER_MARGIN;
  const posterY = POSTER_MARGIN;
  const posterWidth = CARD_WIDTH - POSTER_MARGIN * 2;
  const posterHeight = height - POSTER_MARGIN * 2;

  // 白色账单卡片底板 + 柔和投影。
  ctx.save();
  ctx.shadowColor = 'rgba(20, 22, 26, 0.18)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetY = 14;
  fillRoundedRect(ctx, posterX, posterY, posterWidth, posterHeight, POSTER_RADIUS, '#ffffff', '#e5e7ec');
  ctx.restore();

  // 顶部红色 Nintendo Switch 2 风格标题区（裁剪进圆角卡片）。
  ctx.save();
  roundedRectPath(ctx, posterX, posterY, posterWidth, posterHeight, POSTER_RADIUS);
  ctx.clip();

  const headerGradient = ctx.createLinearGradient(posterX, posterY, posterX + posterWidth, posterY + HEADER_HEIGHT);
  headerGradient.addColorStop(0, '#ff1a2e');
  headerGradient.addColorStop(0.55, '#e60012');
  headerGradient.addColorStop(1, '#c40010');
  ctx.fillStyle = headerGradient;
  ctx.fillRect(posterX, posterY, posterWidth, HEADER_HEIGHT);

  // 标题区装饰圆环，呼应 Switch 2 的红色与圆润硬件语言。
  ctx.save();
  ctx.globalAlpha = 0.12;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(posterX + posterWidth - 70, posterY + 40, 170, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.08;
  ctx.beginPath();
  ctx.arc(posterX + posterWidth - 250, posterY + HEADER_HEIGHT + 30, 120, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 顶部小胶囊标识：按收藏里的卡带形态动态显示平台。
  const pillText = `${platformBadgeLabel(items)} · 卡带账本`;
  ctx.font = `800 15px ${FONT}`;
  const pillTextWidth = ctx.measureText(pillText).width;
  fillRoundedRect(ctx, CONTENT_X, posterY + 38, pillTextWidth + 32, 34, 17, 'rgba(255, 255, 255, 0.18)');
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.textAlign = 'left';
  ctx.fillText(pillText, CONTENT_X + 16, posterY + 61);

  // 主标题，必须包含产品名与账单名称。
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 44px ${FONT}`;
  ctx.fillText('CardRadar · 我的 Switch 卡带账本', CONTENT_X, posterY + 138);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.font = `500 19px ${FONT}`;
  ctx.fillText(
    `${localDateLabel()} 生成 · 自己记的卡带账`,
    CONTENT_X,
    posterY + 180,
  );
  ctx.restore();

  // 5 张 KPI 卡片：拥有数量 / 累计购入 / 当前估值 / 已回血 / 平均净游玩成本。
  const kpiTop = 266;
  const kpiHeight = 138;
  const kpiGap = 12;
  const kpiWidth = (CONTENT_WIDTH - kpiGap * 4) / 5;
  const kpis: Array<{ label: string; value: string }> = [
    { label: '在手卡带', value: `${summary.totalOwned} 张` },
    { label: '一共花了', value: formatShareYuan(summary.totalInvested) },
    { label: '现在值多少', value: formatShareYuan(summary.totalResaleValue) },
    { label: '已回血', value: formatShareYuan(summary.totalRealizedReturn) },
    { label: '平均每张玩下来', value: formatShareYuan(summary.avgNetPlayCost) },
  ];
  kpis.forEach((kpi, index) => {
    const x = CONTENT_X + index * (kpiWidth + kpiGap);
    fillRoundedRect(ctx, x, kpiTop, kpiWidth, kpiHeight, 20, '#f7f8fb', '#e7e9ee');
    // 左上角红色小圆点作为品牌点缀。
    ctx.fillStyle = '#e60012';
    ctx.beginPath();
    ctx.arc(x + 18, kpiTop + 24, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#4b5563';
    ctx.font = `600 15px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText(kpi.label, x + 18, kpiTop + 60);

    const valueSize = fitFontSize(ctx, kpi.value, kpiWidth - 36, 800, 29, 16);
    ctx.fillStyle = '#14161a';
    ctx.font = `800 ${valueSize}px ${FONT}`;
    ctx.fillText(kpi.value, x + 18, kpiTop + 104);
  });

  // 清单标题。
  ctx.fillStyle = '#14161a';
  ctx.font = `800 27px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.fillText('我的卡带', CONTENT_X, 456);

  const totalCount = items.length;
  const listSummaryText =
    totalCount === 0
      ? '还没记卡带'
      : totalCount > MAX_SHARE_ROWS
        ? `共 ${totalCount} 张 · 只看买入价最高的前 ${MAX_SHARE_ROWS} 张`
        : `共 ${totalCount} 张 · 按买入价从高到低排`;
  ctx.fillStyle = '#5b6472';
  ctx.font = `500 16px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(listSummaryText, CONTENT_X + CONTENT_WIDTH, 455);
  ctx.textAlign = 'left';

  if (ranked.length === 0) {
    fillRoundedRect(ctx, CONTENT_X, listTop, CONTENT_WIDTH, ROW_HEIGHT, 18, '#f7f8fb', '#e7e9ee');
    ctx.fillStyle = '#5b6472';
    ctx.font = `500 22px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText('去本地工作台记下第一张卡带，就能生成自己的账本。', CARD_WIDTH / 2, listTop + 50);
    ctx.textAlign = 'left';
  } else {
    ranked.forEach((item, index) => {
      const rowY = listTop + index * (ROW_HEIGHT + ROW_GAP);
      fillRoundedRect(ctx, CONTENT_X, rowY, CONTENT_WIDTH, ROW_HEIGHT, 18, '#f7f8fb', '#e7e9ee');

      // 序号圆点。
      ctx.fillStyle = index === 0 ? '#e60012' : '#e4e7ed';
      ctx.beginPath();
      ctx.arc(CONTENT_X + 34, rowY + ROW_HEIGHT / 2, 16, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = index === 0 ? '#ffffff' : '#4b5563';
      ctx.font = `800 16px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.fillText(String(index + 1), CONTENT_X + 34, rowY + ROW_HEIGHT / 2 + 6);
      ctx.textAlign = 'left';

      // 标题（截断到与右侧数字区、状态徽标不冲突）。
      const titleX = CONTENT_X + 62;
      const rightBlockWidth = 336;
      const rightEdge = CONTENT_X + CONTENT_WIDTH - 22;
      const status = STATUS_META[item.status];
      ctx.font = `700 15px ${FONT}`;
      const statusWidth = Math.max(64, ctx.measureText(status.label).width + 26);
      const titleMaxWidth = rightEdge - rightBlockWidth - titleX - statusWidth - 20;
      ctx.font = `800 25px ${FONT}`;
      const title = truncateText(ctx, item.titleZh || '未知卡带', titleMaxWidth);
      ctx.fillStyle = '#14161a';
      ctx.fillText(title, titleX, rowY + 36);

      // 状态徽标紧跟标题。
      const titleWidth = ctx.measureText(title).width;
      const badgeX = titleX + titleWidth + 12;
      const badgeY = rowY + 17;
      fillRoundedRect(ctx, badgeX, badgeY, statusWidth, 28, 14, status.background);
      ctx.fillStyle = status.color;
      ctx.font = `700 15px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.fillText(status.label, badgeX + statusWidth / 2, badgeY + 19);
      ctx.textAlign = 'left';

      // 第二行：卡带形态 + 版本。
      const metaParts = [cardTypeShortLabel(item.cardType)];
      if (item.region) metaParts.push(item.region);
      ctx.fillStyle = '#5b6472';
      ctx.font = `500 15px ${FONT}`;
      ctx.fillText(metaParts.join(' · '), titleX, rowY + 64);

      // 右侧：购入价 → 回血/估值，以及净玩成本。
      const isSold = item.status === 'sold';
      const resaleValue = isSold ? item.soldPrice : item.estimatedResaleValue;
      const priceLine = `买成 ${formatShareYuan(item.purchasePrice)}  →  ${
        isSold ? '卖了' : '大概值'
      } ${formatShareYuan(resaleValue)}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = '#4b5563';
      ctx.font = `600 19px ${FONT}`;
      ctx.fillText(priceLine, rightEdge, rowY + 34);

      const netCost = formatShareYuan(item.netPlayCost);
      ctx.fillStyle = '#14161a';
      ctx.font = `800 20px ${FONT}`;
      ctx.fillText(`玩下来花了 ${netCost}`, rightEdge, rowY + 63);
      ctx.textAlign = 'left';
    });
  }

  // 页脚分割线与固定署名。
  ctx.strokeStyle = '#e5e7ec';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(CONTENT_X, dividerY);
  ctx.lineTo(CONTENT_X + CONTENT_WIDTH, dividerY);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#4b5563';
  ctx.font = `700 20px ${FONT}`;
  ctx.fillText('cardradar.cc · 数据只存在你的电脑里', CARD_WIDTH / 2, footerTextY);

  ctx.fillStyle = '#5b6472';
  ctx.font = `500 15px ${FONT}`;
  ctx.fillText(
    '价格和回血都是参考，自己记账用 · 本站不卖东西，也不代下单',
    CARD_WIDTH / 2,
    footerTextY + 28,
  );
  ctx.textAlign = 'left';

  return canvas;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/** 生成 2x 竖版战报图并触发浏览器下载。 */
export async function exportCollectionPng(
  items: readonly CollectionShareItem[],
  summary: CollectionShareSummary,
  filename: string = SHARE_CARD_FILENAME,
): Promise<void> {
  if (typeof document === 'undefined') throw new Error('这里没法导出图片');
  const canvas = renderCollectionShareCard(items, summary);
  const blob = await new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('这个浏览器导不出图片'));
      return;
    }
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('生成卡带战报图失败，请重试'));
    }, 'image/png');
  });
  triggerBlobDownload(blob, filename);
}

export interface CollectionShareButtonProps {
  items: readonly CollectionShareItem[];
  summary: CollectionShareSummary;
  disabled?: boolean;
  className?: string;
}

type ShareState = 'idle' | 'loading' | 'done' | 'error';

/** 带加载 / 成功 / 失败反馈的「生成卡带战报图」按钮。 */
export function CollectionShareButton({
  items,
  summary,
  disabled = false,
  className,
}: CollectionShareButtonProps) {
  const [state, setState] = useState<ShareState>('idle');
  const [message, setMessage] = useState('');
  const resetTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (resetTimerRef.current != null) window.clearTimeout(resetTimerRef.current);
    },
    [],
  );

  const handleClick = async (): Promise<void> => {
    if (state === 'loading') return;
    if (resetTimerRef.current != null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setState('loading');
    setMessage('');
    try {
      await exportCollectionPng(items, summary);
      setState('done');
      setMessage(`已下载 ${SHARE_CARD_FILENAME}`);
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setState('idle');
        setMessage('');
      }, 5000);
    } catch (error) {
      setState('error');
      setMessage(error instanceof Error ? error.message : '生成卡带战报图失败，请重试');
    }
  };

  return (
    <div className={cx('share-button-wrap', className)}>
      <button
        type="button"
        className="button button-primary"
        onClick={() => void handleClick()}
        disabled={disabled || state === 'loading'}
        aria-busy={state === 'loading'}
      >
        {state === 'loading' ? (
          <Loader2 size={16} className="spin" />
        ) : state === 'done' ? (
          <CheckCircle2 size={16} />
        ) : state === 'error' ? (
          <AlertCircle size={16} />
        ) : (
          <Download size={16} />
        )}
        {state === 'loading'
          ? '正在生成卡带战报图…'
          : state === 'done'
            ? '卡带战报图已下载'
            : state === 'error'
              ? '重新生成卡带战报图'
              : '生成卡带战报图'}
      </button>
      {message && (
        <span
          className={cx('share-feedback', state === 'done' && 'is-ok', state === 'error' && 'is-error')}
          role={state === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {message}
        </span>
      )}
    </div>
  );
}
