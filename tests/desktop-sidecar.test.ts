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
import type { ClientReleaseManifest, ClientUpdateState } from '../packages/shared/src/index.ts';
import { exportPublicSnapshot, ingestObservations, openDb } from '../packages/local-db/src/index.ts';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cardradar-desktop-'));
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
  wallet: UserCouponWallet = memoryWallet('pdd***88', []);
  needVerifyNextClaim = false;
  walletNeedVerify = false;
  failNextClaimWithCoupon = false;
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
    return {
      ok: true,
      value: (this.entryCoupons[entry] ?? []).map((item) => ({ ...item })),
    };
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

  const mockFetch = (async () =>
    new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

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
    assert.equal(calls.length, 1);
    assert.equal(calls[0], 'http://127.0.0.1:18999/api/snapshot');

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
    assert.equal(calls.length, 1, '被拒绝的目标绝不发起真实请求');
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
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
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

    // 人工在浏览器里完成验证：适配器自己回到 LOGGED_IN，由 poll 同步进来。
    adapter.recoverInAdapter();
    const polled = await runtime.app.request(`${baseUrl}/api/local/pdd/qr/poll`, { headers });
    assert.equal(polled.status, 200);
    const polledJson = (await polled.json()) as { ok: boolean; session: { state: string } };
    assert.equal(polledJson.ok, true);
    assert.equal(polledJson.session.state, 'LOGGED_IN');

    const afterRecovery = (await (
      await runtime.app.request(`${baseUrl}/api/local/status`, { headers })
    ).json()) as StatusJson;
    assert.equal(afterRecovery.halted, false, '会话恢复后必须解除熔断');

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
