import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SessionMachine,
  type AdapterCapability,
  type AdapterResult,
  type ClaimEntry,
  type CouponClaimResult,
  type CouponItem,
  type CouponType,
  type LocalNotification,
  type PddCoreAdapter,
  type PriceBaseline,
  type QrLoginSession,
  type UserCouponWallet,
} from '../packages/pdd-core/src/index.ts';
import {
  createDesktopRuntime,
  type AlertConfig,
  type CollectionPortfolioSummary,
  type EnrichedCollectionEntry,
} from '../apps/desktop/src/sidecar.ts';
import { ClientUpdater } from '../apps/desktop/src/updater.ts';
import {
  appendDesktopErrorLog,
  desktopErrorLogPath,
  handleExistingInstance,
  readRuntimeState,
  removeRuntimeState,
  resolveAppRoot,
  resolveStagedBootstrapTarget,
  writeRuntimeState,
  type RuntimeState,
} from '../apps/desktop/src/cli.ts';
import {
  DesktopChromiumAdapter,
  type DesktopBrowser,
} from '../apps/desktop/src/pdd-browser-adapter.ts';
import type { ClientReleaseManifest, ClientUpdateState } from '../packages/shared/src/index.ts';
import {
  exportCatalogSnapshot,
  exportPriceSnapshot,
  exportPublicSnapshot,
  ingestObservations,
  openDb,
} from '../packages/local-db/src/index.ts';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cardradar-desktop-'));
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** 运行态文件测例的默认快照（可覆盖任意字段）。 */
function runtimeStateFixture(overrides: Partial<RuntimeState> = {}): RuntimeState {
  return {
    pid: 5000,
    port: 18787,
    version: '0.1.3',
    authToken: 'tok-runtime-fixture',
    workbenchUrl: 'http://127.0.0.1:18787/workbench#token=tok-runtime-fixture',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * `handleExistingInstance` 的离线 fetch 替身：记录每次调用的 URL / 方法 / 鉴权头，
 * 由调用方决定返回什么，全程不触网。
 */
function recordingFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Array<{ url: string; method: string; authorization: string | null }> } {
  const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function insertTestGame(
  db: ReturnType<typeof openDb>,
  game: {
    id: string;
    slug: string;
    titleZh: string;
    platform?: 'switch' | 'switch2';
    cardTypes: string[];
    cover?: string;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO games (id, slug, title_zh, title_original, platform, card_type, card_types, media, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    game.id,
    game.slug,
    game.titleZh,
    game.titleZh,
    game.platform ?? 'switch',
    game.cardTypes[0] ?? 'ns1',
    JSON.stringify(game.cardTypes),
    JSON.stringify(game.cover ? { coverSmall: game.cover } : {}),
    now,
    now,
  );
}

const MEMORY_COUPON_TYPES: readonly CouponType[] = [
  'platform_subsidy',
  'promo_general',
  'regional',
  'checkin',
  'egg_smash',
  'shop',
  'payment_instant',
];

function memoryWallet(accountLabel: string, items: CouponItem[]): UserCouponWallet {
  const countsByType = Object.fromEntries(MEMORY_COUPON_TYPES.map((type) => [type, 0])) as Record<
    CouponType,
    number
  >;
  for (const item of items) countsByType[item.type] += 1;
  return {
    accountLabel,
    updatedAt: new Date().toISOString(),
    items,
    countsByType,
    expiringSoonIds: [],
  };
}

function memoryCoupon(id: string, amount: number, overrides: Partial<CouponItem> = {}): CouponItem {
  const now = Date.now();
  return {
    id,
    type: 'platform_subsidy',
    title: `测试券 ${amount}`,
    discountKind: 'fixed_amount',
    amount,
    percent: null,
    maxDiscount: null,
    threshold: 0,
    scope: 'all',
    scopeRefs: [],
    regionCode: null,
    shopId: null,
    validFrom: new Date(now - 60_000).toISOString(),
    validTo: new Date(now + 86_400_000).toISOString(),
    claimedAt: null,
    status: 'pending_claim',
    sourceEntry: 'coupon_center',
    stackable: true,
    requiresVerify: false,
    ...overrides,
  };
}

/** 纯内存 PDD 适配器：不启动浏览器、不访问网络，用于 sidecar 集成测试。 */
class MemoryPddAdapter implements PddCoreAdapter {
  readonly id = 'memory-test';
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set<AdapterCapability>([
    'qr_login',
    'coupon_wallet_read',
    'coupon_claim',
    'activity_page_read',
    'desktop_notification',
    'local_profile_lock',
  ]);
  readonly machine = new SessionMachine({ qrTtlMs: 120_000 });
  readonly claimCalls: Array<{ entry: ClaimEntry; couponId: string }> = [];
  readonly entryReads: ClaimEntry[] = [];
  readonly notifications: LocalNotification[] = [];
  readonly entryCoupons: Partial<Record<ClaimEntry, CouponItem[]>> = {};
  /** 模拟单个入口临时改版 / 下线：只让该入口返回 PAGE_SHAPE_CHANGED。 */
  readonly pageShapeChangedEntries = new Set<ClaimEntry>();
  /** 云端动态清单注入的入口覆盖（记录最后一次注入，供断言）。 */
  readonly overrideCalls: Array<Partial<Record<ClaimEntry, string>>> = [];
  wallet: UserCouponWallet = memoryWallet('pdd***88', []);
  needVerifyNextClaim = false;
  walletNeedVerify = false;
  failNextClaimWithCoupon = false;
  /** 模拟「领完才在券包里出现」的签到 / 砸金蛋红包。 */
  walletAfterClaim: UserCouponWallet | null = null;
  /** 模拟领后回读券包时命中安全验证。 */
  walletNeedVerifyAfterClaim = false;
  claimDelayMs = 5;
  maxConcurrentClaims = 0;
  logoutCalls = 0;
  disposed = false;
  private activeClaims = 0;

  async startQrLogin(): Promise<AdapterResult<QrLoginSession>> {
    if (this.machine.state !== 'IDLE' && this.machine.state !== 'EXPIRED') this.machine.reset();
    return { ok: true, value: this.machine.start('data:image/png;base64,AAAA') };
  }

  async pollQrLogin(sessionId: string): Promise<AdapterResult<QrLoginSession>> {
    if (sessionId !== this.machine.snapshot.sessionId) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: '扫码会话已失效', retryable: false },
      };
    }
    if (this.machine.state === 'QR_READY') return { ok: true, value: this.machine.markScanned() };
    if (this.machine.state === 'SCANNING') {
      return { ok: true, value: this.machine.markLoggedIn('pdd***88') };
    }
    return { ok: true, value: this.machine.snapshot };
  }

  async getSessionSnapshot(): Promise<AdapterResult<QrLoginSession>> {
    return { ok: true, value: this.machine.snapshot };
  }

  async logout(): Promise<AdapterResult<void>> {
    this.logoutCalls += 1;
    this.machine.reset();
    return { ok: true, value: undefined };
  }

  async readCouponEntry(entry: ClaimEntry): Promise<AdapterResult<CouponItem[]>> {
    this.entryReads.push(entry);
    if (this.pageShapeChangedEntries.has(entry)) {
      return {
        ok: false,
        error: { code: 'PAGE_SHAPE_CHANGED', message: `${entry} 活动页已改版`, retryable: true },
      };
    }
    return {
      ok: true,
      value: (this.entryCoupons[entry] ?? []).map((item) => ({ ...item })),
    };
  }

  setEntryUrlOverrides(overrides: Partial<Record<ClaimEntry, string>>): void {
    this.overrideCalls.push({ ...overrides });
  }

  async claimCoupon(entry: ClaimEntry, couponId: string): Promise<AdapterResult<CouponClaimResult>> {
    this.claimCalls.push({ entry, couponId });
    this.activeClaims += 1;
    this.maxConcurrentClaims = Math.max(this.maxConcurrentClaims, this.activeClaims);
    try {
      await new Promise((resolve) => setTimeout(resolve, this.claimDelayMs));
      if (this.needVerifyNextClaim) {
        this.needVerifyNextClaim = false;
        if (this.machine.state === 'SCANNING' || this.machine.state === 'LOGGED_IN') {
          this.machine.markNeedVerify('slider');
        }
        return {
          ok: false,
          error: { code: 'NEED_VERIFY', message: '需要人工完成拼多多安全验证', retryable: false },
        };
      }
      const source = (this.entryCoupons[entry] ?? []).find((item) => item.id === couponId) ?? null;
      const finishedAt = new Date().toISOString();
      if (!source) {
        return {
          ok: true,
          value: {
            taskId: `task:${couponId}`,
            status: 'no_coupon_found',
            coupon: null,
            message: '入口页未找到指定免费券',
            durationMs: 5,
            finishedAt,
          },
        };
      }
      if (this.failNextClaimWithCoupon) {
        // 模拟「点击后未确认成功」：状态是 failed，但恶意/错误的实现仍塞回一张券。
        this.failNextClaimWithCoupon = false;
        return {
          ok: true,
          value: {
            taskId: `task:${couponId}`,
            status: 'failed',
            coupon: { ...source, status: 'available', claimedAt: finishedAt },
            message: '点击后未确认成功',
            durationMs: 5,
            finishedAt,
          },
        };
      }
      // 领取成功后才更新券包（签到 / 砸金蛋的真实面额只有领完才可见）。
      if (this.walletAfterClaim) {
        this.wallet = this.walletAfterClaim;
        this.walletAfterClaim = null;
      }
      if (this.walletNeedVerifyAfterClaim) {
        this.walletNeedVerify = true;
        this.walletNeedVerifyAfterClaim = false;
      }
      return {
        ok: true,
        value: {
          taskId: `task:${couponId}`,
          status: 'claimed',
          coupon: { ...source, status: 'available', claimedAt: finishedAt },
          message: '已领取免费优惠券',
          durationMs: 5,
          finishedAt,
        },
      };
    } finally {
      this.activeClaims -= 1;
    }
  }

  async readCouponWallet(): Promise<AdapterResult<UserCouponWallet>> {
    if (this.walletNeedVerify) {
      return {
        ok: false,
        error: { code: 'NEED_VERIFY', message: '需要人工完成拼多多安全验证', retryable: false },
      };
    }
    return {
      ok: true,
      value: { ...this.wallet, items: this.wallet.items.map((item) => ({ ...item })) },
    };
  }

  /** 模拟用户在浏览器里手动完成验证：适配器自己回到 LOGGED_IN。 */
  recoverInAdapter(): void {
    if (this.machine.state === 'NEED_VERIFY') this.machine.resolveVerify();
    if (this.machine.state === 'SCANNING') this.machine.markLoggedIn('pdd***88');
  }

  async readActivityPrice(_goodsId: string): Promise<AdapterResult<PriceBaseline>> {
    return {
      ok: true,
      value: {
        listPrice: 100,
        subsidyPrice: 90,
        observedAt: new Date().toISOString(),
        source: 'memory',
        variantKey: null,
      },
    };
  }

  async notify(payload: LocalNotification): Promise<AdapterResult<void>> {
    this.notifications.push(payload);
    return { ok: true, value: undefined };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

test('desktop sidecar enforces ADR-1 Host, Origin and Bearer token boundaries', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'secret-once-token',
  });
  try {
    // Missing token -> 401
    const noAuth = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers: { host: '127.0.0.1:18787' },
    });
    assert.equal(noAuth.status, 401);

    // Wrong host (DNS rebinding attempt) -> 403
    const badHost = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers: { host: 'evil.example.com', authorization: 'Bearer secret-once-token' },
    });
    assert.equal(badHost.status, 403);

    // Cross-site Origin -> 403
    const badOrigin = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers: {
        host: '127.0.0.1:18787',
        origin: 'https://evil.example.com',
        authorization: 'Bearer secret-once-token',
      },
    });
    assert.equal(badOrigin.status, 403);

    // Valid local request -> 200
    const ok = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers: {
        host: '127.0.0.1:18787',
        origin: 'http://127.0.0.1:18787',
        authorization: 'Bearer secret-once-token',
      },
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { mode: string; guardrails: { paymentFree: boolean } };
    assert.equal(body.mode, 'desktop');
    assert.equal(body.guardrails.paymentFree, true);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar serves SPA deep links from webDist while preserving API and asset 404s', async () => {
  const dir = tmpDir();
  const webDist = path.join(dir, 'web-dist');
  fs.mkdirSync(webDist, { recursive: true });
  const indexHtml = '<!doctype html><html><body><div id="root">CardRadar SPA</div></body></html>';
  fs.writeFileSync(path.join(webDist, 'index.html'), indexHtml, 'utf8');
  const runtime = createDesktopRuntime({
    dataDir: path.join(dir, 'data'),
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-spa',
    webDist,
  });
  const headers = { host: '127.0.0.1:18787' };

  try {
    for (const deepLink of ['/workbench', '/tips']) {
      const res = await runtime.app.request(`http://127.0.0.1:18787${deepLink}`, { headers });
      assert.equal(res.status, 200, `${deepLink} should fall back to index.html`);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(await res.text(), indexHtml);
    }

    const apiRes = await runtime.app.request('http://127.0.0.1:18787/api/nonexistent', { headers });
    assert.equal(apiRes.status, 404);
    assert.match(apiRes.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await apiRes.json(), { error: 'NOT_FOUND' });

    const assetRes = await runtime.app.request('http://127.0.0.1:18787/assets/missing.js', { headers });
    assert.equal(assetRes.status, 404);
    assert.match(assetRes.headers.get('content-type') ?? '', /text\/plain/);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop collection cabinet enriches resale valuation, hints, and portfolio summary', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-collection',
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-collection',
    'content-type': 'application/json',
  };

  try {
    insertTestGame(runtime.db, {
      id: 'g-ns',
      slug: 'collect-ns',
      titleZh: '收藏测试 NS1/NS2',
      cardTypes: ['ns1', 'ns2_full'],
      cover: 'https://img.test/cover.jpg',
    });
    insertTestGame(runtime.db, {
      id: 'g-key',
      slug: 'collect-key',
      titleZh: '收藏测试 钥匙卡',
      cardTypes: ['key_card'],
    });
    const now = new Date().toISOString();
    ingestObservations(runtime.db, [
      {
        goodsId: 'collect-goods-ns',
        gameId: 'g-ns',
        title: '收藏测试 NS1/NS2 港版',
        listPrice: 399,
        finalPrice: 300,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: now,
      },
      {
        goodsId: 'collect-goods-key',
        gameId: 'g-key',
        title: '收藏测试 钥匙卡 港版',
        listPrice: 249,
        finalPrice: 200,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: now,
      },
    ]);

    const putRes = await runtime.app.request('http://127.0.0.1:18787/api/local/collection', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          {
            slug: 'collect-ns',
            purchasePrice: 300,
            purchaseDate: '2026-01-01',
            region: 'HK',
            edition: '标准版',
            cardType: 'ns1',
            channel: '京东',
            status: 'playing',
          },
          {
            slug: 'collect-key',
            purchasePrice: 250,
            purchaseDate: '2026-01-02',
            region: 'HK',
            edition: '标准版',
            cardType: 'key_card',
            channel: '闲鱼',
            status: 'backlog',
          },
          {
            slug: 'collect-ns',
            purchasePrice: 400,
            purchaseDate: '2026-01-03',
            region: 'HK',
            edition: '标准版',
            cardType: 'ns2_full',
            channel: '淘宝',
            status: 'sold',
            soldPrice: 320,
            soldDate: '2026-02-01',
          },
          {
            slug: 'collect-ns',
            purchasePrice: 500,
            purchaseDate: '2026-01-04',
            region: 'HK',
            edition: '标准版',
            cardType: 'ns2_full',
            channel: '拼多多',
            status: 'beaten',
          },
        ],
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as {
      items: EnrichedCollectionEntry[];
      summary: CollectionPortfolioSummary;
    };
    assert.equal(putJson.items.length, 4);
    for (const item of putJson.items) {
      assert.ok(item.id.length > 0);
      assert.ok(item.updatedAt.length > 0);
    }

    const ns1 = putJson.items.find((item) => item.cardType === 'ns1');
    assert.ok(ns1);
    assert.equal(ns1.titleZh, '收藏测试 NS1/NS2');
    assert.equal(ns1.platform, 'switch');
    assert.equal(ns1.cover, 'https://img.test/cover.jpg');
    assert.deepEqual(ns1.cardTypes, ['ns1', 'ns2_full']);
    assert.equal(ns1.currentMarketPrice, 300);
    assert.equal(ns1.marketSource, 'subsidy');
    assert.equal(ns1.estimatedResaleValue, 255);
    assert.equal(ns1.netPlayCost, 45);
    assert.equal(ns1.keyCardWarning, false);
    assert.equal(ns1.ns2UpgradeHint, '已有 Switch 2 实体版，可关注升级通行证或趁高价置换');

    const keyCard = putJson.items.find((item) => item.cardType === 'key_card');
    assert.ok(keyCard);
    assert.equal(keyCard.currentMarketPrice, 200);
    assert.equal(keyCard.estimatedResaleValue, 110);
    assert.equal(keyCard.netPlayCost, 140);
    assert.equal(keyCard.keyCardWarning, true);
    assert.equal(keyCard.ns2UpgradeHint, '钥匙卡首次需联网下载完整内容，二手残值低于完整实体卡');

    const sold = putJson.items.find((item) => item.status === 'sold');
    assert.ok(sold);
    assert.equal(sold.currentMarketPrice, 300);
    assert.equal(sold.estimatedResaleValue, 320);
    assert.equal(sold.netPlayCost, 80);

    const ns2Full = putJson.items.find((item) => item.status === 'beaten');
    assert.ok(ns2Full);
    assert.equal(ns2Full.estimatedResaleValue, 255);
    assert.equal(ns2Full.netPlayCost, 245);
    assert.equal(ns2Full.keyCardWarning, false);
    assert.equal(ns2Full.ns2UpgradeHint, null);

    assert.deepEqual(putJson.summary, {
      totalEntries: 4,
      totalOwned: 3,
      totalSold: 1,
      totalInvested: 1450,
      totalResaleValue: 940,
      totalRealizedReturn: 320,
      estimatedNetPlayCost: 510,
      avgNetPlayCost: 127.5,
      keyCardCount: 1,
    });

    const getRes = await runtime.app.request('http://127.0.0.1:18787/api/local/collection', { headers });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      items: EnrichedCollectionEntry[];
      summary: CollectionPortfolioSummary;
    };
    assert.equal(getJson.items.length, 4);
    assert.deepEqual(getJson.summary, putJson.summary);

    const exportRes = await runtime.app.request('http://127.0.0.1:18787/api/local/collection/export', {
      headers,
    });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-disposition') ?? '', /attachment; filename="cardradar-collection\.json"/);
    const exportJson = (await exportRes.json()) as {
      version: number;
      exportedAt: string;
      items: EnrichedCollectionEntry[];
      summary: CollectionPortfolioSummary;
    };
    assert.equal(exportJson.version, 1);
    assert.ok(exportJson.exportedAt.length > 0);
    assert.equal(exportJson.items.length, 4);
    assert.deepEqual(exportJson.summary, putJson.summary);

    const badRes = await runtime.app.request('http://127.0.0.1:18787/api/local/collection', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [{ slug: 'x', purchasePrice: 20_000, cardType: 'ns1', status: 'playing' }],
      }),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop alert config defaults, validates webhook scheme, and masks status', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-config',
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-config',
    'content-type': 'application/json',
  };

  try {
    const getRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', { headers });
    assert.equal(getRes.status, 200);
    const defaults = (await getRes.json()) as AlertConfig;
    assert.equal(defaults.desktopNotifications, true);
    assert.equal(defaults.checkIntervalMinutes, 30);
    assert.equal(defaults.webhookUrl, null);
    assert.equal(defaults.webhookFormat, 'generic');
    assert.equal(defaults.anonymousShareOptIn, false);
    assert.equal(defaults.anonymousShareCount, 0);

    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)']) {
      const badRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ webhookUrl: badUrl }),
      });
      assert.equal(badRes.status, 400);
    }

    const badInterval = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ checkIntervalMinutes: 4 }),
    });
    assert.equal(badInterval.status, 400);

    const putRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        webhookUrl: 'https://hooks.example.test/cardradar',
        checkIntervalMinutes: 15,
        webhookFormat: 'bark',
        anonymousShareOptIn: true,
      }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as AlertConfig;
    assert.equal(saved.webhookUrl, 'https://hooks.example.test/cardradar');
    assert.equal(saved.checkIntervalMinutes, 15);
    assert.equal(saved.webhookFormat, 'bark');
    assert.equal(saved.anonymousShareOptIn, true);
    assert.equal(saved.desktopNotifications, true);

    const statusRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers });
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    const statusJson = JSON.parse(statusText) as {
      collectionCount: number;
      alertHitsCount: number;
      alertsConfig: {
        hasWebhook: boolean;
        desktopNotifications: boolean;
        anonymousShareOptIn: boolean;
      };
    };
    assert.equal(statusJson.collectionCount, 0);
    assert.equal(statusJson.alertHitsCount, 0);
    assert.equal(statusJson.alertsConfig.hasWebhook, true);
    assert.equal(statusJson.alertsConfig.desktopNotifications, true);
    assert.equal(statusJson.alertsConfig.anonymousShareOptIn, true);
    assert.equal(statusText.includes('hooks.example.test'), false);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop alert check detects hits, dispatches sanitized webhook once, and supports force', async () => {
  const dir = tmpDir();
  const calls: Array<{ url: string; body: string }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, body });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'alert-secret-token',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer alert-secret-token',
    'content-type': 'application/json',
  };

  try {
    insertTestGame(runtime.db, {
      id: 'g-alert',
      slug: 'alert-game',
      titleZh: '提醒测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'alert-goods',
        gameId: 'g-alert',
        title: '提醒测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);

    const walletRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ accountLabel: 'my-secret-account-label', items: [] }),
    });
    assert.equal(walletRes.status, 200);
    const wishRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'alert-game', targetPrice: 150 }] }),
    });
    assert.equal(wishRes.status, 200);
    const configRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        webhookUrl: 'https://hooks.example.test/alert',
        webhookFormat: 'generic',
        anonymousShareOptIn: true,
      }),
    });
    assert.equal(configRes.status, 200);

    type CheckJson = {
      checkedAt: string;
      hits: Array<{ slug: string; hitTarget: boolean; currentBest: number | null }>;
      newlyTriggered: Array<{ slug: string; hitTarget: boolean }>;
      webhookSent: boolean;
      webhookError: string | null;
    };

    const firstRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(firstRes.status, 200);
    const first = (await firstRes.json()) as CheckJson;
    assert.equal(first.hits.length, 1);
    assert.equal(first.hits[0]?.hitTarget, true);
    assert.equal(first.hits[0]?.currentBest, 100);
    assert.equal(first.newlyTriggered.length, 1);
    assert.equal(first.webhookSent, true);
    assert.equal(first.webhookError, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://hooks.example.test/alert');
    const payloadText = calls[0]?.body ?? '';
    assert.equal(payloadText.includes('alert-secret-token'), false);
    assert.equal(payloadText.includes('my-secret-account-label'), false);
    assert.equal(payloadText.includes('accountLabel'), false);
    const payload = JSON.parse(payloadText) as {
      event: string;
      title: string;
      hits: Array<{ slug: string }>;
    };
    assert.equal(payload.event, 'cardradar_price_alert');
    assert.equal(payload.hits[0]?.slug, 'alert-game');

    const secondRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(secondRes.status, 200);
    const second = (await secondRes.json()) as CheckJson;
    assert.equal(second.hits.length, 1);
    assert.equal(second.newlyTriggered.length, 0);
    assert.equal(second.webhookSent, false);
    assert.equal(calls.length, 1);

    const thirdRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(thirdRes.status, 200);
    const third = (await thirdRes.json()) as CheckJson;
    assert.equal(third.newlyTriggered.length, 1);
    assert.equal(third.webhookSent, true);
    assert.equal(calls.length, 2);

    const fourthRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true, dispatchWebhook: false }),
    });
    assert.equal(fourthRes.status, 200);
    const fourth = (await fourthRes.json()) as CheckJson;
    assert.equal(fourth.newlyTriggered.length, 1);
    assert.equal(fourth.webhookSent, false);
    assert.equal(calls.length, 2);
    assert.equal(fs.existsSync(path.join(dir, 'alert-state.json')), true);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop alert webhook test endpoint uses mock fetch, saved config, and validates URL', async () => {
  const dir = tmpDir();
  const calls: Array<{ url: string; body: string }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('fail.example')) throw new Error('network down');
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, body });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-alert-test',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-alert-test',
    'content-type': 'application/json',
  };

  try {
    const feishuRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        webhookUrl: 'https://hooks.example.test/test',
        webhookFormat: 'feishu',
      }),
    });
    assert.equal(feishuRes.status, 200);
    assert.deepEqual(await feishuRes.json(), { ok: true, status: 200 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://hooks.example.test/test');
    const feishuPayload = JSON.parse(calls[0]?.body ?? '{}') as {
      msg_type: string;
      content: { text: string };
    };
    assert.equal(feishuPayload.msg_type, 'text');
    assert.match(feishuPayload.content.text, /CardRadar 测试通知/);

    const badUrlRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({ webhookUrl: 'file:///etc/passwd' }),
    });
    assert.equal(badUrlRes.status, 400);
    assert.equal(calls.length, 1);

    const failRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://fail.example/hook' }),
    });
    assert.equal(failRes.status, 200);
    const failJson = (await failRes.json()) as { ok: boolean; error?: string };
    assert.equal(failJson.ok, false);
    assert.ok(failJson.error && failJson.error.length > 0);

    const saveRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        webhookUrl: 'https://hooks.example.test/saved',
        webhookFormat: 'dingtalk',
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(savedRes.status, 200);
    assert.deepEqual(await savedRes.json(), { ok: true, status: 200 });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.url, 'https://hooks.example.test/saved');
    const dingtalkPayload = JSON.parse(calls[1]?.body ?? '{}') as {
      msgtype: string;
      text: { content: string };
    };
    assert.equal(dingtalkPayload.msgtype, 'text');
    assert.match(dingtalkPayload.text.content, /CardRadar 测试通知/);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar syncs cloud snapshot, stores local wallet, and estimates personalized price', async () => {
  const dir = tmpDir();
  const cloudDb = openDb(':memory:');
  const now = new Date().toISOString();
  cloudDb
    .prepare(
      `INSERT INTO games (id, slug, title_zh, title_original, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('g-totk', 'zelda-totk', '塞尔达传说 王国之泪', 'Tears of the Kingdom', now, now);
  ingestObservations(cloudDb, [
    {
      goodsId: 'cloud-sub-1',
      gameId: 'g-totk',
      title: '塞尔达传说 王国之泪 港版 中文',
      listPrice: 329,
      finalPrice: 268,
      subsidy: true,
      verifiedSubsidy: true,
      source: 'activity',
      observedAt: now,
    },
  ]);
  const snapshot = exportPublicSnapshot(cloudDb);
  cloudDb.close();

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    // 旧服务端没有 v2 增量接口：模拟 404，验证 sidecar 无缝回退 /api/snapshot。
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok',
    'content-type': 'application/json',
  };

  try {
    // 1. Sync cloud snapshot into local SQLite
    const syncRes = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as { imported: { observationsInserted: number } };
    assert.equal(syncJson.imported.observationsInserted, 1);

    // 2. Save local wallet with a 200-30 subsidy coupon + 5 checkin coupon
    const validFrom = new Date(Date.now() - 60_000).toISOString();
    const validTo = new Date(Date.now() + 86_400_000).toISOString();
    const walletRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        accountLabel: 'my-local-pdd',
        items: [
          {
            id: 'c-200-30',
            type: 'platform_subsidy',
            title: '满200减30',
            discountKind: 'fixed_amount',
            amount: 30,
            percent: null,
            maxDiscount: null,
            threshold: 200,
            validFrom,
            validTo,
            stackable: false,
          },
          {
            id: 'c-chk-5',
            type: 'checkin',
            title: '签到5元',
            discountKind: 'fixed_amount',
            amount: 5,
            percent: null,
            maxDiscount: null,
            threshold: 0,
            validFrom,
            validTo,
            stackable: true,
          },
        ],
      }),
    });
    assert.equal(walletRes.status, 200);

    // 3. Personalized estimate: 268 - 30 - 5 = 233
    const estRes = await runtime.app.request('http://127.0.0.1:18787/api/local/estimate/zelda-totk', {
      headers,
    });
    assert.equal(estRes.status, 200);
    const estJson = (await estRes.json()) as {
      estimate: { estimatedFinalPrice: number; estimatedSavings: number; applied: unknown[] };
    };
    assert.equal(estJson.estimate.estimatedFinalPrice, 233);
    assert.equal(estJson.estimate.estimatedSavings, 35);
    assert.equal(estJson.estimate.applied.length, 2);

    // 4. Wishlist detects target price hit (233 <= 240)
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'zelda-totk', targetPrice: 240 }] }),
    });
    const wishRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', { headers });
    const wishJson = (await wishRes.json()) as { items: Array<{ hitTarget: boolean; personalizedPrice: number }> };
    assert.equal(wishJson.items[0]?.hitTarget, true);
    assert.equal(wishJson.items[0]?.personalizedPrice, 233);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar halts alerts and webhooks when the session needs verification (P0-1)', async () => {
  const dir = tmpDir();
  const webhookCalls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    webhookCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-halt',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-halt',
    'content-type': 'application/json',
  };

  try {
    insertTestGame(runtime.db, {
      id: 'g-halt',
      slug: 'halt-game',
      titleZh: '熔断测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'halt-goods',
        gameId: 'g-halt',
        title: '熔断测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);

    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'halt-game', targetPrice: 150 }] }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://hooks.example.test/halt' }),
    });

    // IDLE -> QR_READY -> SCANNING -> NEED_VERIFY
    for (const action of ['start_qr', 'mark_scanned']) {
      const res = await runtime.app.request('http://127.0.0.1:18787/api/local/session/action', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action }),
      });
      assert.equal(res.status, 200);
    }
    const needVerify = await runtime.app.request('http://127.0.0.1:18787/api/local/session/action', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'mark_need_verify', reason: 'slider' }),
    });
    assert.equal(needVerify.status, 200);
    assert.equal(((await needVerify.json()) as { state: string }).state, 'NEED_VERIFY');

    const statusRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      halted: boolean;
      sessionState: string;
      session: { state: string };
      alertHitsCount: number;
      scheduler: { enabled: boolean; intervalMs: number };
    };
    assert.equal(status.halted, true);
    assert.equal(status.sessionState, 'NEED_VERIFY');
    assert.equal(status.session.state, 'NEED_VERIFY');
    assert.equal(status.alertHitsCount, 0);
    assert.equal(status.scheduler.enabled, false);
    assert.equal(status.scheduler.intervalMs, 0);

    const wishRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', { headers });
    assert.equal(wishRes.status, 200);
    const wish = (await wishRes.json()) as {
      items: Array<{
        hit: boolean;
        hitTarget: boolean;
        currentBest: number | null;
        haltedReason?: string;
      }>;
    };
    assert.equal(wish.items[0]?.hit, false);
    assert.equal(wish.items[0]?.hitTarget, false);
    assert.equal(wish.items[0]?.currentBest, null);
    assert.equal(wish.items[0]?.haltedReason, 'session_need_verify');

    const checkRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(checkRes.status, 200);
    assert.deepEqual(await checkRes.json(), {
      ok: true,
      halted: true,
      reason: 'session_need_verify',
      hits: [],
      newlyTriggered: 0,
      webhooksSent: 0,
    });
    assert.equal(webhookCalls.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'alert-state.json')), false);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar blocks non-read public API writes (P1-1)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-readonly',
  });
  const headers = {
    host: '127.0.0.1:18787',
    'content-type': 'application/json',
  };

  try {
    for (const pathname of ['/api/ingest/observations', '/api/tips']) {
      const res = await runtime.app.request(`http://127.0.0.1:18787${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 403, `${pathname} must be blocked on desktop sidecar`);
      assert.deepEqual(await res.json(), { error: 'DESKTOP_READ_ONLY_PUBLIC_API' });
    }

    // 公开只读接口仍可访问（客户端只挂载本地价格库的只读查询）。
    const readRes = await runtime.app.request('http://127.0.0.1:18787/api/games', { headers });
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { games: unknown[] };
    assert.ok(Array.isArray(readBody.games));

    // 本地受 Token 保护的写入接口不受影响。
    const localRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', {
      method: 'PUT',
      headers: { ...headers, authorization: 'Bearer tok-readonly' },
      body: JSON.stringify({ accountLabel: 'local', items: [] }),
    });
    assert.equal(localRes.status, 200);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop alert webhook failures stay retryable and force resends (P1-2)', async () => {
  const dir = tmpDir();
  let attempts = 0;
  const mockFetch = (async () => {
    attempts += 1;
    return attempts === 1
      ? new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-retry',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-retry',
    'content-type': 'application/json',
  };

  try {
    insertTestGame(runtime.db, {
      id: 'g-retry',
      slug: 'retry-game',
      titleZh: '重试测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'retry-goods',
        gameId: 'g-retry',
        title: '重试测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'retry-game', targetPrice: 150 }] }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://hooks.example.test/retry' }),
    });

    type CheckJson = {
      newlyTriggered: Array<{ slug: string }>;
      webhookSent: boolean;
      webhookError: string | null;
      lastDelivery: { ok: boolean; error: string | null; at: string } | null;
    };

    const firstRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(firstRes.status, 200);
    const first = (await firstRes.json()) as CheckJson;
    assert.equal(first.newlyTriggered.length, 1);
    assert.equal(first.webhookSent, false);
    assert.match(first.webhookError ?? '', /HTTP 500/);
    assert.equal(first.lastDelivery?.ok, false);
    assert.match(first.lastDelivery?.error ?? '', /HTTP 500/);
    assert.ok(first.lastDelivery?.at);
    // 失败不能推进已通知状态，否则后续永远不会重试。
    assert.equal(fs.existsSync(path.join(dir, 'alert-state.json')), false);
    assert.equal(attempts, 1);

    const statusAfterFailure = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers,
    });
    const statusFailureJson = (await statusAfterFailure.json()) as {
      lastDelivery: { ok: boolean } | null;
    };
    assert.equal(statusFailureJson.lastDelivery?.ok, false);

    // 第二次不带 force 也应重试，因为上一次没有成功投递。
    const secondRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(secondRes.status, 200);
    const second = (await secondRes.json()) as CheckJson;
    assert.equal(second.newlyTriggered.length, 1);
    assert.equal(second.webhookSent, true);
    assert.equal(second.webhookError, null);
    assert.equal(second.lastDelivery?.ok, true);
    assert.equal(attempts, 2);

    const thirdRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const third = (await thirdRes.json()) as CheckJson;
    assert.equal(third.newlyTriggered.length, 0);
    assert.equal(third.webhookSent, false);
    assert.equal(attempts, 2);

    const forceRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true }),
    });
    const forced = (await forceRes.json()) as CheckJson;
    assert.equal(forced.newlyTriggered.length, 1);
    assert.equal(forced.webhookSent, true);
    assert.equal(attempts, 3);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop alert scheduler is optional, records metadata, and stops cleanly (P1-3)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-scheduler',
    alertIntervalMs: 20,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-scheduler',
    'content-type': 'application/json',
  };

  try {
    insertTestGame(runtime.db, {
      id: 'g-sched',
      slug: 'sched-game',
      titleZh: '调度测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'sched-goods',
        gameId: 'g-sched',
        title: '调度测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'sched-game', targetPrice: 150 }] }),
    });

    let lastCheckedAt: string | null = null;
    for (let attempt = 0; attempt < 50 && lastCheckedAt == null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const statusRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
        headers,
      });
      const status = (await statusRes.json()) as {
        scheduler: { enabled: boolean; intervalMs: number; lastCheckedAt: string | null; lastError: string | null };
      };
      assert.equal(status.scheduler.enabled, true);
      assert.equal(status.scheduler.intervalMs, 20);
      lastCheckedAt = status.scheduler.lastCheckedAt;
    }
    assert.ok(lastCheckedAt);
    assert.equal(fs.existsSync(path.join(dir, 'alert-state.json')), true);

    runtime.stopScheduler();
    const stoppedRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers });
    const stopped = (await stoppedRes.json()) as { scheduler: { enabled: boolean } };
    assert.equal(stopped.scheduler.enabled, false);
  } finally {
    runtime.stopScheduler();
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop local backup round-trips collection, wishlist and wallet without credentials', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'super-secret-auth-token',
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer super-secret-auth-token',
    'content-type': 'application/json',
  };

  try {
    await runtime.app.request('http://127.0.0.1:18787/api/local/collection', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          {
            slug: 'backup-game',
            purchasePrice: 268,
            purchaseDate: '2026-01-01',
            region: 'HK',
            edition: '标准版',
            cardType: 'ns1',
            channel: '京东',
            status: 'playing',
          },
        ],
      }),
    });
    const validFrom = new Date(Date.now() - 60_000).toISOString();
    const validTo = new Date(Date.now() + 86_400_000).toISOString();
    await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        accountLabel: 'pdd-local-account',
        items: [
          {
            id: 'backup-coupon',
            type: 'platform_subsidy',
            title: '满200减30',
            discountKind: 'fixed_amount',
            amount: 30,
            percent: null,
            maxDiscount: null,
            threshold: 200,
            validFrom,
            validTo,
            stackable: false,
          },
        ],
      }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          {
            slug: 'backup-game',
            targetPrice: 150,
            note: '备份测试',
            addedAt: '2026-01-02T03:04:05.000Z',
          },
        ],
      }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://hooks.example.test/private-webhook' }),
    });

    const exportRes = await runtime.app.request('http://127.0.0.1:18787/api/local/backup', { headers });
    assert.equal(exportRes.status, 200);
    const exportText = await exportRes.text();
    // 凭据 / Webhook 配置绝不能出现在备份中。
    assert.equal(exportText.includes('super-secret-auth-token'), false);
    assert.equal(exportText.includes('hooks.example.test'), false);
    assert.equal(exportText.includes('private-webhook'), false);
    assert.equal(exportText.includes('webhookUrl'), false);
    assert.equal(exportText.includes('cookie'), false);
    assert.equal(exportText.includes('authToken'), false);

    const backup = JSON.parse(exportText) as {
      version: number;
      exportedAt: string;
      collection: Array<{ id: string; slug: string }>;
      wishlist: Array<{ slug: string; targetPrice: number; note?: string; addedAt: string }>;
      wallet: { accountLabel: string; items: Array<{ id: string; amount: number | null }> } | null;
    };
    assert.equal(backup.version, 1);
    assert.ok(backup.exportedAt);
    assert.equal(backup.collection.length, 1);
    assert.equal(backup.collection[0]?.slug, 'backup-game');
    assert.equal(backup.wishlist.length, 1);
    assert.equal(backup.wishlist[0]?.targetPrice, 150);
    assert.equal(backup.wishlist[0]?.addedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(backup.wallet?.accountLabel, 'pdd-local-account');
    assert.equal(backup.wallet?.items.length, 1);

    // 在全新的数据目录中导入并验证数据完整恢复。
    const restoreDir = tmpDir();
    const restored = createDesktopRuntime({
      dataDir: restoreDir,
      dbPath: path.join(restoreDir, 'local.db'),
      authToken: 'restore-token',
    });
    const restoreHeaders = {
      host: '127.0.0.1:18787',
      authorization: 'Bearer restore-token',
      'content-type': 'application/json',
    };
    try {
      const importRes = await restored.app.request('http://127.0.0.1:18787/api/local/backup', {
        method: 'POST',
        headers: restoreHeaders,
        body: JSON.stringify(backup),
      });
      assert.equal(importRes.status, 200);
      const imported = (await importRes.json()) as {
        ok: boolean;
        counts: { collection: number; wishlist: number; wallet: number };
      };
      assert.equal(imported.ok, true);
      assert.deepEqual(imported.counts, { collection: 1, wishlist: 1, wallet: 1 });

      const collectionRes = await restored.app.request(
        'http://127.0.0.1:18787/api/local/collection',
        { headers: restoreHeaders },
      );
      const collectionJson = (await collectionRes.json()) as {
        items: Array<{ id: string; slug: string; purchasePrice: number }>;
      };
      assert.equal(collectionJson.items.length, 1);
      assert.equal(collectionJson.items[0]?.id, backup.collection[0]?.id);
      assert.equal(collectionJson.items[0]?.purchasePrice, 268);

      const wishlistRes = await restored.app.request(
        'http://127.0.0.1:18787/api/local/wishlist',
        { headers: restoreHeaders },
      );
      const wishlistJson = (await wishlistRes.json()) as {
        items: Array<{ slug: string; targetPrice: number; addedAt: string }>;
      };
      assert.equal(wishlistJson.items[0]?.targetPrice, 150);
      assert.equal(wishlistJson.items[0]?.addedAt, '2026-01-02T03:04:05.000Z');

      const walletRes = await restored.app.request('http://127.0.0.1:18787/api/local/wallet', {
        headers: restoreHeaders,
      });
      const walletJson = (await walletRes.json()) as {
        accountLabel: string;
        items: Array<{ id: string; amount: number | null }>;
      };
      assert.equal(walletJson.accountLabel, 'pdd-local-account');
      assert.equal(walletJson.items[0]?.id, 'backup-coupon');
      assert.equal(walletJson.items[0]?.amount, 30);

      // 备份不包含 Webhook 配置，恢复端不应被静默写入。
      const configRes = await restored.app.request(
        'http://127.0.0.1:18787/api/local/alerts/config',
        { headers: restoreHeaders },
      );
      const config = (await configRes.json()) as { webhookUrl: string | null };
      assert.equal(config.webhookUrl, null);

      // 严格 schema：未知字段 / 非法版本应被拒绝。
      for (const invalid of [
        { version: 1, token: 'leak' },
        { version: 2, collection: [] },
        { version: 1, wallet: { accountLabel: 'x', items: [], cookie: 'nope' } },
      ]) {
        const badRes = await restored.app.request('http://127.0.0.1:18787/api/local/backup', {
          method: 'POST',
          headers: restoreHeaders,
          body: JSON.stringify(invalid),
        });
        assert.equal(badRes.status, 400);
      }
    } finally {
      await restored.close();
      fs.rmSync(restoreDir, { recursive: true, force: true });
    }
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop wallet dedupes coupon ids and wishlist preserves addedAt (P2)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-dedupe',
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-dedupe',
    'content-type': 'application/json',
  };
  const validFrom = new Date(Date.now() - 60_000).toISOString();
  const validTo = new Date(Date.now() + 86_400_000).toISOString();
  const coupon = (id: string, amount: number) => ({
    id,
    type: 'platform_subsidy',
    title: `券 ${amount}`,
    discountKind: 'fixed_amount',
    amount,
    percent: null,
    maxDiscount: null,
    threshold: 0,
    validFrom,
    validTo,
    stackable: true,
  });

  try {
    const walletRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        accountLabel: 'local',
        items: [coupon('dup-coupon', 30), coupon('dup-coupon', 40)],
      }),
    });
    assert.equal(walletRes.status, 200);
    const wallet = (await walletRes.json()) as {
      items: Array<{ id: string; amount: number | null }>;
    };
    assert.equal(wallet.items.length, 1);
    assert.equal(wallet.items[0]?.id, 'dup-coupon');
    assert.equal(wallet.items[0]?.amount, 40);

    const firstWish = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          {
            slug: 'wish-game',
            targetPrice: 150,
            addedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    });
    assert.equal(firstWish.status, 200);

    const secondWish = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          {
            slug: 'wish-game',
            targetPrice: 120,
            addedAt: '2030-01-01T00:00:00.000Z',
          },
        ],
      }),
    });
    assert.equal(secondWish.status, 200);
    const secondWishJson = (await secondWish.json()) as {
      items: Array<{ slug: string; targetPrice: number; addedAt: string }>;
    };
    assert.equal(secondWishJson.items[0]?.targetPrice, 120);
    assert.equal(secondWishJson.items[0]?.addedAt, '2026-01-01T00:00:00.000Z');

    const persistedWish = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      headers,
    });
    const persistedWishJson = (await persistedWish.json()) as {
      items: Array<{ addedAt: string }>;
    };
    assert.equal(persistedWishJson.items[0]?.addedAt, '2026-01-01T00:00:00.000Z');

    for (const badPrice of [19, 2001]) {
      const badRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ items: [{ slug: 'wish-game', targetPrice: badPrice }] }),
      });
      assert.equal(badRes.status, 400);
    }
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar wires PDD QR login, wallet sync, serial claims, verification halt and resume', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-pdd',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-pdd',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  let closed = false;

  try {
    // 1. 用户手动录入的券必须在后续 PDD 同步与领券合并中被保留。
    const manualCoupon = memoryCoupon('manual-coupon', 8, {
      title: '手动录入券',
      status: 'available',
      claimedAt: new Date().toISOString(),
    });
    const manualWalletRes = await runtime.app.request(`${baseUrl}/api/local/wallet`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ accountLabel: 'manual-wallet', items: [manualCoupon] }),
    });
    assert.equal(manualWalletRes.status, 200);

    // 2. 扫码启动 → 轮询已扫码 → 轮询登录成功。
    const startRes = await runtime.app.request(`${baseUrl}/api/local/pdd/qr/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as { ok: boolean; session: QrLoginSession };
    assert.equal(started.ok, true);
    assert.equal(started.session.state, 'QR_READY');
    assert.match(started.session.qrImage, /^data:image\/png;base64,/);
    const sessionId = started.session.sessionId;
    assert.ok(sessionId.length > 0);

    const pollUrl = `${baseUrl}/api/local/pdd/qr/poll?sessionId=${encodeURIComponent(sessionId)}`;
    const firstPoll = await runtime.app.request(pollUrl, { headers });
    assert.equal(firstPoll.status, 200);
    const firstPollJson = (await firstPoll.json()) as { ok: boolean; session: QrLoginSession };
    assert.equal(firstPollJson.ok, true);
    assert.equal(firstPollJson.session.state, 'SCANNING');

    const secondPoll = await runtime.app.request(pollUrl, { headers });
    assert.equal(secondPoll.status, 200);
    const secondPollJson = (await secondPoll.json()) as { ok: boolean; session: QrLoginSession };
    assert.equal(secondPollJson.ok, true);
    assert.equal(secondPollJson.session.state, 'LOGGED_IN');
    assert.equal(secondPollJson.session.accountLabel, 'pdd***88');

    const sessionRes = await runtime.app.request(`${baseUrl}/api/local/session`, { headers });
    const sessionJson = (await sessionRes.json()) as { state: string; accountLabel: string | null };
    assert.equal(sessionJson.state, 'LOGGED_IN');
    assert.equal(sessionJson.accountLabel, 'pdd***88');

    // 3. 同步适配器里的真实券包：手动券保留，新券按 id 合并。
    adapter.wallet = memoryWallet('pdd***88', [
      memoryCoupon('pdd-coupon-1', 20, {
        status: 'available',
        claimedAt: new Date().toISOString(),
      }),
    ]);
    const syncRes = await runtime.app.request(`${baseUrl}/api/local/pdd/wallet/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(syncRes.status, 200);
    const synced = (await syncRes.json()) as {
      ok: boolean;
      wallet: UserCouponWallet;
      syncedCount: number;
    };
    assert.equal(synced.ok, true);
    assert.equal(synced.syncedCount, 1);
    const syncedIds = synced.wallet.items.map((item) => item.id);
    assert.ok(syncedIds.includes('manual-coupon'));
    assert.ok(syncedIds.includes('pdd-coupon-1'));
    assert.equal(
      synced.wallet.items.find((item) => item.id === 'manual-coupon')?.title,
      '手动录入券',
    );

    // 4. 串行领取两张免费券，结果落盘并把新券合并进本地券包。
    adapter.entryCoupons.coupon_center = [
      memoryCoupon('claim-1', 10, { status: 'pending_claim' }),
      memoryCoupon('claim-2', 15, { status: 'pending_claim' }),
    ];
    type ClaimRunJson = {
      ok: boolean;
      halted: boolean;
      summary: {
        executed: number;
        claimed: number;
        skipped: number;
        failed: number;
        stoppedBy: string;
        results: CouponClaimResult[];
      };
      wallet: UserCouponWallet | null;
      error?: { code: string; message: string };
    };
    const claimRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(claimRes.status, 200);
    const claimed = (await claimRes.json()) as ClaimRunJson;
    assert.equal(claimed.ok, true);
    assert.equal(claimed.halted, false);
    assert.equal(claimed.summary.executed, 2);
    assert.equal(claimed.summary.claimed, 2);
    assert.equal(claimed.summary.stoppedBy, 'drained');
    assert.equal(adapter.claimCalls.length, 2);
    assert.equal(adapter.maxConcurrentClaims, 1);
    const claimedIds = claimed.wallet?.items.map((item) => item.id) ?? [];
    assert.ok(claimedIds.includes('claim-1'));
    assert.ok(claimedIds.includes('claim-2'));
    assert.ok(claimedIds.includes('manual-coupon'));

    const historyPath = path.join(dir, 'claim-history.json');
    assert.equal(fs.existsSync(historyPath), true);
    const firstHistory = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as CouponClaimResult[];
    assert.equal(firstHistory.length, 2);

    // 5. 下一张券触发 NEED_VERIFY：立即熔断、阻断告警并落盘 need_verify 结果。
    adapter.entryCoupons.coupon_center = [
      memoryCoupon('claim-3', 25, { status: 'pending_claim' }),
    ];
    adapter.needVerifyNextClaim = true;
    const haltRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(haltRes.status, 200);
    const halted = (await haltRes.json()) as ClaimRunJson;
    assert.equal(halted.ok, true);
    assert.equal(halted.halted, true);
    assert.equal(halted.summary.stoppedBy, 'need_verify');
    assert.equal(halted.error?.code, 'NEED_VERIFY');

    const haltedSessionRes = await runtime.app.request(`${baseUrl}/api/local/session`, { headers });
    const haltedSession = (await haltedSessionRes.json()) as { state: string };
    assert.equal(haltedSession.state, 'NEED_VERIFY');
    assert.ok(
      adapter.notifications.some((notification) => /验证/.test(notification.title)),
      'NEED_VERIFY 应触发本地通知',
    );

    const blockedSyncRes = await runtime.app.request(`${baseUrl}/api/local/pdd/wallet/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(blockedSyncRes.status, 200);
    const blockedSync = (await blockedSyncRes.json()) as {
      ok: boolean;
      halted: boolean;
      error: { code: string; message: string };
    };
    assert.equal(blockedSync.ok, false);
    assert.equal(blockedSync.halted, true);
    assert.equal(blockedSync.error.code, 'NEED_VERIFY');

    const blockedRunRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(blockedRunRes.status, 200);
    const blockedRun = (await blockedRunRes.json()) as ClaimRunJson;
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.halted, true);
    assert.equal(blockedRun.error?.code, 'NEED_VERIFY');

    const historyRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/history`, {
      headers,
    });
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as {
      history: CouponClaimResult[];
      remainingQuota: number;
      dailyLimit: number;
      halted: boolean;
      running: boolean;
    };
    assert.equal(historyJson.halted, true);
    assert.equal(historyJson.running, false);
    assert.equal(historyJson.dailyLimit, 30);
    assert.equal(historyJson.remainingQuota, 27);
    assert.equal(historyJson.history.length, 3);
    assert.equal(historyJson.history.at(-1)?.status, 'need_verify');

    // 6. 人工完成验证后恢复：会话与编排器都回到可继续状态。
    const resumeRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/resume`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(resumeRes.status, 200);
    const resumed = (await resumeRes.json()) as {
      ok: boolean;
      session: QrLoginSession;
      halted: boolean;
    };
    assert.equal(resumed.ok, true);
    assert.equal(resumed.halted, false);
    assert.notEqual(resumed.session.state, 'NEED_VERIFY');

    const resumedRunRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(resumedRunRes.status, 200);
    const resumedRun = (await resumedRunRes.json()) as ClaimRunJson;
    assert.equal(resumedRun.ok, true);
    assert.equal(resumedRun.halted, false);
    assert.equal(resumedRun.summary.claimed, 1);
    assert.equal(adapter.claimCalls.length, 4);
    assert.ok(
      (resumedRun.wallet?.items.map((item) => item.id) ?? []).includes('claim-3'),
    );

    const finalHistory = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as CouponClaimResult[];
    assert.equal(finalHistory.length, 4);
    assert.equal(finalHistory.at(-1)?.status, 'claimed');

    // 7. 退出登录清理会话与编排器。
    const logoutRes = await runtime.app.request(`${baseUrl}/api/local/pdd/logout`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(logoutRes.status, 200);
    const loggedOut = (await logoutRes.json()) as { ok: boolean; session: QrLoginSession };
    assert.equal(loggedOut.ok, true);
    assert.equal(loggedOut.session.state, 'IDLE');
    assert.equal(adapter.logoutCalls, 1);

    await runtime.close();
    closed = true;
    assert.equal(adapter.disposed, true);
  } finally {
    if (!closed) await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar does not create the PDD adapter/profile before a PDD API call', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-pdd-lazy',
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-pdd-lazy',
  };
  try {
    const statusRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers,
    });
    assert.equal(statusRes.status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'pdd-profile')), false);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sidecar sets anti-framing headers on local and public responses (P1 security)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-headers',
  });
  const headers = { host: '127.0.0.1:18787', authorization: 'Bearer tok-headers' };
  try {
    for (const pathname of ['/api/local/status', '/api/stats', '/api/games']) {
      const res = await runtime.app.request(`http://127.0.0.1:18787${pathname}`, { headers });
      assert.equal(res.status, 200, `${pathname} 应可访问`);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', `${pathname} 必须禁止被 iframe 嵌入`);
      assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    }
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sync rejects SSRF targets while allowing configured same-origin (P1)', async () => {
  const dir = tmpDir();
  const calls: string[] = [];
  const snapshot = { version: 1, exportedAt: new Date().toISOString(), games: [] };
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-ssrf',
    cloudApiBase: 'http://127.0.0.1:18999',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-ssrf',
    'content-type': 'application/json',
  };
  try {
    // 空白请求体走已配置的同源地址（本地开发 http 同样放行）。
    const sameOrigin = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(sameOrigin.status, 200);
    // v2 先行：先请求增量价格接口，旧服务端 404 后再回退旧全量快照。
    assert.equal(calls.length, 2);
    assert.equal(calls[0], 'http://127.0.0.1:18999/api/snapshot/prices');
    assert.equal(calls[1], 'http://127.0.0.1:18999/api/snapshot');

    for (const target of [
      'http://127.0.0.1:1234',
      'http://localhost:9999',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.8/snapshot',
      'http://192.168.1.10',
      'https://user:pass@evil.example.test/api',
    ]) {
      const res = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
        method: 'POST',
        headers,
        body: JSON.stringify({ cloudApiBase: target }),
      });
      assert.equal(res.status, 400, `${target} 必须被拒绝（SSRF）`);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'UNSAFE_SYNC_TARGET');
    }
    // 非 http(s) 协议在归一化阶段就被拒绝（同样是 400）。
    for (const target of ['file:///etc/passwd', 'javascript:alert(1)']) {
      const res = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
        method: 'POST',
        headers,
        body: JSON.stringify({ cloudApiBase: target }),
      });
      assert.equal(res.status, 400, `${target} 必须被拒绝`);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'INVALID_CLOUD_URL');
    }
    assert.equal(calls.length, 2, '被拒绝的目标绝不发起真实请求');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sync sends If-None-Match and short-circuits on 304 without re-importing (P1)', async () => {
  const dir = tmpDir();
  const cloudDb = openDb(':memory:');
  const now = new Date().toISOString();
  cloudDb
    .prepare(
      `INSERT INTO games (id, slug, title_zh, title_original, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('g-etag', 'etag-game', 'ETag 测试游戏', 'ETag Game', now, now);
  ingestObservations(cloudDb, [
    {
      goodsId: 'etag-goods',
      gameId: 'g-etag',
      title: 'ETag 测试游戏 港版',
      listPrice: 299,
      finalPrice: 268,
      subsidy: true,
      verifiedSubsidy: true,
      source: 'activity',
      observedAt: now,
    },
  ]);
  const snapshot = exportPublicSnapshot(cloudDb);
  cloudDb.close();

  const seenIfNoneMatch: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    // 旧服务端：增量价格接口 404，回退 /api/snapshot 继续用 snapshotEtag 走 304。
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    const header = new Headers(init?.headers).get('if-none-match');
    seenIfNoneMatch.push(header ?? '');
    if (header === '"snapshot-v1"') {
      return new Response(null, { status: 304 });
    }
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: '"snapshot-v1"' },
    });
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-etag',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-etag',
    'content-type': 'application/json',
  };
  try {
    const first = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(first.status, 200);
    const firstJson = (await first.json()) as {
      notModified: boolean;
      imported: { observationsInserted: number };
      meta: { snapshotEtag?: string };
    };
    assert.equal(firstJson.notModified, false);
    assert.equal(firstJson.imported.observationsInserted, 1);
    assert.equal(firstJson.meta.snapshotEtag, '"snapshot-v1"');
    assert.equal(seenIfNoneMatch[0], '');

    const statsBefore = (await (
      await runtime.app.request('http://127.0.0.1:18787/api/stats', { headers })
    ).json()) as unknown;

    const second = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(second.status, 200);
    const secondJson = (await second.json()) as {
      notModified: boolean;
      imported: unknown;
      meta: { snapshotEtag?: string };
    };
    assert.equal(seenIfNoneMatch[1], '"snapshot-v1"', '第二次同步必须带上 If-None-Match');
    assert.equal(secondJson.notModified, true);
    assert.equal(secondJson.imported, null);
    assert.equal(secondJson.meta.snapshotEtag, '"snapshot-v1"');

    const statsAfter = (await (
      await runtime.app.request('http://127.0.0.1:18787/api/stats', { headers })
    ).json()) as unknown;
    assert.deepEqual(statsAfter, statsBefore, '304 不应触发本地 SQLite 重导');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop corrupted JSON files are backed up as *.corrupt-<ts> and fall back to defaults (P1)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-corrupt',
  });
  const headers = { host: '127.0.0.1:18787', authorization: 'Bearer tok-corrupt' };
  try {
    fs.writeFileSync(path.join(dir, 'wallet.json'), '{ "items": [ truncated', 'utf8');
    const res = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', { headers });
    assert.equal(res.status, 200);
    const wallet = (await res.json()) as { accountLabel: string; items: unknown[] };
    assert.equal(wallet.items.length, 0);
    assert.equal(wallet.accountLabel, '本机券包');

    const backups = fs.readdirSync(dir).filter((name) => name.startsWith('wallet.json.corrupt-'));
    assert.equal(backups.length, 1, '损坏文件必须先备份再回退');
    assert.equal(fs.existsSync(path.join(dir, 'wallet.json')), false);
    const backupText = fs.readFileSync(path.join(dir, backups[0] as string), 'utf8');
    assert.match(backupText, /truncated/);

    // 第二次读取不再产生新备份。
    await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', { headers });
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('wallet.json.corrupt-')).length, 1);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop PDD browser operations are mutually exclusive and return 409 on overlap (P0-1)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.claimDelayMs = 60;
  adapter.entryCoupons.coupon_center = [memoryCoupon('overlap-1', 10, { status: 'pending_claim' })];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-gate',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-gate',
    'content-type': 'application/json',
  };
  const body = JSON.stringify({ entries: ['coupon_center'] });
  try {
    const firstRun = runtime.app.request('http://127.0.0.1:18787/api/local/pdd/claim/run', {
      method: 'POST',
      headers,
      body,
    });
    // 等第一个请求真正拿到互斥门。
    await new Promise((resolve) => setTimeout(resolve, 15));

    for (const pathname of ['/api/local/pdd/claim/run', '/api/local/pdd/wallet/sync', '/api/local/pdd/qr/start']) {
      const overlap = await runtime.app.request(`http://127.0.0.1:18787${pathname}`, {
        method: 'POST',
        headers,
        body,
      });
      assert.equal(overlap.status, 409, `${pathname} 并发冲突必须返回 409`);
      const payload = (await overlap.json()) as { ok: boolean; error: { message: string } };
      assert.equal(payload.ok, false);
      assert.match(payload.error.message, /正在执行/);
    }

    const firstRes = await firstRun;
    assert.equal(firstRes.status, 200);
    const firstJson = (await firstRes.json()) as { ok: boolean; summary: { claimed: number } };
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.summary.claimed, 1);

    // 互斥门在请求结束后必须释放，后续操作恢复正常。
    const afterRes = await runtime.app.request('http://127.0.0.1:18787/api/local/pdd/wallet/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(afterRes.status, 200);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daily claim quota survives logout and process restart via claim-history backfill (P0-5)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.entryCoupons.coupon_center = [
    memoryCoupon('quota-1', 10, { status: 'pending_claim' }),
    memoryCoupon('quota-2', 15, { status: 'pending_claim' }),
  ];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-quota',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0, dailyLimit: 30 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-quota',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  type HistoryJson = { remainingQuota: number; dailyLimit: number; halted: boolean };
  try {
    const runRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as { summary: { claimed: number } };
    assert.equal(runJson.summary.claimed, 2);

    const beforeLogout = (await (
      await runtime.app.request(`${baseUrl}/api/local/pdd/claim/history`, { headers })
    ).json()) as HistoryJson;
    assert.equal(beforeLogout.remainingQuota, 28);

    const logoutRes = await runtime.app.request(`${baseUrl}/api/local/pdd/logout`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = (await (
      await runtime.app.request(`${baseUrl}/api/local/pdd/claim/history`, { headers })
    ).json()) as HistoryJson;
    assert.equal(afterLogout.remainingQuota, 28, 'logout 绝不清零当日已用配额');
    assert.equal(afterLogout.halted, false);

    await runtime.close();

    // 模拟进程重启：新 runtime 读同一份 claim-history.json 回填今日已用次数。
    const restarted = createDesktopRuntime({
      dataDir: dir,
      dbPath: path.join(dir, 'local.db'),
      authToken: 'tok-quota-2',
      pddAdapter: new MemoryPddAdapter(),
      claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0, dailyLimit: 30 },
    });
    try {
      const restartedHeaders = { host: '127.0.0.1:18787', authorization: 'Bearer tok-quota-2' };
      const restartedHistory = (await (
        await restarted.app.request(`${baseUrl}/api/local/pdd/claim/history`, { headers: restartedHeaders })
      ).json()) as HistoryJson;
      assert.equal(restartedHistory.remainingQuota, 28, '重启后必须按本地日期聚合回填配额');
    } finally {
      await restarted.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unified halted criteria and adapter-driven verify recovery do not abort the next run (P1)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.entryCoupons.coupon_center = [
    memoryCoupon('halt-1', 20, { status: 'pending_claim' }),
  ];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-halt-unified',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-halt-unified',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  type StatusJson = { halted: boolean; sessionState: string };
  type HistoryJson = { halted: boolean; remainingQuota: number };
  try {
    // 先完整走一遍扫码登录，让 sidecar 与适配器两个状态机都到 LOGGED_IN。
    const startRes = await runtime.app.request(`${baseUrl}/api/local/pdd/qr/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    await runtime.app.request(`${baseUrl}/api/local/pdd/qr/poll`, { headers });
    const loggedIn = await runtime.app.request(`${baseUrl}/api/local/pdd/qr/poll`, { headers });
    const loggedInJson = (await loggedIn.json()) as { ok: boolean; session: { state: string } };
    assert.equal(loggedInJson.session.state, 'LOGGED_IN');

    adapter.needVerifyNextClaim = true;
    const haltedRun = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    const haltedJson = (await haltedRun.json()) as { halted: boolean; summary: { stoppedBy: string } };
    assert.equal(haltedJson.halted, true);
    assert.equal(haltedJson.summary.stoppedBy, 'need_verify');

    // /status 与 /claim/history 的 halted 判据必须一致。
    const status = (await (
      await runtime.app.request(`${baseUrl}/api/local/status`, { headers })
    ).json()) as StatusJson;
    const history = (await (
      await runtime.app.request(`${baseUrl}/api/local/pdd/claim/history`, { headers })
    ).json()) as HistoryJson;
    assert.equal(status.sessionState, 'NEED_VERIFY');
    assert.equal(status.halted, true);
    assert.equal(history.halted, true);

    // P0-1：即使适配器自己回到 LOGGED_IN，claimHalted 也不能被轮询快照静默清零。
    adapter.recoverInAdapter();
    const polled = await runtime.app.request(`${baseUrl}/api/local/pdd/qr/poll`, { headers });
    assert.equal(polled.status, 200);
    const polledJson = (await polled.json()) as { ok: boolean; session: { state: string } };
    assert.equal(polledJson.ok, true);
    assert.equal(polledJson.session.state, 'NEED_VERIFY');

    const afterRecovery = (await (
      await runtime.app.request(`${baseUrl}/api/local/status`, { headers })
    ).json()) as StatusJson;
    assert.equal(afterRecovery.halted, true, '轮询快照绝不能自动解除安全验证熔断');
    assert.equal(afterRecovery.sessionState, 'NEED_VERIFY');

    // 必须由用户显式触发恢复验证。
    const explicitResume = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/resume`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(explicitResume.status, 200);
    const explicitlyResumed = (await (
      await runtime.app.request(`${baseUrl}/api/local/status`, { headers })
    ).json()) as StatusJson;
    assert.equal(explicitlyResumed.halted, false, '显式恢复后必须解除熔断');
    assert.notEqual(explicitlyResumed.sessionState, 'NEED_VERIFY');

    const resumedRun = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(resumedRun.status, 200);
    const resumedJson = (await resumedRun.json()) as {
      ok: boolean;
      halted: boolean;
      summary: { claimed: number; stoppedBy: string };
    };
    assert.equal(resumedJson.ok, true);
    assert.equal(resumedJson.halted, false);
    assert.equal(resumedJson.summary.stoppedBy, 'drained', '不允许因旧 stopped 标记立即中止');
    assert.equal(resumedJson.summary.claimed, 1, '被验证暂停的任务应恢复执行');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unverified claim results never leak into wallet.json (P0-6)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.entryCoupons.coupon_center = [
    memoryCoupon('fake-success', 25, { status: 'pending_claim' }),
  ];
  adapter.failNextClaimWithCoupon = true;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-fake',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-fake',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    const runRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as {
      ok: boolean;
      summary: { claimed: number; failed: number; results: Array<{ status: string; coupon: unknown }> };
      wallet: UserCouponWallet | null;
    };
    assert.equal(runJson.summary.claimed, 0);
    assert.equal(runJson.summary.failed, 1);
    assert.equal(runJson.summary.results[0]?.status, 'failed');
    assert.equal((runJson.wallet?.items ?? []).some((item) => item.id === 'fake-success'), false);

    const walletRes = await runtime.app.request(`${baseUrl}/api/local/wallet`, { headers });
    const wallet = (await walletRes.json()) as UserCouponWallet;
    assert.equal(wallet.items.some((item) => item.id === 'fake-success'), false);
    assert.equal(fs.existsSync(path.join(dir, 'wallet.json')), false, '未确认成功时绝不写 wallet.json');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop claim/run accepts the four free entries and rejects the paid monthly_card entry (P1)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-entries',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-entries',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    const allFree = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        entries: ['brand_subsidy_activity', 'coupon_center', 'checkin_page', 'egg_smash_page'],
      }),
    });
    assert.equal(allFree.status, 200);
    const allFreeJson = (await allFree.json()) as { ok: boolean; summary: { stoppedBy: string } };
    assert.equal(allFreeJson.ok, true);
    assert.deepEqual(adapter.entryReads, [
      'brand_subsidy_activity',
      'coupon_center',
      'checkin_page',
      'egg_smash_page',
    ]);

    // 不传 entries 时默认就是这 4 个免费入口。
    adapter.entryReads.length = 0;
    const defaulted = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(defaulted.status, 200);
    assert.deepEqual(adapter.entryReads, [
      'brand_subsidy_activity',
      'coupon_center',
      'checkin_page',
      'egg_smash_page',
    ]);

    // 付费月卡入口绝不在白名单里：直接 400，且不会去读任何页面。
    adapter.entryReads.length = 0;
    const paid = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['monthly_card'] }),
    });
    assert.equal(paid.status, 400);
    const paidJson = (await paid.json()) as { error: string };
    assert.equal(paidJson.error, 'INVALID_CLAIM_ENTRIES');
    assert.deepEqual(adapter.entryReads, [], '付费入口绝不能触达适配器');

    // 超过 4 个入口同样拒绝。
    const tooMany = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        entries: ['coupon_center', 'coupon_center', 'coupon_center', 'coupon_center', 'coupon_center'],
      }),
    });
    assert.equal(tooMany.status, 400);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop claim/run 单入口 PAGE_SHAPE_CHANGED 不阻断后续入口并透传 warnings', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  // 百亿补贴入口临时改版：绝不能因此放弃后面还能领的领券中心。
  adapter.pageShapeChangedEntries.add('brand_subsidy_activity');
  adapter.entryCoupons.coupon_center = [
    memoryCoupon('warn-claim-1', 10, { status: 'pending_claim' }),
  ];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-entry-warning',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
    fetchImpl: (async () => jsonResponse({ activities: [] })) as typeof fetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-entry-warning',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    const res = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['brand_subsidy_activity', 'coupon_center'] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      warnings?: string[];
      summary: { claimed: number; executed: number };
    };
    assert.equal(json.ok, true);
    assert.deepEqual(adapter.entryReads, ['brand_subsidy_activity', 'coupon_center']);
    assert.equal(json.warnings?.length, 1);
    assert.match(json.warnings?.[0] ?? '', /百亿补贴活动页/);
    assert.match(json.warnings?.[0] ?? '', /改版/);
    assert.equal(json.summary.claimed, 1, '后续入口仍要正常领取');
    assert.deepEqual(adapter.claimCalls, [{ entry: 'coupon_center', couponId: 'warn-claim-1' }]);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop claim/run 运行前拉取云端免费活动清单并注入入口覆盖（失败静默跳过）', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return jsonResponse({
      activities: [
        {
          entry: 'brand_subsidy_activity',
          url: 'https://mobile.yangkeduo.com/brand_activity_subsidy.html?from=cloud',
        },
        // 付费月卡绝不允许进入自动领券入口。
        { entry: 'monthly_card', url: 'https://mobile.yangkeduo.com/hub_monthly_card.html' },
      ],
    });
  }) as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-cloud-activities',
    pddAdapter: adapter,
    cloudApiBase: 'https://cloud.example.com',
    fetchImpl,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-cloud-activities',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    const res = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['brand_subsidy_activity'] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; warnings?: string[] };
    assert.equal(json.ok, true);
    assert.deepEqual(json.warnings, []);
    assert.deepEqual(calls, ['https://cloud.example.com/api/coupon-activities']);
    assert.equal(adapter.overrideCalls.length, 1);
    assert.equal(
      adapter.overrideCalls[0]?.brand_subsidy_activity,
      'https://mobile.yangkeduo.com/brand_activity_subsidy.html?from=cloud',
    );
    assert.equal(adapter.overrideCalls[0]?.monthly_card, undefined, '付费月卡入口绝不注入');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 云端不可达 / 超时：领券必须照常进行，且不产生任何入口覆盖。
  const offlineDir = tmpDir();
  const offlineAdapter = new MemoryPddAdapter();
  const offlineRuntime = createDesktopRuntime({
    dataDir: offlineDir,
    dbPath: path.join(offlineDir, 'local.db'),
    authToken: 'tok-cloud-offline',
    pddAdapter: offlineAdapter,
    cloudApiBase: 'https://cloud.example.com',
    fetchImpl: (async () => {
      throw new Error('network down');
    }) as typeof fetch,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  try {
    const res = await offlineRuntime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer tok-cloud-offline' },
      body: JSON.stringify({ entries: ['brand_subsidy_activity'] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean };
    assert.equal(json.ok, true, '云端活动清单拉取失败绝不能阻断领券');
    assert.equal(offlineAdapter.overrideCalls.length, 0);
  } finally {
    await offlineRuntime.close();
    fs.rmSync(offlineDir, { recursive: true, force: true });
  }
});

test('desktop claim/run 领后自动回读券包，把签到 / 砸金蛋红包合并进 wallet.json (P1)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.entryCoupons.coupon_center = [memoryCoupon('claim-sync-1', 10, { status: 'pending_claim' })];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-wallet-merge',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-wallet-merge',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    // 领券前券包是空的；点击后才出现真实面额（签到 / 砸金蛋红包）。
    adapter.wallet = memoryWallet('pdd***88', []);
    adapter.walletAfterClaim = memoryWallet('pdd***88', [
      memoryCoupon('claim-sync-1', 10, { status: 'available', claimedAt: new Date().toISOString() }),
      memoryCoupon('egg-red-packet', 3, {
        type: 'egg_smash',
        sourceEntry: 'egg_smash_page',
        title: '砸金蛋红包 3 元',
        status: 'available',
        claimedAt: new Date().toISOString(),
      }),
    ]);

    const runRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as {
      ok: boolean;
      halted: boolean;
      summary: { claimed: number };
      wallet: UserCouponWallet | null;
    };
    assert.equal(runJson.ok, true);
    assert.equal(runJson.halted, false);
    assert.equal(runJson.summary.claimed, 1);

    const ids = runJson.wallet?.items.map((item) => item.id) ?? [];
    assert.ok(ids.includes('claim-sync-1'), '已领券必须留在券包里');
    assert.ok(ids.includes('egg-red-packet'), '领后同步出的红包必须合并进券包');
    assert.equal(
      runJson.wallet?.items.find((item) => item.id === 'egg-red-packet')?.type,
      'egg_smash',
    );

    // wallet.json 也必须落盘最新的红包，而不是只留在响应里。
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'wallet.json'), 'utf8')) as UserCouponWallet;
    assert.ok(onDisk.items.some((item) => item.id === 'claim-sync-1'));
    assert.ok(onDisk.items.some((item) => item.id === 'egg-red-packet'));
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop claim/run 领后回读券包命中 NEED_VERIFY 时熔断，且不丢已领结果 (P1)', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.entryCoupons.coupon_center = [memoryCoupon('claim-sync-2', 20, { status: 'pending_claim' })];
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-wallet-verify',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-wallet-verify',
    'content-type': 'application/json',
  };
  const baseUrl = 'http://127.0.0.1:18787';
  try {
    adapter.walletNeedVerifyAfterClaim = true;
    const runRes = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as {
      ok: boolean;
      halted: boolean;
      summary: { claimed: number };
      error?: { code: string };
    };
    assert.equal(runJson.ok, true);
    assert.equal(runJson.halted, true, '回读命中验证必须立刻熔断');
    assert.equal(runJson.summary.claimed, 1);
    assert.equal(runJson.error?.code, 'NEED_VERIFY');

    // 已确认领取的结果必须先落盘：回读失败不覆盖已领结果。
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'wallet.json'), 'utf8')) as UserCouponWallet;
    assert.ok(onDisk.items.some((item) => item.id === 'claim-sync-2'));

    // 熔断后再次领券直接拒绝，不再驱动任何页面。
    const blocked = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(blocked.status, 200);
    const blockedJson = (await blocked.json()) as { ok: boolean; halted: boolean };
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.halted, true);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 客户端更新（Wave 10）路由测试用的内存更新引擎替身：
 * 只验证 sidecar 的路由 / ADR-1 / 409 互斥语义，不下载任何文件、不触网。
 */
function makeStubUpdater(version = '0.2.0') {
  const latest = {
    version,
    tag: `v${version}`,
    channel: 'stable' as const,
    publishedAt: '2026-01-01T00:00:00.000Z',
    notes: [],
    releaseUrl: `https://github.com/alei37/cardradar-client/releases/tag/v${version}`,
    assets: [],
  };
  let dismissed: string | null = null;
  const calls = { check: 0, apply: 0, rollback: 0, dismiss: 0, stop: 0 };
  const state = (): ClientUpdateState => ({
    currentVersion: '0.1.0',
    channel: 'stable',
    mode: 'portable',
    autoCheckEnabled: false,
    updateAvailable: dismissed !== latest.version,
    dismissedVersion: dismissed,
    checkedAt: '2026-01-01T00:00:00.000Z',
    phase: 'idle',
    progressPercent: null,
    message: null,
    lastError: null,
    latest,
    rollbackAvailable: true,
    previousVersion: '0.0.9',
  });
  const stub = {
    autoCheckEnabled: false,
    getState: () => state(),
    checkForUpdate: async () => {
      calls.check += 1;
      return { ok: true, state: state() };
    },
    dismissVersion: (next: string | null) => {
      calls.dismiss += 1;
      dismissed = next;
      return state();
    },
    applyUpdate: async () => {
      calls.apply += 1;
      return { ok: true, mode: 'portable' as const, version: latest.version, message: '更新已就绪', requiresRestart: true };
    },
    rollback: async () => {
      calls.rollback += 1;
      return {
        ok: true,
        mode: 'portable' as const,
        version: '0.0.9',
        message: '已回滚',
        requiresRestart: true,
        rolledBack: true,
      };
    },
    stopBackgroundChecks: () => {
      calls.stop += 1;
    },
  };
  return { updater: stub as unknown as ClientUpdater, calls };
}

test('desktop update routes enforce ADR-1 and expose status / check / dismiss / manual apply', async () => {
  const dir = tmpDir();
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const manifest: ClientReleaseManifest = {
    version: '0.2.0',
    tag: 'v0.2.0',
    channel: 'stable',
    publishedAt: '2026-01-01T00:00:00.000Z',
    notes: ['更新面板'],
    releaseUrl: 'https://github.com/alei37/cardradar-client/releases/tag/v0.2.0',
    assets: [],
  };
  const manifestRequests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    manifestRequests.push(String(input));
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: '"u1"' },
    });
  }) as typeof fetch;
  const updater = new ClientUpdater({
    appRoot: path.join(dir, 'plain-app'),
    dataDir,
    cloudApiBase: 'https://cardradar.cc',
    currentVersion: '0.1.0',
    fetchImpl,
    autoCheckEnabled: false,
  });
  const runtime = createDesktopRuntime({
    dataDir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-update-adr',
    updater,
  });
  const baseUrl = 'http://127.0.0.1:18787';
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-update-adr',
    'content-type': 'application/json',
  };
  try {
    assert.equal(runtime.updater, updater, '注入的更新引擎必须被 runtime 复用');

    // ADR-1：缺 Token → 401；非法 Host / 跨站 Origin → 403。
    const noAuth = await runtime.app.request(`${baseUrl}/api/local/update/status`, {
      headers: { host: '127.0.0.1:18787' },
    });
    assert.equal(noAuth.status, 401);
    const badHost = await runtime.app.request(`${baseUrl}/api/local/update/status`, {
      headers: { host: 'evil.example.com', authorization: 'Bearer tok-update-adr' },
    });
    assert.equal(badHost.status, 403);
    const badOrigin = await runtime.app.request(`${baseUrl}/api/local/update/status`, {
      headers: { ...headers, origin: 'https://evil.example.com' },
    });
    assert.equal(badOrigin.status, 403);
    const noAuthCheck = await runtime.app.request(`${baseUrl}/api/local/update/check`, {
      method: 'POST',
      headers: { host: '127.0.0.1:18787', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(noAuthCheck.status, 401);

    const statusRes = await runtime.app.request(`${baseUrl}/api/local/update/status`, { headers });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean; state: ClientUpdateState };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.state.currentVersion, '0.1.0');
    assert.equal(statusJson.state.mode, 'manual');

    const checkRes = await runtime.app.request(`${baseUrl}/api/local/update/check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(checkRes.status, 200);
    const checkJson = (await checkRes.json()) as { ok: boolean; state: ClientUpdateState };
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.state.updateAvailable, true);
    assert.equal(checkJson.state.latest?.version, '0.2.0');
    assert.equal(manifestRequests.length, 1);

    const dismissRes = await runtime.app.request(`${baseUrl}/api/local/update/dismiss`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ version: '0.2.0' }),
    });
    assert.equal(dismissRes.status, 200);
    const dismissed = (await dismissRes.json()) as { state: ClientUpdateState };
    assert.equal(dismissed.state.updateAvailable, false);
    assert.equal(dismissed.state.dismissedVersion, '0.2.0');

    const invalidDismiss = await runtime.app.request(`${baseUrl}/api/local/update/dismiss`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(invalidDismiss.status, 400);

    const clearRes = await runtime.app.request(`${baseUrl}/api/local/update/dismiss`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ version: null }),
    });
    assert.equal(clearRes.status, 200);
    assert.equal(((await clearRes.json()) as { state: ClientUpdateState }).state.updateAvailable, true);

    // 非便携 / 非 Git 安装：apply 必须回退手动下载，且绝不发起下载请求。
    const applyRes = await runtime.app.request(`${baseUrl}/api/local/update/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ restart: true }),
    });
    assert.equal(applyRes.status, 502);
    const applyJson = (await applyRes.json()) as {
      ok: boolean;
      message?: string;
      error: { code: string; message: string };
    };
    assert.equal(applyJson.ok, false);
    assert.equal(applyJson.error.code, 'MANUAL_UPDATE_REQUIRED');
    assert.match(applyJson.error.message, /不支持一键更新/);
    // 工作台直接展示顶层 message，错误响应必须同时带出来。
    assert.match(applyJson.message ?? '', /不支持一键更新/);
    assert.equal(manifestRequests.length, 1, 'apply 失败时不得偷偷下载');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop update apply/rollback return 409 while pdd operation is busy and restart fires after the response', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  adapter.claimDelayMs = 80;
  adapter.entryCoupons.coupon_center = [memoryCoupon('update-busy-1', 10, { status: 'pending_claim' })];
  const { updater, calls } = makeStubUpdater();
  let restartCalls = 0;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-update-busy',
    pddAdapter: adapter,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
    updater,
    onRequestRestart: () => {
      restartCalls += 1;
    },
  });
  const baseUrl = 'http://127.0.0.1:18787';
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-update-busy',
    'content-type': 'application/json',
  };
  try {
    const runPromise = runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    // 等领券任务真正拿到浏览器互斥门。
    await new Promise((resolve) => setTimeout(resolve, 15));

    for (const pathname of ['/api/local/update/apply', '/api/local/update/rollback']) {
      const res = await runtime.app.request(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ restart: true }),
      });
      assert.equal(res.status, 409, `${pathname} 在领券进行中必须返回 409`);
      const payload = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
      assert.equal(payload.ok, false);
      assert.equal(payload.error.code, 'PDD_OPERATION_BUSY');
      assert.match(payload.error.message, /扫码|领券/);
      const topMessage = (payload as { message?: string }).message ?? '';
      assert.match(topMessage, /扫码|领券/, '409 必须给工作台可直接展示的中文提示');
    }
    assert.equal(calls.apply, 0, '拼多多操作进行中绝不执行更新');
    assert.equal(calls.rollback, 0, '拼多多操作进行中绝不执行回滚');

    const runRes = await runPromise;
    assert.equal(runRes.status, 200);

    const applyRes = await runtime.app.request(`${baseUrl}/api/local/update/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ restart: true }),
    });
    assert.equal(applyRes.status, 200);
    // 响应发出之后才允许触发重启（工作台先收到「更新已就绪」）。
    assert.equal(restartCalls, 0, '重启必须在响应发出后异步触发');
    const applyJson = (await applyRes.json()) as {
      ok: boolean;
      restartRequested: boolean;
      result: { version: string };
    };
    assert.equal(applyJson.ok, true);
    assert.equal(applyJson.restartRequested, true);
    assert.equal(applyJson.result.version, '0.2.0');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(restartCalls, 1, 'restart: true 时必须在响应后触发一次重启');

    const rollbackRes = await runtime.app.request(`${baseUrl}/api/local/update/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ restart: true }),
    });
    assert.equal(rollbackRes.status, 200);
    const rollbackJson = (await rollbackRes.json()) as {
      ok: boolean;
      restartRequested: boolean;
      result: { version: string };
    };
    assert.equal(rollbackJson.ok, true);
    assert.equal(rollbackJson.result.version, '0.0.9');
    assert.equal(rollbackJson.restartRequested, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(restartCalls, 2, 'rollback restart:true 同样必须在响应后触发重启');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop runtime starts and stops the background update timer when autoCheckUpdates is on', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: path.join(dir, 'data'),
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-update-timer',
    currentVersion: '0.1.0',
    autoCheckUpdates: true,
    updateManifestUrl: 'https://cardradar.cc/api/client/latest',
  });
  try {
    // 首检延迟 5s（unref 定时器），构造后立即处于运行状态但不会拖慢启动。
    assert.equal(runtime.updater.backgroundChecksRunning, true);
  } finally {
    await runtime.close();
  }
  assert.equal(runtime.updater.backgroundChecksRunning, false, 'runtime.close() 必须停掉后台更新定时器');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/api/local/sync 首次 fetch failed（瞬时网络异常）后自动重试成功', async () => {
  const dir = tmpDir();
  const snapshot = { version: 1, exportedAt: new Date().toISOString(), games: [] };
  let calls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    if (calls === 1) {
      // Node 的 fetch 在网络不可达时抛 TypeError('fetch failed')，底层原因挂在 cause 上。
      const failure = new TypeError('fetch failed');
      (failure as { cause?: unknown }).cause = new Error('getaddrinfo EAI_AGAIN cardradar.cc');
      throw failure;
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    // 第二次尝试命中旧服务端的 404 → 回退 /api/snapshot 完成全量导入。
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-retry',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-retry',
    'content-type': 'application/json',
  };
  try {
    const res = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200, '瞬时网络异常必须自动重试而不是直接失败');
    const json = (await res.json()) as {
      ok: boolean;
      notModified: boolean;
      imported: { games: number } | null;
    };
    assert.equal(json.ok, true);
    assert.equal(json.notModified, false);
    assert.equal(json.imported?.games, 0);
    assert.equal(calls, 3, '首次 fetch failed 后重试，404 回退旧快照共 3 次请求');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/local/sync 重复同步返回 304 notModified: true 且 imported 为 null（不报错）', async () => {
  const dir = tmpDir();
  const snapshot = { version: 1, exportedAt: new Date().toISOString(), games: [] };
  const seenIfNoneMatch: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    const header = new Headers(init?.headers).get('if-none-match');
    seenIfNoneMatch.push(header ?? '');
    if (header === '"snap-304"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: '"snap-304"' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-304',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-304',
    'content-type': 'application/json',
  };
  try {
    const first = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(first.status, 200);
    assert.equal(seenIfNoneMatch[0], '', '首次同步不带 If-None-Match');

    const second = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(second.status, 200, '304 未变化不是错误');
    const json = (await second.json()) as {
      ok: boolean;
      notModified: boolean;
      imported: unknown;
      stats: { games: number };
      error?: string;
    };
    assert.equal(seenIfNoneMatch[1], '"snap-304"');
    assert.equal(json.ok, true);
    assert.equal(json.notModified, true);
    assert.equal(json.imported, null);
    assert.equal(json.error, undefined);
    assert.equal(typeof json.stats.games, 'number');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop wallet.json structural corruption is backed up and never 500s (P1-5)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-wallet-corrupt',
  });
  const headers = { host: '127.0.0.1:18787', authorization: 'Bearer tok-wallet-corrupt' };
  try {
    fs.writeFileSync(
      path.join(dir, 'wallet.json'),
      JSON.stringify({ accountLabel: '本机券包', items: { broken: true } }),
      'utf8',
    );
    const statusRes = await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { walletCount: number };
    assert.equal(status.walletCount, 0);
    assert.equal(
      fs.readdirSync(dir).filter((name) => name.startsWith('wallet.json.corrupt-')).length,
      1,
    );
    assert.equal(fs.existsSync(path.join(dir, 'wallet.json')), false);

    const walletRes = await runtime.app.request('http://127.0.0.1:18787/api/local/wallet', { headers });
    assert.equal(walletRes.status, 200);
    const wallet = (await walletRes.json()) as { accountLabel: string; items: unknown[] };
    assert.equal(wallet.accountLabel, '本机券包');
    assert.deepEqual(wallet.items, []);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop webhook config/test reject private, loopback and metadata targets unless allowUnsafeWebhook (P1-2)', async () => {
  const dir = tmpDir();
  const calls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-webhook-ssrf',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-webhook-ssrf',
    'content-type': 'application/json',
  };
  try {
    for (const badUrl of [
      'http://127.0.0.1:18999/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/hook',
      'https://localhost./hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[::ffff:a9fe:a9fe]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[ff02::1]/hook',
      'https://224.0.0.1/hook',
      'https://240.0.0.1/hook',
      'http://hooks.example.test/hook',
    ]) {
      const res = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ webhookUrl: badUrl }),
      });
      assert.equal(res.status, 400, `${badUrl} 必须被拒绝`);
    }
    for (const badUrl of ['http://127.0.0.1:18999/hook', 'https://169.254.169.254/latest']) {
      const res = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
        method: 'POST',
        headers,
        body: JSON.stringify({ webhookUrl: badUrl }),
      });
      assert.equal(res.status, 400, `${badUrl} 测试发送必须被拒绝`);
    }
    assert.equal(calls.length, 0, '被拒绝的 Webhook 绝不发起请求');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const allowDir = tmpDir();
  const allowCalls: string[] = [];
  const allowFetch = (async (input: RequestInfo | URL) => {
    allowCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const allowRuntime = createDesktopRuntime({
    dataDir: allowDir,
    dbPath: path.join(allowDir, 'local.db'),
    authToken: 'tok-webhook-allow',
    fetchImpl: allowFetch,
    allowUnsafeWebhook: true,
  });
  const allowHeaders = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-webhook-allow',
    'content-type': 'application/json',
  };
  try {
    const putRes = await allowRuntime.app.request(
      'http://127.0.0.1:18787/api/local/alerts/config',
      {
        method: 'PUT',
        headers: allowHeaders,
        body: JSON.stringify({ webhookUrl: 'http://127.0.0.1:18999/hook' }),
      },
    );
    assert.equal(putRes.status, 200);
    const testRes = await allowRuntime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers: allowHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    assert.equal(allowCalls.length, 1);
  } finally {
    await allowRuntime.close();
    fs.rmSync(allowDir, { recursive: true, force: true });
  }
});

test('desktop sync disables automatic redirects and validates every hop against SSRF (P1-1)', async () => {
  const dir = tmpDir();
  const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, redirect: init?.redirect });
    // 增量 prices 与旧 snapshot 都返回跳到云元数据的 302：第一次跳转就必须被拦截。
    if (url.startsWith('http://127.0.0.1:18999/api/snapshot')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      });
    }
    return new Response(JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), games: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-sync-redirect',
    cloudApiBase: 'http://127.0.0.1:18999',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-sync-redirect',
    'content-type': 'application/json',
  };
  try {
    const res = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'UNSAFE_SYNC_TARGET');
    assert.equal(calls.length, 1, '跳向元数据地址的请求必须立即中断');
    assert.equal(calls[0]?.redirect, 'manual', '同步请求必须禁用自动重定向');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop scheduler rebuilds its timer when checkIntervalMinutes changes (P1-6)', async () => {
  const dir = tmpDir();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-sched-hot',
    alertIntervalMs: 60_000,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-sched-hot',
    'content-type': 'application/json',
  };
  try {
    const before = (await (
      await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers })
    ).json()) as { scheduler: { enabled: boolean; intervalMs: number } };
    assert.equal(before.scheduler.enabled, true);
    assert.equal(before.scheduler.intervalMs, 60_000);

    const putRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ checkIntervalMinutes: 5 }),
    });
    assert.equal(putRes.status, 200);
    const after = (await (
      await runtime.app.request('http://127.0.0.1:18787/api/local/status', { headers })
    ).json()) as { scheduler: { enabled: boolean; intervalMs: number } };
    assert.equal(after.scheduler.enabled, true);
    assert.equal(after.scheduler.intervalMs, 5 * 60_000, '修改间隔后定时器必须立刻重建生效');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop scheduler does not overlap reentrant alert checks', async () => {
  const dir = tmpDir();
  let activeFetch = 0;
  let maxActiveFetch = 0;
  let webhookCalls = 0;
  const mockFetch = (async () => {
    webhookCalls += 1;
    activeFetch += 1;
    maxActiveFetch = Math.max(maxActiveFetch, activeFetch);
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    } finally {
      activeFetch -= 1;
    }
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-sched-reentry',
    alertIntervalMs: 10,
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-sched-reentry',
    'content-type': 'application/json',
  };
  try {
    insertTestGame(runtime.db, {
      id: 'g-reentry',
      slug: 'reentry-game',
      titleZh: '调度重入测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'reentry-goods',
        gameId: 'g-reentry',
        title: '调度重入测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);
    await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://slow.example.test/hook' }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'reentry-game', targetPrice: 150 }] }),
    });
    for (let attempt = 0; attempt < 100 && webhookCalls === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(webhookCalls, 1, '重入互斥保证通知只发送一次');
    assert.equal(maxActiveFetch, 1, '同一时刻只允许一轮调度检查');
  } finally {
    runtime.stopScheduler();
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop update locks claim/run with 409 UPDATE_IN_PROGRESS and unlocks in finally (P0-3)', async () => {
  const dir = tmpDir();
  const { updater } = makeStubUpdater();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  (updater as unknown as { applyUpdate: () => Promise<unknown> }).applyUpdate = async () => {
    markStarted();
    await gate;
    return {
      ok: true,
      mode: 'portable' as const,
      version: '0.2.0',
      message: '更新已就绪',
      requiresRestart: true,
    };
  };
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-update-claim-lock',
    pddAdapter: new MemoryPddAdapter(),
    updater,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const baseUrl = 'http://127.0.0.1:18787';
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-update-claim-lock',
    'content-type': 'application/json',
  };
  try {
    const applyPromise = runtime.app.request(`${baseUrl}/api/local/update/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    await started;
    const blockedClaim = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(blockedClaim.status, 409);
    const blockedBody = (await blockedClaim.json()) as { error: string; message: string };
    assert.equal(blockedBody.error, 'UPDATE_IN_PROGRESS');
    assert.equal(blockedBody.message, '正在执行客户端更新，请待更新完成后再领券');
    for (const [pathname, method] of [
      ['/api/local/pdd/qr/start', 'POST'],
      ['/api/local/pdd/qr/poll', 'GET'],
      ['/api/local/pdd/logout', 'POST'],
      ['/api/local/pdd/wallet/sync', 'POST'],
    ] as const) {
      const res = await runtime.app.request(`${baseUrl}${pathname}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
      });
      assert.equal(res.status, 409, `${pathname} 在更新进行中必须 409`);
      const payload = (await res.json()) as { error: { code: string } };
      assert.equal(payload.error.code, 'UPDATE_IN_PROGRESS');
    }

    release();
    const applyRes = await applyPromise;
    assert.equal(applyRes.status, 200);
    const afterUnlock = await runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: ['coupon_center'] }),
    });
    assert.equal(afterUnlock.status, 200, '更新结束后 finally 必须释放互斥锁');
  } finally {
    release();
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop CLI resolveAppRoot only accepts cardradar / cardradar-client package roots', () => {
  const dir = tmpDir();
  try {
    const unrelated = path.join(dir, 'unrelated-repo');
    fs.mkdirSync(path.join(unrelated, '.git'), { recursive: true });
    fs.mkdirSync(path.join(unrelated, 'apps', 'desktop', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(unrelated, 'package.json'), JSON.stringify({ name: 'some-other-project' }));
    const unrelatedEntry = path.join(unrelated, 'apps', 'desktop', 'dist', 'cli.js');
    assert.notEqual(resolveAppRoot(unrelatedEntry), unrelated, '无关 .git 仓库绝不能当成更新目标');

    const valid = path.join(dir, 'cardradar-client');
    fs.mkdirSync(path.join(valid, '.git'), { recursive: true });
    fs.mkdirSync(path.join(valid, 'apps', 'desktop', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(valid, 'package.json'), JSON.stringify({ name: 'cardradar-client' }));
    const validEntry = path.join(valid, 'apps', 'desktop', 'dist', 'cli.js');
    assert.equal(resolveAppRoot(validEntry), valid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop CLI resolveAppRoot recognizes packaged install layout without a root package.json', () => {
  const dir = tmpDir();
  try {
    const installRoot = path.join(dir, 'opt', 'cardradar-client');
    const entry = path.join(installRoot, 'app', 'apps', 'desktop', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.mkdirSync(path.join(installRoot, 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(installRoot, 'cardradar-portable.json'),
      JSON.stringify({ product: 'CardRadar', packageName: 'cardradar-client', version: '0.1.0' }),
    );
    fs.writeFileSync(entry, '// packaged cli\n');
    assert.equal(fs.existsSync(path.join(installRoot, 'package.json')), false, '发行包根目录没有 package.json');
    assert.equal(resolveAppRoot(entry), installRoot, '发行安装包必须识别为安装根而不是 cwd');

    const manifest: ClientReleaseManifest = {
      version: '0.2.0',
      tag: 'v0.2.0',
      channel: 'stable',
      publishedAt: '2026-01-01T00:00:00.000Z',
      notes: [],
      releaseUrl: 'https://github.com/alei37/cardradar-client/releases/tag/v0.2.0',
      assets: [
        {
          platform: 'linux-x64',
          filename: 'cardradar-0.2.0.tar.gz',
          url: 'https://github.com/alei37/cardradar-client/releases/download/v0.2.0/cardradar-0.2.0.tar.gz',
          sha256: 'a'.repeat(64),
          size: 1024,
        },
      ],
    };
    const updater = new ClientUpdater({
      appRoot: resolveAppRoot(entry),
      dataDir: path.join(dir, 'data'),
      currentVersion: '0.1.0',
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(updater.isPortableInstall(), true);
    assert.equal(updater.detectMode(manifest), 'portable', '/opt 安装布局必须支持一键热更');

    // tar.gz 解压后的便携发行目录：packageName 为 cardradar 的 portable.json 同样必须识别。
    const variantRoot = path.join(dir, 'Downloads', 'CardRadar');
    const variantEntry = path.join(variantRoot, 'app', 'apps', 'desktop', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(variantEntry), { recursive: true });
    fs.writeFileSync(
      path.join(variantRoot, 'portable.json'),
      JSON.stringify({ product: 'CardRadar', packageName: 'cardradar' }),
    );
    fs.writeFileSync(variantEntry, '// portable tar.gz cli\n');
    assert.equal(resolveAppRoot(variantEntry), variantRoot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop CLI resolveStagedBootstrapTarget: newer staged release takes over, no downgrade, no recursion, no traversal', () => {
  const dir = tmpDir();
  try {
    const dataDir = path.join(dir, 'data');
    const releaseRoot = path.join(dataDir, 'updates', 'releases', '0.2.0');
    const stagedEntry = path.join(releaseRoot, 'app', 'apps', 'desktop', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(stagedEntry), { recursive: true });
    fs.writeFileSync(stagedEntry, '// staged 0.2.0\n');
    const pointerPath = path.join(dataDir, 'updates', 'current.json');
    const writePointer = (value: unknown): void => {
      fs.writeFileSync(pointerPath, JSON.stringify(value));
    };
    const baseEntry = path.join(dir, 'opt', 'cardradar-client', 'app', 'apps', 'desktop', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(baseEntry), { recursive: true });
    fs.writeFileSync(baseEntry, '// base 0.1.0\n');

    // 1) 新版本接管：0.2.0 > 0.1.0，拉起暂存目录里的入口。
    writePointer({ mode: 'portable', version: '0.2.0', entry: 'app/apps/desktop/dist/cli.js' });
    assert.deepEqual(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: baseEntry, env: {} }),
      { entry: stagedEntry, version: '0.2.0' },
    );

    // 2) 用户手工安装了更高版本的系统包：绝不倒退到旧的热更版本。
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.3.0', currentEntry: baseEntry, env: {} }),
      null,
    );

    // 3) 已由启动引导拉起的子进程 / 显式关闭：防死循环。
    assert.equal(
      resolveStagedBootstrapTarget({
        dataDir,
        currentVersion: '0.1.0',
        currentEntry: baseEntry,
        env: { CARDRADAR_BOOTSTRAPPED: '1' },
      }),
      null,
    );
    assert.equal(
      resolveStagedBootstrapTarget({
        dataDir,
        currentVersion: '0.1.0',
        currentEntry: baseEntry,
        env: {},
        disableStaged: true,
      }),
      null,
    );
    // 当前进程已经在同一份热更产物里：不再拉起。
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: stagedEntry, env: {} }),
      null,
    );

    // 4) 路径穿越：相对 ../ 与绝对路径都必须拒绝。
    writePointer({ mode: 'portable', version: '0.2.0', entry: '../../../../etc/passwd' });
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: baseEntry, env: {} }),
      null,
    );
    writePointer({ mode: 'portable', version: '0.2.0', entry: '/etc/passwd' });
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: baseEntry, env: {} }),
      null,
    );
    // 非法版本 / 非 portable 指针也不接管。
    writePointer({ mode: 'portable', version: 'not-a-version', entry: 'app/apps/desktop/dist/cli.js' });
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: baseEntry, env: {} }),
      null,
    );
    writePointer({ mode: 'git', version: '0.2.0', entry: 'app/apps/desktop/dist/cli.js' });
    assert.equal(
      resolveStagedBootstrapTarget({ dataDir, currentVersion: '0.1.0', currentEntry: baseEntry, env: {} }),
      null,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop claim/run reserves the PDD gate synchronously before reading a slow request body (P0-3)', async () => {
  const dir = tmpDir();
  const { updater, calls } = makeStubUpdater();
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-slow-claim-body',
    pddAdapter: new MemoryPddAdapter(),
    updater,
    claimPolicy: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const baseUrl = 'http://127.0.0.1:18787';
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-slow-claim-body',
    'content-type': 'application/json',
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const slowBody = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  try {
    const claimPromise = runtime.app.request(`${baseUrl}/api/local/pdd/claim/run`, {
      method: 'POST',
      headers,
      body: slowBody,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    // 请求体尚未到达：领券入口必须已经同步占住 pddOperationBusy + claimRunning。
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const pathname of ['/api/local/update/apply', '/api/local/update/rollback']) {
      const res = await runtime.app.request(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 409, `${pathname} 在领券慢请求体期间必须 409`);
      const payload = (await res.json()) as { error: { code: string } };
      assert.equal(payload.error.code, 'PDD_OPERATION_BUSY');
    }
    assert.equal(calls.apply, 0);
    assert.equal(calls.rollback, 0);

    controller.enqueue(new TextEncoder().encode(JSON.stringify({ entries: ['coupon_center'] })));
    controller.close();
    const claimRes = await claimPromise;
    assert.equal(claimRes.status, 200);
    assert.equal(calls.apply, 0, '被 409 拦截的更新请求不得偷偷执行');

    const afterClaim = await runtime.app.request(`${baseUrl}/api/local/update/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(afterClaim.status, 200, '领券完成后更新必须恢复正常');
  } finally {
    try {
      controller?.close();
    } catch {
      // 已关闭时忽略。
    }
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop webhook delivery rejects 3xx redirects without following them (P1)', async () => {
  const dir = tmpDir();
  const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, redirect: init?.redirect });
    return new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example.test/redirected' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-webhook-redirect',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-webhook-redirect',
    'content-type': 'application/json',
  };
  try {
    insertTestGame(runtime.db, {
      id: 'g-webhook-redirect',
      slug: 'webhook-redirect-game',
      titleZh: 'Webhook 重定向测试游戏',
      cardTypes: ['ns1'],
    });
    ingestObservations(runtime.db, [
      {
        goodsId: 'webhook-redirect-goods',
        gameId: 'g-webhook-redirect',
        title: 'Webhook 重定向测试游戏 港版',
        listPrice: 199,
        finalPrice: 100,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt: new Date().toISOString(),
      },
    ]);
    await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://hooks.example.test/redirect' }),
    });
    await runtime.app.request('http://127.0.0.1:18787/api/local/wishlist', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ slug: 'webhook-redirect-game', targetPrice: 150 }] }),
    });

    const checkRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/check', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(checkRes.status, 200);
    const check = (await checkRes.json()) as { webhookSent: boolean; webhookError: string | null };
    assert.equal(check.webhookSent, false);
    assert.match(check.webhookError ?? '', /重定向/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.redirect, 'manual', '实际发送 Webhook 必须禁用自动重定向');

    const testRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://hooks.example.test/redirect' }),
    });
    assert.equal(testRes.status, 400);
    const testBody = (await testRes.json()) as { ok: boolean; status?: number; error?: string };
    assert.equal(testBody.ok, false);
    assert.equal(testBody.status, 302);
    assert.match(testBody.error ?? '', /重定向/);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.redirect, 'manual');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop webhook and sync reject hosts whose DNS resolves to private IPs (P1)', async () => {
  const dir = tmpDir();
  const calls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.startsWith('https://good-sync.example.test')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://bad-sync.example.test/api/snapshot' },
      });
    }
    return new Response(JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), games: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-dns-ssrf',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
    resolveHostImpl: async (hostname) => {
      if (hostname === 'bad-webhook.example.test') return ['127.0.0.1'];
      if (hostname === 'bad-sync.example.test') return ['::1'];
      return ['93.184.216.34'];
    },
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-dns-ssrf',
    'content-type': 'application/json',
  };
  try {
    const webhookRes = await runtime.app.request('http://127.0.0.1:18787/api/local/alerts/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({ webhookUrl: 'https://bad-webhook.example.test/hook' }),
    });
    assert.equal(webhookRes.status, 400);
    const webhookBody = (await webhookRes.json()) as { ok: boolean; error?: string };
    assert.equal(webhookBody.ok, false);
    assert.match(webhookBody.error ?? '', /内网|回环|云元数据/);

    const directSync = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cloudApiBase: 'https://bad-sync.example.test' }),
    });
    assert.equal(directSync.status, 400);
    const directSyncBody = (await directSync.json()) as { error: string };
    assert.equal(directSyncBody.error, 'UNSAFE_SYNC_TARGET');

    const redirectSync = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cloudApiBase: 'https://good-sync.example.test' }),
    });
    assert.equal(redirectSync.status, 400);
    const redirectSyncBody = (await redirectSync.json()) as { error: string };
    assert.equal(redirectSyncBody.error, 'UNSAFE_SYNC_TARGET');
    assert.equal(calls.length, 1, 'DNS 校验必须在发起下一跳请求前拦截');
    assert.match(calls[0] ?? '', /^https:\/\/good-sync\.example\.test/);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime.close force-kills residual chromium after browser close failure and still releases lock/db', async () => {
  const dir = tmpDir();
  const profileDir = path.join(dir, 'browser-profile');
  const signals: string[] = [];
  const fakeBrowser = {
    async newPage(): Promise<never> {
      throw new Error('newPage failed');
    },
    async cookies() {
      return [];
    },
    async deleteCookie() {},
    async close() {
      throw new Error('browser close failed');
    },
    process() {
      return {
        pid: 424243,
        kill: (signal?: NodeJS.Signals | string) => {
          signals.push(String(signal ?? ''));
          return true;
        },
      };
    },
  } as unknown as DesktopBrowser;
  const adapter = new DesktopChromiumAdapter({
    profileDir,
    browserLauncher: async () => fakeBrowser,
    env: {},
  });
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-close-kill',
    pddAdapter: adapter,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-close-kill',
    'content-type': 'application/json',
  };
  let closed = false;
  try {
    await runtime.lock.acquire({ waitMs: 0 });
    assert.equal(fs.existsSync(path.join(dir, 'profile.lock')), true);
    const startRes = await runtime.app.request('http://127.0.0.1:18787/api/local/pdd/qr/start', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    assert.deepEqual(signals, []);

    await runtime.close();
    closed = true;
    assert.deepEqual(signals, ['SIGKILL'], 'runtime.close 必须兜底强杀残留浏览器');
    assert.equal(fs.existsSync(path.join(dir, 'profile.lock')), false, '文件锁必须释放');
    assert.throws(() => runtime.db.prepare('SELECT 1'), 'SQLite 必须关闭');
  } finally {
    if (!closed) await runtime.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime.close still releases lock/db and force-cleans when adapter.dispose throws', async () => {
  const dir = tmpDir();
  const adapter = new MemoryPddAdapter();
  (adapter as unknown as { dispose: () => Promise<void> }).dispose = async () => {
    throw new Error('dispose failed');
  };
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-close-dispose-error',
    pddAdapter: adapter,
  });
  let closed = false;
  try {
    await runtime.lock.acquire({ waitMs: 0 });
    assert.equal(fs.existsSync(path.join(dir, 'profile.lock')), true);
    await runtime.close();
    closed = true;
    assert.equal(fs.existsSync(path.join(dir, 'profile.lock')), false);
    assert.throws(() => runtime.db.prepare('SELECT 1'));
  } finally {
    if (!closed) await runtime.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/local/sync retries mid-stream body timeouts and reports SYNC_NETWORK_ERROR instead of INVALID_SNAPSHOT', async () => {
  const dir = tmpDir();
  let calls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        },
      } as unknown as Response;
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    // 重试后命中旧服务端 404 → 回退 /api/snapshot 拿到合法旧快照。
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    return new Response(
      JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        games: [],
        observations: [],
        dailyBest: [],
        eshopPrices: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json', etag: '"retry-ok"' } },
    );
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-sync-body-retry',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-sync-body-retry',
    'content-type': 'application/json',
  };
  try {
    const okRes = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 200);
    assert.equal(calls, 3, '响应体读取中途超时应自动重试，随后 404 回退旧快照');

    // 连续三次响应体读取超时应返回 SYNC_NETWORK_ERROR，而不是误报 INVALID_SNAPSHOT。
    const failDir = tmpDir();
    let failCalls = 0;
    const alwaysTimeoutFetch = (async () => {
      failCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const failRuntime = createDesktopRuntime({
      dataDir: failDir,
      dbPath: path.join(failDir, 'local.db'),
      authToken: 'tok-sync-body-fail',
      cloudApiBase: 'https://cardradar.cc',
      fetchImpl: alwaysTimeoutFetch,
    });
    try {
      const failRes = await failRuntime.app.request('http://127.0.0.1:18787/api/local/sync', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:18787',
          authorization: 'Bearer tok-sync-body-fail',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(failRes.status, 502);
      assert.equal(failCalls, 3);
      const failJson = (await failRes.json()) as { error: string };
      assert.equal(failJson.error, 'SYNC_NETWORK_ERROR');
    } finally {
      await failRuntime.close();
      fs.rmSync(failDir, { recursive: true, force: true });
    }
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop v2 incremental sync requests prices first and skips catalog when catalogVersion is stable', async () => {
  const dir = tmpDir();
  const cloudDb = openDb(':memory:');
  const firstAt = new Date(Date.now() - 120_000).toISOString();
  const insertCloudGame = (id: string, slug: string, title: string, updatedAt: string) => {
    cloudDb
      .prepare(
        `INSERT INTO games (id, slug, title_zh, title_original, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, slug, title, title, updatedAt, updatedAt);
  };
  const ingestCloudObservation = (goodsId: string, gameId: string, observedAt: string) => {
    ingestObservations(cloudDb, [
      {
        goodsId,
        gameId,
        title: `${gameId} 港版`,
        listPrice: 299,
        finalPrice: 259,
        subsidy: true,
        verifiedSubsidy: true,
        source: 'activity',
        observedAt,
      },
    ]);
  };
  insertCloudGame('g-inc-1', 'inc-one', '增量游戏 1', firstAt);
  insertCloudGame('g-inc-2', 'inc-two', '增量游戏 2', firstAt);
  ingestCloudObservation('inc-goods-1', 'g-inc-1', firstAt);
  ingestCloudObservation('inc-goods-2', 'g-inc-2', firstAt);

  const requested: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const since = parsed.searchParams.get('since');
    requested.push(`${parsed.pathname}${since ? '?since=' : ''}`);
    if (parsed.pathname === '/api/snapshot/prices') {
      return jsonResponse(exportPriceSnapshot(cloudDb, { since }));
    }
    if (parsed.pathname === '/api/snapshot/catalog') {
      return jsonResponse(exportCatalogSnapshot(cloudDb, { since }));
    }
    if (parsed.pathname === '/api/snapshot') return jsonResponse(exportPublicSnapshot(cloudDb));
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-v2',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-v2',
    'content-type': 'application/json',
  };
  const sync = async () =>
    runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
  type SyncBody = {
    ok: boolean;
    notModified: boolean;
    syncMode: string;
    catalogUpdated: boolean;
    imported: { observationsInserted: number } | null;
    stats: { games: number };
    meta: { catalogVersion?: string; pricesSyncedAt?: string; catalogSyncedAt?: string };
  };

  try {
    // 1. 首次同步：价格 + 全量目录。
    const first = await sync();
    assert.equal(first.status, 200);
    const firstJson = (await first.json()) as SyncBody;
    assert.equal(firstJson.notModified, false);
    assert.equal(firstJson.syncMode, 'full');
    assert.equal(firstJson.catalogUpdated, true);
    assert.deepEqual(requested, ['/api/snapshot/prices', '/api/snapshot/catalog']);
    assert.equal(firstJson.meta.catalogVersion, exportPriceSnapshot(cloudDb).catalogVersion);
    assert.ok(firstJson.stats.games >= 2, '目录必须先于价格导入，游戏数量应包含云端两款');

    // 2. 仅价格变化：catalogVersion 不变 → 完全不请求目录。
    requested.length = 0;
    ingestCloudObservation('inc-goods-3', 'g-inc-1', new Date().toISOString());
    const second = await sync();
    assert.equal(second.status, 200);
    const secondJson = (await second.json()) as SyncBody;
    assert.equal(secondJson.syncMode, 'incremental');
    assert.equal(secondJson.catalogUpdated, false);
    assert.deepEqual(requested, ['/api/snapshot/prices?since='], '价格变动时绝不请求目录');
    assert.equal(
      (secondJson.imported as { observationsInserted: number }).observationsInserted >= 1,
      true,
    );

    // 3. 目录新增 1 款：catalogVersion 变化 → 只拉 ?since= 增量并合并。
    requested.length = 0;
    insertCloudGame('g-inc-3', 'inc-three', '增量游戏 3', new Date(Date.now() + 1000).toISOString());
    const third = await sync();
    assert.equal(third.status, 200);
    const thirdJson = (await third.json()) as SyncBody;
    assert.equal(thirdJson.catalogUpdated, true);
    const catalogCalls = requested.filter((entry) => entry.startsWith('/api/snapshot/catalog'));
    assert.deepEqual(catalogCalls, ['/api/snapshot/catalog?since='], '只允许一次增量目录请求');
    assert.equal(thirdJson.meta.catalogVersion, exportPriceSnapshot(cloudDb).catalogVersion);
    assert.ok(thirdJson.stats.games >= 3);
  } finally {
    await runtime.close();
    cloudDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop v2 sync falls back to legacy /api/snapshot on prices 404', async () => {
  const dir = tmpDir();
  const cloudDb = openDb(':memory:');
  const now = new Date().toISOString();
  cloudDb
    .prepare(
      `INSERT INTO games (id, slug, title_zh, title_original, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('g-legacy-fallback', 'legacy-fallback', '旧服务端游戏', 'Legacy Game', now, now);
  ingestObservations(cloudDb, [
    {
      goodsId: 'legacy-goods',
      gameId: 'g-legacy-fallback',
      title: '旧服务端游戏 港版',
      listPrice: 299,
      finalPrice: 259,
      subsidy: true,
      verifiedSubsidy: true,
      source: 'activity',
      observedAt: now,
    },
  ]);
  const snapshot = exportPublicSnapshot(cloudDb);
  cloudDb.close();

  const calls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.endsWith('/api/snapshot/prices')) return new Response(null, { status: 404 });
    return jsonResponse(snapshot, { etag: '"legacy-snapshot-etag"' });
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-legacy-fallback',
    cloudApiBase: 'https://cardradar.cc',
    fetchImpl: mockFetch,
  });
  const headers = {
    host: '127.0.0.1:18787',
    authorization: 'Bearer tok-legacy-fallback',
    'content-type': 'application/json',
  };
  try {
    const res = await runtime.app.request('http://127.0.0.1:18787/api/local/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200, '旧服务端必须无缝回退而不是报错');
    const json = (await res.json()) as {
      notModified: boolean;
      imported: { games: number; observationsInserted: number };
      stats: { games: number };
    };
    assert.equal(json.notModified, false);
    assert.equal(json.imported.games, 1);
    assert.equal(json.imported.observationsInserted, 1);
    assert.ok(json.stats.games >= 1);
    assert.deepEqual(calls, [
      'https://cardradar.cc/api/snapshot/prices',
      'https://cardradar.cc/api/snapshot',
    ]);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'sync-meta.json'), 'utf8')) as {
      snapshotEtag?: string;
      lastCloudUrl?: string;
    };
    assert.equal(meta.snapshotEtag, '"legacy-snapshot-etag"');
    assert.equal(meta.lastCloudUrl, 'https://cardradar.cc');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop media proxy caches covers on local disk and refuses traversal / non-image responses', async () => {
  const dir = tmpDir();
  const bundledDir = path.join(dir, 'bundled');
  fs.mkdirSync(path.join(bundledDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(bundledDir, 'media', 'bundled-cover.webp'), Buffer.from([1, 2, 3, 4]));
  const imageBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03]);
  const calls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.endsWith('/media/evil.webp')) {
      return new Response('<html>error</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return new Response(imageBytes, {
      status: 200,
      headers: { 'content-type': 'image/webp', 'content-length': String(imageBytes.byteLength) },
    });
  }) as unknown as typeof fetch;

  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-media',
    cloudApiBase: 'https://cardradar.cc',
    mediaDataDir: bundledDir,
    fetchImpl: mockFetch,
  });
  const requestMedia = (filename: string) =>
    runtime.app.request(`http://127.0.0.1:18787/media/${filename}`, {
      headers: { host: '127.0.0.1:18787' },
    });
  const cachePath = path.join(dir, 'media-cache', 'zelda-sm.webp');

  try {
    // 内置图片优先：不消耗任何云端带宽。
    const bundledRes = await requestMedia('bundled-cover.webp');
    assert.equal(bundledRes.status, 200);
    assert.equal(bundledRes.headers.get('x-cardradar-media-cache'), 'local');
    assert.equal(calls.length, 0);

    // 首次未命中：回源一次并原子落盘。
    const first = await requestMedia('zelda-sm.webp');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-cardradar-media-cache'), 'miss');
    assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), imageBytes);
    assert.equal(calls.length, 1);
    assert.equal(calls[0], 'https://cardradar.cc/media/zelda-sm.webp');
    assert.equal(fs.existsSync(cachePath), true, '回源成功后必须落盘到 dataDir/media-cache/');
    assert.deepEqual(fs.readFileSync(cachePath), imageBytes);

    // 第二次：直接读本机磁盘，彻底不再调用 fetchImpl。
    const second = await requestMedia('zelda-sm.webp');
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-cardradar-media-cache'), 'hit');
    assert.deepEqual(Buffer.from(await second.arrayBuffer()), imageBytes);
    assert.equal(calls.length, 1, '本机命中后绝不再发起上游请求');

    // 路径遍历 / 非图片后缀一律拒绝，且不触发回源。
    const traversal = await requestMedia('..%2F..%2Fetc%2Fpasswd');
    assert.ok([400, 404].includes(traversal.status), '路径遍历必须被拒绝');
    const badExt = await requestMedia('evil.html');
    assert.equal(badExt.status, 400);
    assert.equal(calls.length, 1);

    // 非 image/* 响应拒绝缓存。
    const htmlRes = await requestMedia('evil.webp');
    assert.equal(htmlRes.status, 502);
    assert.equal((await htmlRes.json() as { error: string }).error, 'MEDIA_INVALID_CONTENT_TYPE');
    assert.equal(fs.existsSync(path.join(dir, 'media-cache', 'evil.webp')), false);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop local shutdown requires the local token, replies 202 first and exposes the version', async () => {
  const dir = tmpDir();
  let shutdownCalls = 0;
  const runtime = createDesktopRuntime({
    dataDir: dir,
    dbPath: path.join(dir, 'local.db'),
    authToken: 'tok-shutdown',
    currentVersion: '0.1.3',
    onRequestShutdown: () => {
      shutdownCalls += 1;
    },
  });
  const endpoint = 'http://127.0.0.1:18787/api/local/shutdown';
  const hostHeader = { host: '127.0.0.1:18787' };
  try {
    const noAuth = await runtime.app.request(endpoint, { method: 'POST', headers: hostHeader });
    assert.equal(noAuth.status, 401, '无 Token 必须 401');
    assert.equal(shutdownCalls, 0);

    const crossSite = await runtime.app.request(endpoint, {
      method: 'POST',
      headers: {
        ...hostHeader,
        origin: 'https://evil.example.com',
        authorization: 'Bearer tok-shutdown',
      },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(shutdownCalls, 0);

    const accepted = await runtime.app.request(endpoint, {
      method: 'POST',
      headers: { ...hostHeader, authorization: 'Bearer tok-shutdown' },
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { ok: true, shuttingDown: true });
    // 必须先把 202 写回调用方，再延时触发关停（否则新进程拿不到响应）。
    assert.equal(shutdownCalls, 0, '响应返回前不得触发关停');
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(shutdownCalls, 1, 'POST /api/local/shutdown 必须触发一次优雅关停回调');

    const status = await runtime.app.request('http://127.0.0.1:18787/api/local/status', {
      headers: { ...hostHeader, authorization: 'Bearer tok-shutdown' },
    });
    assert.equal(status.status, 200);
    const body = (await status.json()) as {
      mode: string;
      version: string;
      guardrails: { paymentFree: boolean };
    };
    assert.equal(body.mode, 'desktop');
    assert.equal(body.version, '0.1.3', '/api/local/status 必须带上当前版本');
    // 原有字段保持完全兼容。
    assert.equal(body.guardrails.paymentFree, true);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop runtime state file is owner-only, atomic and pid-guarded on removal', () => {
  const workspace = tmpDir();
  const dataDir = path.join(workspace, 'data');
  const state = runtimeStateFixture({ pid: 4321, port: 19010 });
  const runtimeFile = path.join(dataDir, 'runtime.json');
  try {
    assert.equal(readRuntimeState(dataDir), null, '文件不存在时返回 null');

    writeRuntimeState(dataDir, state);
    assert.deepEqual(readRuntimeState(dataDir), state);
    assert.deepEqual(fs.readdirSync(dataDir), ['runtime.json'], '原子写不得留下 tmp 残片');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(runtimeFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    }

    // pid 不匹配：绝不误删新接管实例刚写下的运行态文件。
    removeRuntimeState(dataDir, state.pid + 1);
    assert.deepEqual(readRuntimeState(dataDir), state);
    removeRuntimeState(dataDir, state.pid);
    assert.equal(readRuntimeState(dataDir), null);

    // JSON 损坏 / 字段缺失：一律返回 null，绝不抛错。
    fs.writeFileSync(runtimeFile, '{"pid":4321,');
    assert.equal(readRuntimeState(dataDir), null);
    fs.writeFileSync(runtimeFile, JSON.stringify({ pid: 4321, port: 19010 }));
    assert.equal(readRuntimeState(dataDir), null);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('desktop fatal error log redacts tokens and stays owner-only', () => {
  const workspace = tmpDir();
  const dataDir = path.join(workspace, 'data');
  try {
    appendDesktopErrorLog(
      dataDir,
      '启动失败：http://127.0.0.1:18787/workbench#token=abcdef0123456789 Bearer deadbeefcafe',
    );
    const content = fs.readFileSync(desktopErrorLogPath(dataDir), 'utf8');
    assert.equal(content.includes('abcdef0123456789'), false, 'URL fragment Token 必须脱敏');
    assert.equal(content.includes('deadbeefcafe'), false, 'Bearer 凭证必须脱敏');
    assert.match(content, /#token=\[REDACTED\]/);
    assert.match(content, /Bearer \[REDACTED\]/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(desktopErrorLogPath(dataDir)).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('handleExistingInstance hands off to the live workbench of the same version without killing it', async () => {
  const dir = tmpDir();
  const state = runtimeStateFixture({ pid: 5001, port: 19001 });
  writeRuntimeState(dir, state);
  const opened: string[] = [];
  const signalled: Array<[number, NodeJS.Signals]> = [];
  const { fetchImpl, calls } = recordingFetch((url) => {
    assert.equal(url, 'http://127.0.0.1:19001/api/local/status');
    return jsonResponse({ mode: 'desktop', version: '0.1.3' });
  });
  try {
    const outcome = await handleExistingInstance({
      dataDir: dir,
      currentVersion: '0.1.3',
      open: true,
      isPidAlive: () => true,
      fetchImpl,
      signalPid: (pid, signal) => {
        signalled.push([pid, signal]);
      },
      sleep: async () => undefined,
      openUrl: (url) => {
        opened.push(url);
      },
      platform: 'linux',
      timeoutMs: 30,
    });
    assert.deepEqual(outcome, { action: 'handed_off', url: state.workbenchUrl, pid: 5001 });
    assert.deepEqual(opened, [state.workbenchUrl], '必须唤醒已有工作台窗口');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[0]?.authorization, `Bearer ${state.authToken}`);
    assert.deepEqual(signalled, [], '同版本存活实例绝不能被杀');
    assert.deepEqual(readRuntimeState(dir), state, '唤醒时不得删除运行态文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleExistingInstance asks the older running version to shut down and takes over', async () => {
  const dir = tmpDir();
  const state = runtimeStateFixture({ pid: 5002, port: 19002, version: '0.1.2', authToken: 'tok-old' });
  writeRuntimeState(dir, state);
  let alive = true;
  const signalled: Array<[number, NodeJS.Signals]> = [];
  const { fetchImpl, calls } = recordingFetch((url, init) => {
    if (url === 'http://127.0.0.1:19002/api/local/status') {
      return jsonResponse({ mode: 'desktop', version: '0.1.2' });
    }
    if (url === 'http://127.0.0.1:19002/api/local/shutdown') {
      assert.equal(init?.method, 'POST');
      alive = false;
      return new Response(JSON.stringify({ ok: true, shuttingDown: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`意外的探测地址：${url}`);
  });
  try {
    const outcome = await handleExistingInstance({
      dataDir: dir,
      currentVersion: '0.1.3',
      isPidAlive: () => alive,
      fetchImpl,
      signalPid: (pid, signal) => {
        signalled.push([pid, signal]);
      },
      sleep: async () => undefined,
      openUrl: () => {
        throw new Error('覆盖安装新版本时不应唤醒旧窗口');
      },
      platform: 'linux',
      timeoutMs: 50,
    });
    assert.deepEqual(outcome, { action: 'replaced', oldPid: 5002, oldVersion: '0.1.2' });
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url}`),
      ['GET http://127.0.0.1:19002/api/local/status', 'POST http://127.0.0.1:19002/api/local/shutdown'],
      '必须先确认存活再请求 graceful shutdown',
    );
    assert.equal(calls[1]?.authorization, 'Bearer tok-old');
    assert.deepEqual(signalled, [], '优雅关停成功时不应回退 SIGTERM');
    assert.equal(readRuntimeState(dir), null, '旧进程退出后必须清理运行态文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleExistingInstance signals a legacy profile.lock holder on POSIX and refuses on Windows', async () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, 'profile.lock'),
    `${JSON.stringify(
      {
        pid: 5003,
        owner: 'cardradar-desktop',
        acquiredAt: '2026-01-01T00:00:00.000Z',
        heartbeatAt: '2026-01-01T00:00:00.000Z',
        token: 'lock-token',
      },
      null,
      2,
    )}\n`,
  );
  let alive = true;
  const signalled: Array<[number, NodeJS.Signals]> = [];
  const fetchImpl = (async () => {
    throw new Error('没有 runtime.json 时不得发起 HTTP 探测');
  }) as unknown as typeof fetch;
  const shared = {
    dataDir: dir,
    currentVersion: '0.1.3',
    isPidAlive: () => alive,
    fetchImpl,
    openUrl: () => {
      throw new Error('接管旧版进程时不应打开窗口');
    },
    sleep: async () => undefined,
    timeoutMs: 50,
  };
  try {
    const replaced = await handleExistingInstance({
      ...shared,
      platform: 'linux',
      signalPid: (pid, signal) => {
        signalled.push([pid, signal]);
        alive = false;
      },
    });
    assert.deepEqual(replaced, { action: 'replaced', oldPid: 5003, oldVersion: 'legacy' });
    assert.deepEqual(signalled, [[5003, 'SIGTERM']], 'POSIX 平台必须向旧版进程发送 SIGTERM');

    alive = true;
    signalled.length = 0;
    const blocked = await handleExistingInstance({
      ...shared,
      platform: 'win32',
      signalPid: (pid, signal) => {
        signalled.push([pid, signal]);
      },
    });
    assert.equal(blocked.action, 'blocked');
    assert.match(blocked.action === 'blocked' ? blocked.reason : '', /旧版 CardRadar 进程仍在后台运行/);
    assert.deepEqual(signalled, [], 'Windows 上不得发送 POSIX 信号');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleExistingInstance blocks when the old process ignores the graceful shutdown request', async () => {
  const dir = tmpDir();
  const state = runtimeStateFixture({ pid: 5005, port: 19005, version: '0.1.2' });
  writeRuntimeState(dir, state);
  const signalled: Array<[number, NodeJS.Signals]> = [];
  const { fetchImpl } = recordingFetch((url) => {
    if (url.endsWith('/api/local/status')) return jsonResponse({ mode: 'desktop' });
    return new Response(JSON.stringify({ error: 'BOOM' }), { status: 500 });
  });
  try {
    const outcome = await handleExistingInstance({
      dataDir: dir,
      currentVersion: '0.1.3',
      isPidAlive: () => true,
      fetchImpl,
      signalPid: (pid, signal) => {
        signalled.push([pid, signal]);
      },
      sleep: async () => undefined,
      openUrl: () => undefined,
      platform: 'linux',
      timeoutMs: 0,
    });
    assert.equal(outcome.action, 'blocked');
    assert.match(outcome.action === 'blocked' ? outcome.reason : '', /5005/);
    assert.deepEqual(signalled, [[5005, 'SIGTERM']], 'shutdown 请求失败时 POSIX 回退 SIGTERM');
    assert.deepEqual(readRuntimeState(dir), state, '旧进程未退出时不得删除运行态文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleExistingInstance cleans a dead-pid runtime.json and starts fresh', async () => {
  const dir = tmpDir();
  writeRuntimeState(dir, runtimeStateFixture({ pid: 5004, port: 19004 }));
  let probed = false;
  const fetchImpl = (async () => {
    probed = true;
    throw new Error('死进程不应被 HTTP 探测');
  }) as unknown as typeof fetch;
  try {
    const outcome = await handleExistingInstance({
      dataDir: dir,
      currentVersion: '0.1.3',
      isPidAlive: () => false,
      fetchImpl,
      signalPid: () => {
        throw new Error('死进程不应收到信号');
      },
      sleep: async () => undefined,
      openUrl: () => {
        throw new Error('无窗口可唤醒');
      },
      platform: 'linux',
      timeoutMs: 20,
    });
    assert.deepEqual(outcome, { action: 'start_fresh' });
    assert.equal(probed, false);
    assert.equal(readRuntimeState(dir), null, '过期运行态必须被自动清理');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
