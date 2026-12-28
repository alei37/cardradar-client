import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OBSERVATION_FIELD_WHITELIST,
  buildObservationBatch,
  findForbiddenKeys,
  pushObservationBatch,
  sanitizeObservation,
  sanitizeObservationText,
  sanitizeObservationUrl,
  type ObservationReport,
} from '../../packages/pdd-core/src/index.ts';

const NOW = new Date('2026-12-24T08:00:00.000Z');

function observation(overrides: Partial<ObservationReport> = {}): ObservationReport {
  return {
    goodsId: 'g-1',
    gameId: 'g1',
    title: '塞尔达传说 王国之泪 港版',
    listPrice: 299,
    finalPrice: 268,
    subsidy: true,
    verifiedSubsidy: true,
    source: 'activity',
    observedAt: '2026-12-24T07:55:00.000Z',
    region: '港版',
    cardType: 'ns1',
    ...overrides,
  };
}

test('sanitize keeps only whitelisted fields', () => {
  const dirty = {
    ...observation(),
    cookie: 'BDUSS=secret',
    profilePath: '/home/user/.cardradar/profile',
    accountPhone: '13800000000',
    machineId: 'abc123',
  } as unknown as ObservationReport;

  assert.deepEqual(findForbiddenKeys(dirty as unknown as Record<string, unknown>).sort(), [
    'accountPhone',
    'cookie',
    'machineId',
    'profilePath',
  ]);

  const clean = sanitizeObservation(dirty);
  const keys = Object.keys(clean);
  for (const key of keys) {
    assert.ok(
      (OBSERVATION_FIELD_WHITELIST as readonly string[]).includes(key),
      `${key} 不在白名单内，不应上报`,
    );
  }
  assert.equal(keys.includes('cookie'), false);
  assert.equal(JSON.stringify(clean).match(/cookie|profilePath|accountPhone|machineId/i), null);
});

test('non-finite prices are normalised to null', () => {
  const clean = sanitizeObservation(observation({ finalPrice: Number.NaN, listPrice: Number.POSITIVE_INFINITY }));
  assert.equal(clean.finalPrice, null);
  assert.equal(clean.listPrice, null);
});

test('url is reduced to origin + pathname + whitelisted goods_id', () => {
  const trimmed = sanitizeObservation({
    ...observation(),
    url: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&refer_share_id=secret&_oak_share=x#frag',
  });
  assert.equal(trimmed.url, 'https://mobile.yangkeduo.com/goods.html?goods_id=123456');

  const noGoodsId = sanitizeObservation({
    ...observation(),
    url: 'https://mobile.yangkeduo.com/coupon_center.html?token=abc&_oak_share_snapshot_num=99',
  });
  assert.equal(noGoodsId.url, 'https://mobile.yangkeduo.com/coupon_center.html');

  // 非 http(s) 或不可解析：整条 url 直接丢弃。
  assert.equal('url' in sanitizeObservation({ ...observation(), url: 'not-a-url' }), false);
  assert.equal('url' in sanitizeObservation({ ...observation(), url: 'file:///etc/passwd' }), false);
  assert.equal(sanitizeObservationUrl(undefined), null);
  assert.equal(sanitizeObservationUrl('https://mobile.yangkeduo.com/goods.html?goods_id=../etc'), 'https://mobile.yangkeduo.com/goods.html');
});

test('title and couponText mask phone numbers and are truncated', () => {
  const withPhone = sanitizeObservation({
    ...observation(),
    title: '13800138000 满200减30 港版',
    couponText: '满200减30 联系 13911112222 领取',
  });
  assert.equal(withPhone.title.includes('13800138000'), false);
  assert.equal(withPhone.title.includes('pdd***xx'), true);
  assert.equal(withPhone.couponText?.includes('13911112222'), false);
  assert.equal(withPhone.couponText?.includes('pdd***xx'), true);

  const longTitle = `13800138000 满200减30 ${'很长的标题文案'.repeat(40)}`;
  const truncated = sanitizeObservation({ ...observation(), title: longTitle });
  assert.equal(truncated.title.length, 120);
  assert.equal(truncated.title.startsWith('pdd***xx'), true);
  assert.equal(truncated.title.includes('13800138000'), false);

  assert.equal(sanitizeObservationText('满100减10', 4), '满100');
  assert.equal(sanitizeObservationText(42), null);
  assert.equal(sanitizeObservationText('   '), null);
});

test('batch carries producer, generated id, timestamp and sanitised rows', () => {
  const batch = buildObservationBatch(
    [observation(), { ...observation({ goodsId: 'g-2' }), cookie: 'x' } as unknown as ObservationReport],
    { producer: 'dsh-cardradar@0.1.0', now: () => NOW, batchId: 'fixed-batch' },
  );

  assert.equal(batch.batchId, 'fixed-batch');
  assert.equal(batch.producer, 'dsh-cardradar@0.1.0');
  assert.equal(batch.createdAt, NOW.toISOString());
  assert.equal(batch.observations.length, 2);
  assert.equal(batch.observations[1]?.goodsId, 'g-2');
  assert.equal(JSON.stringify(batch).includes('cookie'), false);
});

test('generated batch ids are unique', () => {
  const a = buildObservationBatch([observation()], { producer: 'cli' });
  const b = buildObservationBatch([observation()], { producer: 'cli' });
  assert.notEqual(a.batchId, b.batchId);
});

function fakeFetch(
  responses: Array<{ status: number; body?: string; headers?: Record<string, string> } | Error>,
) {
  const calls: string[] = [];
  const fetchImpl = async (_url: string, _init: { method: string; headers: Record<string, string>; body: string }) => {
    calls.push(_init.body);
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: next.headers
        ? { get: (name: string) => next.headers?.[name.toLowerCase()] ?? null }
        : undefined,
      text: async () => next.body ?? '',
    };
  };
  return { fetchImpl, calls };
}

test('5xx responses are retried with exponential backoff', async () => {
  const { fetchImpl, calls } = fakeFetch([{ status: 500 }, { status: 503 }, { status: 200, body: '{"ok":true}' }]);
  const sleeps: number[] = [];
  const batch = buildObservationBatch([observation()], { producer: 'cli' });

  const result = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    token: 'tok',
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1_000, 2_000]);
});

test('4xx responses fail immediately without retry', async () => {
  const { fetchImpl, calls } = fakeFetch([{ status: 401, body: 'invalid token' }]);
  const batch = buildObservationBatch([observation()], { producer: 'cli' });
  const result = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    fetchImpl,
    sleep: async () => {
      throw new Error('不应重试');
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(result.attempts, 1);
  assert.equal(calls.length, 1);
  assert.match(result.error ?? '', /invalid token/);
});

test('network errors exhaust attempts and report the last error', async () => {
  const { fetchImpl, calls } = fakeFetch([new Error('ECONNRESET'), new Error('ETIMEDOUT')]);
  const batch = buildObservationBatch([observation()], { producer: 'cli' });
  const result = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    fetchImpl,
    maxAttempts: 2,
    sleep: async () => undefined,
  });

  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.equal(result.error, 'ETIMEDOUT');
});

test('authorization header is only added when a token is provided', async () => {
  const seen: Record<string, string>[] = [];
  const fetchImpl = async (_url: string, init: { headers: Record<string, string> }) => {
    seen.push(init.headers);
    return { ok: true, status: 200, text: async () => '' };
  };
  const batch = buildObservationBatch([observation()], { producer: 'cli' });
  await pushObservationBatch('https://example.test/api/ingest/observations', batch, { fetchImpl });
  await pushObservationBatch('https://example.test/api/ingest/observations', batch, { fetchImpl, token: 'tok' });

  assert.equal(seen[0]?.authorization, undefined);
  assert.equal(seen[1]?.authorization, 'Bearer tok');
});

test('408 and 429 responses are retried, respecting Retry-After', async () => {
  const { fetchImpl, calls } = fakeFetch([
    { status: 408 },
    { status: 429, headers: { 'retry-after': '2' } },
    { status: 200, body: '{"ok":true}' },
  ]);
  const sleeps: number[] = [];
  const batch = buildObservationBatch([observation()], { producer: 'cli' });

  const result = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1_000, 2_000]);
});

test('Retry-After is capped cleanly and exhausted 429s report the last status', async () => {
  const batch = buildObservationBatch([observation()], { producer: 'cli' });

  const capped = fakeFetch([
    { status: 429, headers: { 'retry-after': '999999' } },
    { status: 200, body: '{"ok":true}' },
  ]);
  const sleeps: number[] = [];
  const retried = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    fetchImpl: capped.fetchImpl,
    maxAttempts: 2,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(retried.ok, true);
  assert.deepEqual(sleeps, [60_000]);

  const exhausted = fakeFetch([{ status: 429 }, { status: 429 }]);
  const failed = await pushObservationBatch('https://example.test/api/ingest/observations', batch, {
    fetchImpl: exhausted.fetchImpl,
    maxAttempts: 2,
    sleep: async () => undefined,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 429);
  assert.equal(failed.attempts, 2);
});
