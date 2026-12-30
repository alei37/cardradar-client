/**
 * 查价页：本地快照搜索、48h 报价、券后预估与单款详情抽屉。
 *
 * 所有价格都来自本机 IndexedDB 里的公开快照，不发任何请求；唯一的联网动作是
 * 用户主动点「手动同步」或首轮自动同步（由 App 承担）。
 */
import { useMemo, useState } from 'react';
import {
  ChevronRight,
  ExternalLink,
  Pencil,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { CardType } from '@cardradar/shared';
import {
  MOBILE_ESTIMATE_DISCLAIMER,
  estimateMobilePrice,
} from '../core/estimator.ts';
import type {
  MobileCollectionItem,
  MobileCollectionStatus,
  MobileGameSummary,
  MobileWishlistItem,
  MobileWallet,
} from '../core/types.ts';
import {
  CARD_TYPE_LABELS,
  COLLECTION_STATUS_LABELS,
  CoverImage,
  ESHOP_COUNTRY_LABELS,
  EmptyState,
  PLATFORM_LABELS,
  Sheet,
  eshopPriceOf,
  formatAmount,
  formatDateTime,
  formatExactAmount,
  formatPrice,
  formatRelative,
  isHttpUrl,
  localDateKey,
  type NoticeHandler,
} from './shared.tsx';

type PriceFilter = 'all' | 'switch2' | 'switch' | 'subsidy';

const FILTERS: ReadonlyArray<{ key: PriceFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'switch2', label: 'Switch 2' },
  { key: 'switch', label: 'Switch' },
  { key: 'subsidy', label: '有百亿补贴' },
];

const PAGE_SIZE = 36;

export interface PricesViewProps {
  games: MobileGameSummary[];
  wallet: MobileWallet | null;
  wishlist: MobileWishlistItem[];
  subsidySlugs: ReadonlySet<string>;
  fxRates: Record<string, number>;
  lastSyncedAt: string | null;
  syncing: boolean;
  onSync: () => Promise<void>;
  onSaveWishlist: (item: MobileWishlistItem) => Promise<void>;
  onAddCollection: (item: MobileCollectionItem) => Promise<void>;
  notify: NoticeHandler;
}

export function PricesView({
  games,
  wallet,
  wishlist,
  subsidySlugs,
  fxRates,
  lastSyncedAt,
  syncing,
  onSync,
  onSaveWishlist,
  onAddCollection,
  notify,
}: PricesViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PriceFilter>('all');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const selected = useMemo(
    () => games.find((game) => game.id === selectedId) ?? null,
    [games, selectedId],
  );

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const list = games.filter((game) => {
      if (filter === 'subsidy' && !subsidySlugs.has(game.slug)) return false;
      if ((filter === 'switch' || filter === 'switch2') && game.platform !== filter) return false;
      if (!keyword) return true;
      return (
        game.titleZh.toLowerCase().includes(keyword) ||
        game.titleOriginal.toLowerCase().includes(keyword) ||
        game.slug.toLowerCase().includes(keyword)
      );
    });
    return list.sort((left, right) => {
      const leftHas = left.bestOffer ? 0 : 1;
      const rightHas = right.bestOffer ? 0 : 1;
      if (leftHas !== rightHas) return leftHas - rightHas;
      // 保留云端快照的热度与人气排序，避免冷门低价小游戏霸占首屏。
      return 0;
    });
  }, [games, query, filter, subsidySlugs]);

  const visible = filtered.slice(0, visibleCount);
  const hasSubsidyData = subsidySlugs.size > 0;

  function changeFilter(next: PriceFilter) {
    setFilter(next);
    setVisibleCount(PAGE_SIZE);
  }

  function changeQuery(next: string) {
    setQuery(next);
    setVisibleCount(PAGE_SIZE);
  }

  return (
    <section className="view" aria-label="查价">
      <div className="sticky-tools">
        <div className="search-field">
          <Search size={18} strokeWidth={2} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            placeholder="搜索游戏中文名 / 原名"
            aria-label="搜索游戏"
            autoComplete="off"
            enterKeyHint="search"
          />
          {query ? (
            <button
              type="button"
              className="field-clear"
              onClick={() => changeQuery('')}
              aria-label="清空搜索"
            >
              <X size={16} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="filter-row" role="group" aria-label="平台筛选">
          {FILTERS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`chip ${filter === item.key ? 'is-active' : ''}`}
              aria-pressed={filter === item.key}
              onClick={() => changeFilter(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="sync-row">
          <div className="sync-meta">
            <span className={`status-dot ${syncing ? 'is-busy' : lastSyncedAt ? 'is-ok' : 'is-warn'}`} />
            <span>
              {syncing
                ? '正在同步公开报价…'
                : lastSyncedAt
                  ? `最近同步 ${formatRelative(lastSyncedAt)}`
                  : '还没有同步过公开报价'}
            </span>
          </div>
          <button
            type="button"
            className="button button-quiet"
            disabled={syncing}
            onClick={() => void onSync()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {syncing ? '同步中…' : '手动同步'}
          </button>
        </div>
      </div>

      <div className="list-head">
        <span>{filtered.length} 个结果</span>
        <span>{filter === 'subsidy' ? '48h 百亿补贴报价' : '48h 内有效报价'}</span>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title={games.length === 0 ? '本机还没有价格快照' : '没有匹配的游戏'}
          description={
            games.length === 0
              ? '先同步一次公开报价，之后完全离线可查。'
              : query
                ? '换个关键词，或切回「全部」再找一次。'
                : '这个筛选下暂时没有 48h 内的报价。'
          }
          action={
            games.length === 0 ? (
              <button
                type="button"
                className="button button-primary"
                disabled={syncing}
                onClick={() => void onSync()}
              >
                {syncing ? '同步中…' : '同步公开报价'}
              </button>
            ) : null
          }
        />
      ) : (
        <>
          <div className="game-list">
            {visible.map((game) => {
              const offer = game.bestOffer;
              const estimate = estimateMobilePrice(offer?.finalPrice ?? null, wallet);
              const discounted =
                estimate.finalPrice != null &&
                offer?.finalPrice != null &&
                estimate.finalPrice < offer.finalPrice;
              return (
                <article
                  key={game.id}
                  className="game-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedId(game.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedId(game.id);
                    }
                  }}
                >
                  <CoverImage src={game.cover} alt={`${game.titleZh} 封面`} />
                  <div className="game-card-main">
                    <div className="game-card-title">
                      <h3>{game.titleZh}</h3>
                      <span className="tag">{PLATFORM_LABELS[game.platform]}</span>
                    </div>
                    <p className="game-card-sub">{game.titleOriginal}</p>
                    <div className="game-card-meta">
                      {game.cardTypes.length > 0 ? (
                        <span>{game.cardTypes.map((type) => CARD_TYPE_LABELS[type]).join(' / ')}</span>
                      ) : (
                        <span>卡带类型未知</span>
                      )}
                      {subsidySlugs.has(game.slug) ? <span className="tag tag-yellow">百亿补贴</span> : null}
                    </div>
                    <div className="price-line">
                      {offer ? (
                        <>
                          <span className="price-main">{formatPrice(offer.finalPrice)}</span>
                          {offer.listPrice != null && offer.listPrice > offer.finalPrice ? (
                            <span className="price-list">{formatPrice(offer.listPrice)}</span>
                          ) : null}
                          {offer.isStale ? <span className="tag tag-warn">超24h</span> : null}
                          <span className="price-time">{formatRelative(offer.observedAt)}</span>
                        </>
                      ) : (
                        <span className="price-empty">暂无近期报价</span>
                      )}
                    </div>
                    {offer == null && game.price?.lowestFinal != null ? (
                      <p className="game-card-history">
                        收录以来最低 {formatPrice(game.price.lowestFinal)}
                        {game.price.lowestAt ? ` · ${game.price.lowestAt}` : ''}
                      </p>
                    ) : null}
                    {discounted ? (
                      <p className="estimate-line">
                        券后预估 <strong>{formatPrice(estimate.finalPrice)}</strong>
                        <span>省 {formatPrice(estimate.savings)}</span>
                      </p>
                    ) : null}
                  </div>
                  <ChevronRight className="row-chevron" size={18} aria-hidden="true" />
                </article>
              );
            })}
          </div>

          {visibleCount < filtered.length ? (
            <button
              type="button"
              className="button button-block"
              onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
            >
              再显示 {Math.min(PAGE_SIZE, filtered.length - visibleCount)} 款
            </button>
          ) : null}
        </>
      )}

      {filter === 'subsidy' && games.length > 0 && !hasSubsidyData ? (
        <p className="page-note">
          当前快照没有标记「百亿补贴」的 48h 报价，筛选结果为空。卡片上的价格仍按 48h 公开最低价展示。
        </p>
      ) : null}

      {selected ? (
        <PriceDetailSheet
          key={selected.id}
          game={selected}
          wallet={wallet}
          wishlist={wishlist}
          fxRates={fxRates}
          subsidy={subsidySlugs.has(selected.slug)}
          onClose={() => setSelectedId(null)}
          onSaveWishlist={onSaveWishlist}
          onAddCollection={onAddCollection}
          notify={notify}
        />
      ) : null}
    </section>
  );
}

interface PriceDetailSheetProps {
  game: MobileGameSummary;
  wallet: MobileWallet | null;
  wishlist: MobileWishlistItem[];
  fxRates: Record<string, number>;
  subsidy: boolean;
  onClose: () => void;
  onSaveWishlist: (item: MobileWishlistItem) => Promise<void>;
  onAddCollection: (item: MobileCollectionItem) => Promise<void>;
  notify: NoticeHandler;
}

function PriceDetailSheet({
  game,
  wallet,
  wishlist,
  fxRates,
  subsidy,
  onClose,
  onSaveWishlist,
  onAddCollection,
  notify,
}: PriceDetailSheetProps) {
  const existingWishlist = wishlist.find((item) => item.slug === game.slug) ?? null;
  const offer = game.bestOffer;
  const estimate = estimateMobilePrice(offer?.finalPrice ?? null, wallet);
  const [wishlistEditing, setWishlistEditing] = useState(false);
  const [wishlistTarget, setWishlistTarget] = useState(
    existingWishlist ? String(existingWishlist.targetPrice) : offer ? String(offer.finalPrice) : '',
  );
  const [collectionEditing, setCollectionEditing] = useState(false);
  const [purchasePrice, setPurchasePrice] = useState(offer ? String(offer.finalPrice) : '');
  const [collectionCardType, setCollectionCardType] = useState<CardType>(
    game.cardType ?? game.cardTypes[0] ?? 'ns1',
  );
  const [collectionStatus, setCollectionStatus] = useState<MobileCollectionStatus>('backlog');
  const [collectionNote, setCollectionNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const externalUrl = isHttpUrl(offer?.url)
    ? offer.url
    : `https://mobile.yangkeduo.com/search_result.html?search_key=${encodeURIComponent(game.titleZh)}`;

  async function saveWishlist() {
    const targetPrice = Number(wishlistTarget);
    if (!Number.isFinite(targetPrice) || targetPrice <= 0 || targetPrice > 100_000) {
      setFormError('目标价需要是 1–100000 之间的数字');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      await onSaveWishlist({
        slug: game.slug,
        targetPrice: Math.round(targetPrice * 100) / 100,
        ...(existingWishlist?.note ? { note: existingWishlist.note } : {}),
        addedAt: existingWishlist?.addedAt ?? new Date().toISOString(),
      });
      setWishlistEditing(false);
      notify(existingWishlist ? '已更新心愿单目标价' : '已加入心愿单', 'ok');
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  async function saveCollection() {
    const price = Number(purchasePrice);
    if (!Number.isFinite(price) || price < 0 || price > 100_000) {
      setFormError('购入价需要是 0–100000 之间的数字');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      const now = new Date();
      await onAddCollection({
        id: `${game.slug}:${collectionCardType}:${now.getTime()}`,
        slug: game.slug,
        purchasePrice: Math.round(price * 100) / 100,
        purchaseDate: localDateKey(now),
        cardType: collectionCardType,
        status: collectionStatus,
        ...(collectionNote.trim() ? { note: collectionNote.trim() } : {}),
        updatedAt: now.toISOString(),
      });
      setCollectionEditing(false);
      setCollectionNote('');
      notify('已收入收藏柜', 'ok');
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open
      title={game.titleZh}
      description={game.titleOriginal}
      onClose={onClose}
    >
      <div className="detail-summary">
        <CoverImage src={game.cover} alt={`${game.titleZh} 封面`} className="cover-detail" />
        <div className="detail-summary-main">
          <div className="tag-row">
            <span className="tag">{PLATFORM_LABELS[game.platform]}</span>
            {subsidy ? <span className="tag tag-yellow">百亿补贴</span> : null}
            {offer?.isStale ? <span className="tag tag-warn">超24h</span> : null}
          </div>
          <p className="detail-price">
            {offer ? formatPrice(offer.finalPrice) : '暂无近期报价'}
            {offer?.listPrice != null && offer.listPrice > offer.finalPrice ? (
              <span className="price-list">{formatPrice(offer.listPrice)}</span>
            ) : null}
          </p>
          <p className="detail-meta">
            {offer ? `最近报价 ${formatDateTime(offer.observedAt)}` : '48 小时内还没有有效报价'}
          </p>
          {estimate.savings > 0 ? (
            <p className="estimate-line">
              券后预估 <strong>{formatPrice(estimate.finalPrice)}</strong>
              <span>省 {formatPrice(estimate.savings)}</span>
            </p>
          ) : null}
        </div>
      </div>

      <div className="action-grid">
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            setWishlistEditing((value) => !value);
            setCollectionEditing(false);
            setFormError('');
          }}
        >
          <Pencil size={16} aria-hidden="true" />
          {existingWishlist ? '改心愿单目标价' : '加心愿单设目标价'}
        </button>
        <button
          type="button"
          className="button"
          onClick={() => {
            setCollectionEditing((value) => !value);
            setWishlistEditing(false);
            setFormError('');
          }}
        >
          收入收藏柜
        </button>
        <a
          className="button button-link action-grid-wide"
          href={externalUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink size={16} aria-hidden="true" />
          去拼多多看看
        </a>
      </div>

      {existingWishlist && !wishlistEditing ? (
        <p className="hint-line">已在心愿单，目标价 {formatPrice(existingWishlist.targetPrice)}</p>
      ) : null}

      {wishlistEditing ? (
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveWishlist();
          }}
        >
          <label className="field">
            <span>目标价（元）</span>
            <input
              type="number"
              inputMode="decimal"
              min="1"
              max="100000"
              step="0.01"
              value={wishlistTarget}
              onChange={(event) => setWishlistTarget(event.target.value)}
              placeholder="低于这个价时记录命中"
              required
            />
          </label>
          <div className="inline-actions">
            <button type="submit" className="button button-primary" disabled={saving}>
              {saving ? '保存中…' : '保存目标价'}
            </button>
            <button type="button" className="button button-quiet" onClick={() => setWishlistEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : null}

      {collectionEditing ? (
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveCollection();
          }}
        >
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
                value={collectionCardType}
                onChange={(event) => setCollectionCardType(event.target.value as CardType)}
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
                value={collectionStatus}
                onChange={(event) => setCollectionStatus(event.target.value as MobileCollectionStatus)}
              >
                {Object.entries(COLLECTION_STATUS_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>备注（可选）</span>
              <input
                type="text"
                value={collectionNote}
                maxLength={240}
                onChange={(event) => setCollectionNote(event.target.value)}
                placeholder="版本、渠道或成色"
              />
            </label>
          </div>
          <div className="inline-actions">
            <button type="submit" className="button button-primary" disabled={saving}>
              {saving ? '保存中…' : '确认收入'}
            </button>
            <button type="button" className="button button-quiet" onClick={() => setCollectionEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : null}

      {formError ? <p className="form-error" role="alert">{formError}</p> : null}

      <section className="detail-section">
        <div className="section-head">
          <h3>48 小时内报价</h3>
          <span>{game.offers.length} 条</span>
        </div>
        {game.offers.length === 0 ? (
          <p className="section-empty">48 小时内没有新的公开报价，先不同步也能看到历史最低价。</p>
        ) : (
          <ul className="offer-list">
            {game.offers.map((item) => (
              <li key={`${item.goodsId}:${item.observedAt}:${item.finalPrice}`}>
                <div className="offer-main">
                  <strong>{formatPrice(item.finalPrice)}</strong>
                  <span>
                    {item.region ?? '区域未知'}
                    {item.cardType ? ` · ${CARD_TYPE_LABELS[item.cardType]}` : ''}
                  </span>
                </div>
                <div className="offer-side">
                  <span>{formatRelative(item.observedAt)}</span>
                  {item.isStale ? <span className="tag tag-warn">超24h</span> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="fine-print">
          只统计 48 小时内的公开报价；超过 48 小时不再算当前价。24–48 小时的报价会标注「超24h」，价格可能已变。
        </p>
      </section>

      <section className="detail-section">
        <div className="section-head">
          <h3>叠券明细</h3>
          <span>本机券包</span>
        </div>
        {estimate.baselinePrice == null ? (
          <p className="section-empty">没有 48h 内的有效报价，无法计算券后价。</p>
        ) : (
          <div className="coupon-breakdown">
            <div className="kv-row">
              <span>叠券基数</span>
              <strong>{formatPrice(estimate.baselinePrice)}</strong>
            </div>
            {estimate.applied.map((item) => (
              <div className="coupon-line" key={item.couponId}>
                <div>
                  <span className="coupon-line-title">{item.title}</span>
                  <span className="coupon-line-reason">{item.reason}</span>
                </div>
                <strong>-{formatExactAmount(item.discount)}</strong>
              </div>
            ))}
            {estimate.applied.length === 0 ? (
              <p className="section-empty">
                {estimate.blockedReason === 'wallet_empty'
                  ? '本机券包为空。去「领券」页领取，或手动添加一张券后再看券后价。'
                  : estimate.blockedReason === 'no_eligible_coupon'
                    ? '券包里的券都没有满足门槛，暂时按公开价展示。'
                    : '暂时没有可叠加的券。'}
              </p>
            ) : null}
            <div className="kv-row kv-total">
              <span>券后预估</span>
              <strong>{formatPrice(estimate.finalPrice)}</strong>
            </div>
            <p className="fine-print">{MOBILE_ESTIMATE_DISCLAIMER}</p>
          </div>
        )}
      </section>

      <section className="detail-section">
        <div className="section-head">
          <h3>四区 eShop 参考</h3>
          <span>数字版</span>
        </div>
        {game.eshop.length === 0 ? (
          <p className="section-empty">这份快照里没有港 / 日 / 美 / 欧的数字版报价。</p>
        ) : (
          <ul className="eshop-list">
            {game.eshop.map((quote) => {
              const amount = eshopPriceOf(quote);
              const currency = (quote.currency ?? '').toUpperCase();
              const rate = currency ? fxRates[currency] : undefined;
              const cny = amount != null && typeof rate === 'number' && rate > 0 ? amount * rate : null;
              const hasDiscount =
                quote.discountPrice != null &&
                quote.regularPrice != null &&
                quote.discountPrice < quote.regularPrice;
              return (
                <li key={`${quote.country}:${quote.nsuid ?? ''}`}>
                  <div className="eshop-region">
                    <strong>{ESHOP_COUNTRY_LABELS[quote.country] ?? quote.country}</strong>
                    <span>{quote.salesStatus === 'on_sale' ? '在售' : quote.salesStatus || '状态未知'}</span>
                  </div>
                  <div className="eshop-price">
                    <span>
                      {amount != null ? `${formatAmount(amount)} ${currency}` : '暂无价格'}
                      {hasDiscount ? <span className="tag tag-red">折扣</span> : null}
                    </span>
                    <span className="eshop-cny">
                      {cny != null ? `≈ ${formatPrice(Math.round(cny * 100) / 100)}` : '汇率未知'}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="fine-print">
          eShop 为数字版参考价，按快照采集汇率折算人民币，仅用于跨区比较，不代表实体卡带成交价。
        </p>
      </section>

      <p className="fine-print detail-disclaimer">
        价格来自 48 小时内的公开报价，实际成交以拼多多结算页为准；本应用不代下单、不代支付。
      </p>
    </Sheet>
  );
}
