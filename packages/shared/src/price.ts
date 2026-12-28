import type { ListingOffer, PricePoint } from './types.js';

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatYuan(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const rounded = round2(value);
  return `¥${rounded.toFixed(rounded % 1 === 0 ? 0 : 2)}`;
}

export function discountPercent(listPrice: number | null, finalPrice: number | null): number | null {
  if (listPrice == null || finalPrice == null || listPrice <= 0 || finalPrice > listPrice) return null;
  return Math.round((1 - finalPrice / listPrice) * 100);
}

export function bestOffer(offers: ListingOffer[]): ListingOffer | null {
  const allUsable = offers.filter(
    (offer) => offer.verifiedSubsidy && offer.finalPrice != null && offer.finalPrice > 0,
  );
  const verified = allUsable;
  const usable = verified.length > 0
    ? verified
    : offers.filter((offer) => offer.finalPrice != null && offer.finalPrice > 0);
  if (usable.length === 0) return null;
  const effective = (offer: ListingOffer) => offer.stackedPrice ?? offer.finalPrice ?? Infinity;
  return usable.sort((a, b) => {
    const priceDiff = effective(a) - effective(b);
    if (priceDiff !== 0) return priceDiff;
    return Date.parse(b.observedAt) - Date.parse(a.observedAt);
  })[0] ?? null;
}

export function downsampleSeries(points: PricePoint[]): PricePoint[] {
  if (points.length <= 120) return points;
  const step = Math.ceil(points.length / 120);
  const out: PricePoint[] = [];
  for (let index = 0; index < points.length; index += step) {
    const slice = points.slice(index, index + step);
    const withFinal = slice.filter((point) => point.finalPrice != null);
    const withList = slice.filter((point) => point.listPrice != null);
    const withStacked = slice.filter((point) => point.stackedPrice != null);
    out.push({
      t: slice[0]?.t ?? points[index]!.t,
      finalPrice: withFinal.length
        ? Math.min(...withFinal.map((point) => point.finalPrice as number))
        : null,
      listPrice: withList.length
        ? Math.min(...withList.map((point) => point.listPrice as number))
        : null,
      stackedPrice: withStacked.length
        ? Math.min(...withStacked.map((point) => point.stackedPrice as number))
        : null,
    });
  }
  return out;
}

export function priceTone(score: number | null | undefined): 'great' | 'good' | 'mixed' | 'none' {
  if (score == null) return 'none';
  if (score >= 85) return 'great';
  if (score >= 75) return 'good';
  if (score >= 60) return 'mixed';
  return 'none';
}
