/**
 * 脱敏报价上报器。
 *
 * 只做两件事：
 * 1. `buildObservationBatch()`：按**显式字段白名单**重建每条 `ObservationReport`，
 *    任何多出来的键（Cookie、账号、Profile 路径、机器指纹……）都会被丢弃，
 *    并可通过 `sanitizeObservation` 单独校验；
 * 2. `pushObservationBatch()`：带 Bearer Token 推送到 CardRadar 云端，
 *    网络错误、5xx 与 408/429 有限次退避重试，其余 4xx 直接失败。
 */
import { randomUUID } from 'node:crypto';
import type { ObservationBatch, ObservationReport } from './contracts.js';

/** 允许上报的字段全集；新增字段必须同时改这里、契约与设计文档。 */
export const OBSERVATION_FIELD_WHITELIST = [
  'goodsId',
  'gameId',
  'title',
  'shopName',
  'url',
  'imageUrl',
  'listPrice',
  'finalPrice',
  'subsidy',
  'verifiedSubsidy',
  'couponText',
  'source',
  'observedAt',
  'region',
  'edition',
  'cardType',
] as const;

export type ObservationField = (typeof OBSERVATION_FIELD_WHITELIST)[number];

const FORBIDDEN_KEY = /(cookie|token|session|account|phone|profile|deviceid|machineid|userid)/i;

/** 手机号（11 位大陆手机号）；上报前必须脱敏。 */
const PHONE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

/** `title` / `couponText` 的最大长度，超出按字符截断。 */
const TEXT_FIELD_MAX_LENGTH = 120;

/** URL 中允许透传的查询参数白名单（仅商品 id，便于云端归因）。 */
const URL_QUERY_WHITELIST = ['goods_id'] as const;

/**
 * 清洗 URL：只保留 `origin + pathname` 以及白名单查询参数。
 *
 * 拼多多商品页的 query 里常带 `refer_share_id`、`_oak_share_snapshot_num`
 * 之类的分享追踪参数，甚至可能被塞进临时票据，因此一律丢弃；非法 URL 返回 `null`。
 */
export function sanitizeObservationUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const kept = new URLSearchParams();
  for (const key of URL_QUERY_WHITELIST) {
    const param = parsed.searchParams.get(key);
    if (param && /^[A-Za-z0-9_-]{1,64}$/.test(param)) kept.set(key, param);
  }
  const query = kept.toString();
  return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ''}`;
}

/** 清洗文案：手机号脱敏 + 截断，非字符串返回 `null`。 */
export function sanitizeObservationText(value: unknown, maxLength = TEXT_FIELD_MAX_LENGTH): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(PHONE_PATTERN, 'pdd***xx').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/** 列出被丢弃的敏感键（用于测试与日志，不含键值）。 */
export function findForbiddenKeys(input: Record<string, unknown>): string[] {
  return Object.keys(input).filter((key) => FORBIDDEN_KEY.test(key));
}

/** 按白名单重建一条报价，丢弃其余字段。 */
export function sanitizeObservation(input: ObservationReport | (ObservationReport & Record<string, unknown>)): ObservationReport {
  const source = input as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const field of OBSERVATION_FIELD_WHITELIST) {
    if (source[field] !== undefined) output[field] = source[field];
  }
  // 数值字段兜底：非有限数一律置 null，避免把 NaN 序列化成 null 之外的怪值。
  for (const numeric of ['listPrice', 'finalPrice'] as const) {
    const value = output[numeric];
    if (typeof value === 'number' && !Number.isFinite(value)) output[numeric] = null;
  }
  // 文本字段兜底：URL 只留 origin + pathname + 白名单参数，标题 / 券文案脱敏并截断。
  if (output.url !== undefined) {
    const safeUrl = sanitizeObservationUrl(output.url);
    if (safeUrl === null) delete output.url;
    else output.url = safeUrl;
  }
  if (output.title !== undefined) output.title = sanitizeObservationText(output.title) ?? '';
  if (output.couponText !== undefined) {
    const safeCouponText = sanitizeObservationText(output.couponText);
    if (safeCouponText === null) delete output.couponText;
    else output.couponText = safeCouponText;
  }
  return output as unknown as ObservationReport;
}

export interface BuildBatchOptions {
  /** 采集端标识，例如 `dsh-cardradar@0.1.0`。 */
  producer: string;
  /** 时钟注入（测试用）。 */
  now?: () => Date;
  /** 外部注入的批次 id（测试用）。 */
  batchId?: string;
}

/** 构造批次：自动生成 `batchId`，逐条脱敏。 */
export function buildObservationBatch(
  observations: Array<ObservationReport | (ObservationReport & Record<string, unknown>)>,
  options: BuildBatchOptions,
): ObservationBatch {
  const now = options.now ?? (() => new Date());
  return {
    batchId: options.batchId ?? randomUUID(),
    createdAt: now().toISOString(),
    producer: options.producer,
    observations: observations.map(sanitizeObservation),
  };
}

export type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text?: () => Promise<string>;
}>;

const RETRYABLE_HTTP_STATUS = new Set([408, 429]);
const MAX_RETRY_DELAY_MS = 60_000;

/** 解析 Retry-After（秒数或 HTTP 日期），返回毫秒并限制上限。 */
function parseRetryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.min(Math.max(0, at - nowMs), MAX_RETRY_DELAY_MS);
}

export interface PushOptions {
  token?: string;
  fetchImpl?: FetchLike;
  /** 最大尝试次数（含首次），默认 3。 */
  maxAttempts?: number;
  /** 退避基数，第 n 次重试等待 `base * 2^(n-1)`，默认 1000ms。 */
  backoffBaseMs?: number;
  /** 等待函数注入（测试用）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 单次请求超时，默认 15s。 */
  timeoutMs?: number;
}

export interface PushResult {
  ok: boolean;
  status: number | null;
  attempts: number;
  error?: string;
}

/** 推送批次：网络错误 / 5xx / 408 / 429 重试，其余 4xx 立即失败。 */
export async function pushObservationBatch(url: string, batch: ObservationBatch, options: PushOptions = {}): Promise<PushResult> {
  const fetchImpl = (options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined));
  if (!fetchImpl) return { ok: false, status: null, attempts: 0, error: 'NO_FETCH_IMPLEMENTATION' };

  const maxAttempts = options.maxAttempts ?? 3;
  const base = options.backoffBaseMs ?? 1_000;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const payload = JSON.stringify(batch);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  let attempts = 0;
  let lastError = '';
  let lastStatus: number | null = null;
  while (attempts < maxAttempts) {
    attempts += 1;
    let retryAfterMs: number | null = null;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      });
      if (response.ok) return { ok: true, status: response.status, attempts };
      if (response.status >= 400 && response.status < 500 && !RETRYABLE_HTTP_STATUS.has(response.status)) {
        const body = response.text ? await response.text().catch(() => '') : '';
        return { ok: false, status: response.status, attempts, error: body.slice(0, 200) || `HTTP ${response.status}` };
      }
      lastStatus = response.status;
      retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after'));
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastStatus = null;
      lastError = (error as Error).message;
    }
    if (attempts < maxAttempts) {
      const delay = retryAfterMs ?? base * 2 ** (attempts - 1);
      await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
    }
  }
  return { ok: false, status: lastStatus, attempts, error: lastError };
}
