/**
 * 心愿单降价提醒：判定、当日去重、Webhook 校验与脱敏载荷。
 *
 * 价格口径与离线查价完全一致：只认 48 小时内的有效最低价（`MobileGameSummary.bestOffer`）；
 * 如果本机券包能算出更低的叠券估算价，则用估算价参与比对。
 *
 * Webhook 只允许 `https://` 公网地址，明确拒绝 localhost / 回环 / 私网 / 链路本地等
 * SSRF 目标；四种载荷格式都不含任何凭证字段。
 */
import { estimateMobilePrice } from './estimator.ts';
import type {
  MobileAlertHit,
  MobileGameSummary,
  MobileWallet,
  MobileWebhookFormat,
  MobileWishlistItem,
} from './types.ts';

// ---------------------------------------------------------------------------
// 1. 降价判定
// ---------------------------------------------------------------------------

export interface EvaluateWishlistAlertsOptions {
  wishlist: readonly MobileWishlistItem[];
  games: readonly MobileGameSummary[];
  wallet?: MobileWallet | null;
  existingHits?: readonly MobileAlertHit[];
  now?: Date;
}

/** 命中记录的当日去重键：`slug|YYYY-MM-DD`。 */
export function alertHitKey(slug: string, date: string): string {
  return `${slug}|${date}`;
}

/** 取命中日期（UTC，YYYY-MM-DD）。 */
export function alertHitDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * 评估心愿单是否触发降价提醒。
 *
 * - 只对 48h 内有效报价参与判定；没有有效报价的心愿单跳过；
 * - 若本机券包能算出更低的叠券估算价，用更低者作为参考价并标记 `basis`；
 * - 按 `slug + 当日日期` 去重，同一天同一游戏只提醒一次。
 */
export function evaluateWishlistAlerts(options: EvaluateWishlistAlertsOptions): MobileAlertHit[] {
  const now = options.now ?? new Date();
  const date = alertHitDate(now);
  const gamesBySlug = new Map<string, MobileGameSummary>();
  for (const game of options.games) {
    if (game && typeof game.slug === 'string') gamesBySlug.set(game.slug, game);
  }
  const seen = new Set<string>();
  for (const hit of options.existingHits ?? []) {
    if (hit && typeof hit.slug === 'string' && typeof hit.date === 'string') {
      seen.add(alertHitKey(hit.slug, hit.date));
    }
  }

  const hits: MobileAlertHit[] = [];
  for (const wishlistItem of options.wishlist) {
    const slug = typeof wishlistItem.slug === 'string' ? wishlistItem.slug.trim() : '';
    const targetPrice = wishlistItem.targetPrice;
    if (!slug || typeof targetPrice !== 'number' || !Number.isFinite(targetPrice) || targetPrice <= 0) {
      continue;
    }
    const game = gamesBySlug.get(slug);
    if (!game) continue;

    // 当日已经提醒过就不再重复（即使价格继续下跌，也留到明天再提醒）。
    if (seen.has(alertHitKey(slug, date))) continue;

    const quote = game.bestOffer?.finalPrice ?? game.price?.finalPrice ?? null;
    if (quote == null || !Number.isFinite(quote) || quote <= 0) continue;

    let price = quote;
    let basis: MobileAlertHit['basis'] = 'quote';
    const estimate = estimateMobilePrice(quote, options.wallet ?? null, now);
    if (estimate.finalPrice != null && estimate.finalPrice < price) {
      price = estimate.finalPrice;
      basis = 'estimate';
    }
    if (price > targetPrice) continue;

    const hit: MobileAlertHit = {
      slug,
      date,
      targetPrice,
      price,
      basis,
      hitAt: now.toISOString(),
    };
    if (game.titleZh) hit.titleZh = game.titleZh;
    hits.push(hit);
    seen.add(alertHitKey(slug, date));
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 2. Webhook 地址校验（防 SSRF）
// ---------------------------------------------------------------------------

export type WebhookUrlValidation =
  | { ok: true; url: string }
  | { ok: false; reason: string };

function isPrivateIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  if ([a, b].some((value) => value > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;
  if (normalized.startsWith('::ffff:')) {
    const tail = normalized.slice('::ffff:'.length);
    return isPrivateIpv4(tail) || tail === '127.0.0.1';
  }
  return false;
}

const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

/**
 * 校验 Webhook 地址：只允许 `https://` 公网地址。
 *
 * 拒绝：非 https、带账号密码、localhost / 回环 / 私网 / 链路本地 / 组播地址、
 * 单段主机名（如 `intranet`）与超长地址。校验通过后返回去掉首尾空白的地址。
 */
export function validateWebhookUrl(raw: string): WebhookUrlValidation {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, reason: 'Webhook 地址不能为空' };
  if (value.length > 500) return { ok: false, reason: 'Webhook 地址过长（上限 500 字符）' };
  if (!/^https:\/\//i.test(value)) return { ok: false, reason: 'Webhook 地址必须以 https:// 开头' };

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: 'Webhook 地址不是合法 URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Webhook 地址不允许携带账号密码' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return { ok: false, reason: 'Webhook 地址缺少主机名' };
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, reason: 'Webhook 地址不允许指向本机（localhost）' };
  }
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: 'Webhook 地址不允许指向内网域名' };
  }
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    return { ok: false, reason: 'Webhook 地址不允许指向本机或私网 IP' };
  }
  if (!host.includes('.') && !host.startsWith('[')) {
    return { ok: false, reason: 'Webhook 地址必须是可公网解析的域名' };
  }
  return { ok: true, url: value };
}

// ---------------------------------------------------------------------------
// 3. 脱敏载荷
// ---------------------------------------------------------------------------

function hitTitle(hit: MobileAlertHit): string {
  const title = hit.titleZh?.trim() || hit.slug;
  return `CardRadar 降价提醒：${title}`;
}

function hitBody(hit: MobileAlertHit): string {
  const title = hit.titleZh?.trim() || hit.slug;
  const basisText = hit.basis === 'estimate' ? '（叠加本机券包估算）' : '';
  const gap = Math.max(0, Math.round((hit.targetPrice - hit.price) * 100) / 100);
  return `「${title}」当前参考价 ${hit.price} 元${basisText}，已到你的目标价 ${hit.targetPrice} 元，低于目标 ${gap} 元。价格来自 48 小时内的公开报价，下单前请以结算页为准。`;
}

/** 构造 Webhook 载荷；四种格式都不含任何凭证字段。 */
export function buildWebhookPayload(
  format: MobileWebhookFormat,
  hit: MobileAlertHit,
): Record<string, unknown> {
  const title = hitTitle(hit);
  const body = hitBody(hit);
  switch (format) {
    case 'bark':
      return { title, body, group: 'CardRadar', level: 'active' };
    case 'feishu':
      return { msg_type: 'text', content: { text: `${title}\n${body}` } };
    case 'dingtalk':
      return { msgtype: 'text', text: { content: `${title}\n${body}` } };
    case 'generic':
    default:
      return {
        source: 'cardradar-mobile',
        event: 'wishlist_price_drop',
        title,
        body,
        slug: hit.slug,
        targetPrice: hit.targetPrice,
        price: hit.price,
        basis: hit.basis,
        hitAt: hit.hitAt,
      };
  }
}

/** 发送结果。 */
export interface WebhookSendResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface SendWebhookOptions {
  url: string;
  format: MobileWebhookFormat;
  hit: MobileAlertHit;
  fetchImpl?: (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status: number }>;
}

/**
 * 校验地址后发送一次提醒；任何失败都返回中文原因，不抛异常。
 *
 * 请求体由 `buildWebhookPayload` 生成，只含公开价格与目标价，不带凭证。
 */
export async function sendWebhookNotification(options: SendWebhookOptions): Promise<WebhookSendResult> {
  const validation = validateWebhookUrl(options.url);
  if (!validation.ok) return { ok: false, error: validation.reason };

  const fetchImpl = options.fetchImpl ?? ((globalThis as { fetch?: typeof fetch }).fetch as unknown as SendWebhookOptions['fetchImpl']);
  if (!fetchImpl) return { ok: false, error: '当前运行环境没有 fetch，无法发送提醒' };

  const payload = buildWebhookPayload(options.format, options.hit);
  let response: { ok: boolean; status: number };
  try {
    response = await fetchImpl(validation.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    return { ok: false, error: `提醒发送失败：网络请求出错（${error instanceof Error ? error.message : String(error)}）` };
  }
  if (!response.ok) {
    return { ok: false, status: response.status, error: `提醒发送失败：HTTP ${response.status}` };
  }
  return { ok: true, status: response.status };
}
