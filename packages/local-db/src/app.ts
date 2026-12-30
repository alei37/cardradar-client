/**
 * 客户端本地只读 HTTP 面。
 *
 * 只暴露 GET /api/games、GET /api/games/:slug、GET /api/stats 三条只读查询，
 * 外加 apps/client-web/dist 的静态托管。这里没有写接口，也没有管理接口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { pickDefaultVariant, type CardType } from '@cardradar/shared';
import {
  DATA_DIR,
  ROOT,
  UNSPECIFIED_REGION_FILTER,
  findGame,
  getCommunityHistory,
  getEshopHistory,
  getGameWithPrice,
  getPriceSummaries,
  getStats,
  getVariants,
  listGamesWithPrice,
  type DB,
  type VariantFilter,
} from './db.js';

export interface LocalReadOnlyAppOptions {
  /** 静态前端目录，默认 <仓库根>/apps/client-web/dist。 */
  webDist?: string;
  /** 桌面端兼容参数；封面走本机同源 /media/:filename，由 sidecar 的磁盘缓存代理兜住。 */
  dataDir?: string;
}

function cardTypeFromQuery(value: string | undefined): CardType | undefined {
  const raw = value?.trim();
  if (raw === 'ns1' || raw === 'ns2_full' || raw === 'ns2_hybrid' || raw === 'key_card') return raw;
  return undefined;
}

export function createLocalReadOnlyApp(db: DB, options: LocalReadOnlyAppOptions = {}): Hono {
  const app = new Hono();
  const WEB_DIST = options.webDist ?? path.join(ROOT, 'apps', 'client-web', 'dist');
  const mediaDir = options.dataDir ?? DATA_DIR;
  void mediaDir;

  app.get('/api/stats', (c) => {
    c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return c.json(getStats(db));
  });

  app.get('/api/games', (c) => {
    const region = c.req.query('region')?.trim() ?? '';
    const cardType = cardTypeFromQuery(c.req.query('cardType'));
    const excludeKeyCard = c.req.query('excludeKeyCard') === '1' || c.req.query('excludeKeyCard') === 'true';
    const compact = c.req.query('compact') === '1';
    const filter: VariantFilter | undefined =
      region || cardType || excludeKeyCard ? { region: region || undefined, cardType, excludeKeyCard } : undefined;
    const allGames = listGamesWithPrice(db, filter);
    const games = compact
      ? allGames.map((game) => ({
          ...game,
          descriptionOriginal: undefined,
          descriptionSource: undefined,
          trailerTitle: undefined,
          media: { cover: game.media.cover, coverSmall: game.media.coverSmall, icon: game.media.icon },
        }))
      : allGames;
    c.header('Cache-Control', 'no-store');
    return c.json({
      games,
      stats: getStats(db),
      filters: {
        platforms: Array.from(new Set(allGames.map((game) => game.platform))),
        genres: Array.from(new Set(allGames.flatMap((game) => game.genres))).sort(),
        regions: Array.from(new Set(allGames.flatMap((game) => game.price?.regions ?? []))),
        cardTypes: Array.from(
          new Set(allGames.flatMap((game) => [game.cardType, ...(game.price?.cardTypes ?? [])]).filter(Boolean)),
        ),
        parties: ['first_party', 'third_party'],
        popularities: ['hot', 'normal', 'niche'],
      },
    });
  });

  app.get('/api/games/:slug', (c) => {
    const game = findGame(db, c.req.param('slug'));
    if (!game) return c.json({ error: 'NOT_FOUND', message: '游戏不存在' }, 404);
    const variants = getVariants(db, game.id);
    const preferred = pickDefaultVariant(variants);
    const filter: VariantFilter | undefined = preferred
      ? {
          region: preferred.region === '未标注' ? UNSPECIFIED_REGION_FILTER : preferred.region,
          edition: preferred.edition,
          cardType: preferred.cardType,
        }
      : undefined;
    const summary = getPriceSummaries(db, filter, game.id).get(game.id) ?? null;
    c.header('Cache-Control', 'no-store');
    return c.json({
      game: getGameWithPrice(db, game, summary),
      variants,
      communityHistory: getCommunityHistory(db, game.id),
      eshopHistory: getEshopHistory(db, game.id),
      offers: [],
      history: [],
      historyAll: [],
      observations: [],
      stats: getStats(db),
    });
  });

  app.use('/*', serveStatic({ root: WEB_DIST }));

  app.notFound((c) => {
    const pathname = c.req.path;
    if (pathname === '/api' || pathname.startsWith('/api/')) return c.json({ error: 'NOT_FOUND' }, 404);
    if (pathname.startsWith('/assets/') || /\.[a-z0-9]+$/i.test(pathname)) return c.text('Not found', 404);
    const indexPath = path.join(WEB_DIST, 'index.html');
    if (fs.existsSync(indexPath)) {
      return c.body(fs.readFileSync(indexPath, 'utf8'), 200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
      });
    }
    return c.text('本地工作台前端尚未构建：先执行 pnpm build。', 404);
  });

  return app;
}
