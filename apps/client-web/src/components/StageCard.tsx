import { cardTypeShortLabel, formatYuan, type CardType, type GameWithPrice } from '@cardradar/shared';
import { mediaUrl } from '../api';
import './stage-card.css';

/**
 * 极简卡带展台：只展示封面、卡带形态和价格。
 * 主站那套 3D 展台依赖 three.js 与模型文件，不随客户端仓库分发。
 */
export interface StageCardProps {
  game: GameWithPrice;
  variant?: 'hero' | 'detail';
  activeCardType?: CardType;
  extraCardTypes?: CardType[];
}

export function StageCard({ game, activeCardType }: StageCardProps) {
  const cardType = activeCardType ?? game.cardType ?? 'ns1';
  const cover = mediaUrl(game.media.coverSmall ?? game.media.cover);
  const price = game.price?.finalPrice ?? null;
  const stacked = game.price?.stackedPrice ?? null;
  return (
    <div className="stage-card">
      <div className="stage-card-frame">
        {cover ? (
          <img src={cover} alt={game.titleZh} loading="lazy" />
        ) : (
          <span className="stage-card-fallback">{game.titleZh.slice(0, 1)}</span>
        )}
      </div>
      <div className="stage-card-meta">
        <strong>{game.titleZh}</strong>
        <span className="stage-card-tag">{cardTypeShortLabel(cardType)}</span>
        <span className="stage-card-price">{price == null ? '暂无公开报价' : formatYuan(price)}</span>
        {stacked == null ? null : <small className="stage-card-stacked">叠券参考 {formatYuan(stacked)}</small>}
      </div>
    </div>
  );
}
