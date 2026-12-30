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
/**
 * 封面等公开图片默认走本机同源 /media/:filename：桌面端 sidecar 的本地磁盘永久缓存代理
 * （~/.cardradar/media-cache/），离线可读、零重复带宽；只有显式设置 VITE_MEDIA_BASE
 * 时才拼到该前缀上，绝对 https:// 地址永远原样返回。
 */
const MEDIA_BASE = import.meta.env.VITE_MEDIA_BASE ?? '';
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

/**
 * 把封面/图标路径转成可访问地址。
 *
 * 相对路径（/media/xxx.webp）默认原样返回，走本机同源：桌面端 sidecar 的
 * /media/:filename 代理会把图片永久缓存到 ~/.cardradar/media-cache/，离线也能看，
 * 不会每次打开工作台都直连云端重复下封面。绝对 https:// 地址原样返回。
 */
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
