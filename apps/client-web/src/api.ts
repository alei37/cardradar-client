import type {
  CardType,
  CatalogStats,
  CommunityPricePoint,
  EshopHistory,
  GameWithPrice,
  PricePoint,
  VariantOption,
} from '@cardradar/shared';

const API_BASE = import.meta.env.VITE_API_BASE ?? '';
/** 封面等公开图片放在线上查价站，本地只跑价格库，不缓存图片。 */
const MEDIA_BASE = import.meta.env.VITE_MEDIA_BASE ?? 'https://cardradar.cc';
const CACHE_TTL_MS = 90_000;

interface CacheEntry<T> {
  data: T;
  ts: number;
}

const responseCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** 清掉短缓存（手动刷新时用）。 */
export function invalidateApiCache(): void {
  responseCache.clear();
}

export function mediaUrl(asset?: string): string {
  if (!asset) return '';
  if (/^https?:\/\//.test(asset)) return asset;
  return MEDIA_BASE + asset;
}

async function getJson<T>(requestPath: string): Promise<T> {
  const cached = responseCache.get(requestPath) as CacheEntry<T> | undefined;
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const inflight = inflightRequests.get(requestPath) as Promise<T> | undefined;
  if (inflight) return inflight;

  const promise = (async () => {
    const response = await fetch(API_BASE + requestPath, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      let message = '请求失败（' + response.status + '）';
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // 错误体不是 JSON 时直接用状态码提示。
      }
      throw new ApiError(message, response.status);
    }
    const data = (await response.json()) as T;
    responseCache.set(requestPath, { data, ts: Date.now() });
    return data;
  })();

  inflightRequests.set(requestPath, promise);
  try {
    return await promise;
  } finally {
    inflightRequests.delete(requestPath);
  }
}

export interface GamesResponse {
  games: GameWithPrice[];
  stats: CatalogStats;
  filters: {
    platforms: string[];
    genres: string[];
    regions?: string[];
    cardTypes?: CardType[];
    parties?: string[];
    popularities?: string[];
  };
}

export interface GameDetailResponse {
  game: GameWithPrice;
  variants: VariantOption[];
  communityHistory?: CommunityPricePoint[];
  eshopHistory?: EshopHistory;
  offers: unknown[];
  history: PricePoint[];
  historyAll: PricePoint[];
  observations: unknown[];
  stats: CatalogStats;
}

export interface GameQueryParams {
  region?: string;
  edition?: string;
  cardType?: CardType;
  excludeKeyCard?: boolean;
}

export function fetchGames(params?: GameQueryParams): Promise<GamesResponse> {
  const qs = new URLSearchParams();
  qs.set('compact', '1');
  if (params?.region) qs.set('region', params.region);
  if (params?.cardType) qs.set('cardType', params.cardType);
  if (params?.excludeKeyCard) qs.set('excludeKeyCard', '1');
  return getJson<GamesResponse>('/api/games?' + qs.toString());
}

export function fetchGame(slug: string, params?: GameQueryParams): Promise<GameDetailResponse> {
  const qs = new URLSearchParams();
  if (params?.region) qs.set('region', params.region);
  if (params?.edition) qs.set('edition', params.edition);
  if (params?.cardType) qs.set('cardType', params.cardType);
  if (params?.excludeKeyCard) qs.set('excludeKeyCard', '1');
  const suffix = qs.toString() ? '?' + qs.toString() : '';
  return getJson<GameDetailResponse>('/api/games/' + encodeURIComponent(slug) + suffix);
}
