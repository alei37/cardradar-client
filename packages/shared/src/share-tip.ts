import type { CardType } from './types.js';
import { parseListingVariant } from './variant.js';

/** 从拼多多分享文本里解析出的结构化线索（纯本地解析，不做任何网络请求）。 */
export interface ParsedShareTip {
  rawText: string;
  title: string | null;
  price: number | null;
  listPrice: number | null;
  url: string | null;
  goodsId: string | null;
  subsidyHint: boolean;
  couponNote: string | null;
  region: string | null;
  edition: string | null;
  cardType: CardType;
}

const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;
const URL_TRAILING_PUNCTUATION = /[\s)\]},.;:'"!?，。；：、！？）】》」』]+$/u;

/** 卡带价格的合理区间；区间外的数字（年份、折扣门槛、商品编号等）不作为价格。 */
const MIN_PRICE = 20;
const MAX_PRICE = 2000;

const COUPON_PATTERNS: RegExp[] = [
  /满\s*\d+(?:\.\d+)?\s*元?\s*(?:减|-|—|－)\s*\d+(?:\.\d+)?\s*元?/gi,
  /\d+(?:\.\d+)?\s*折(?:券)?/gi,
  /\bV\d+\s*券/gi,
  /消费券/g,
  /砸金蛋/g,
];

/** 用于清洗标题/遮蔽误报的价格无关短语（满减门槛、折扣、立减金额等）。 */
const NOISE_PATTERNS: RegExp[] = [
  /满\s*\d+(?:\.\d+)?\s*元?\s*(?:减|-|—|－)\s*\d+(?:\.\d+)?\s*元?/gi,
  /满\s*\d+(?:\.\d+)?\s*元\s*(?:可用|起用|包邮|免邮)?/gi,
  /\d+(?:\.\d+)?\s*折(?:券)?/gi,
  /(?:立减|直降|省|优惠)\s*\d+(?:\.\d+)?\s*元?/gi,
];

const LIST_PRICE_LABELS = new Set(['原价', '参考价', '划线价', '日常价', '定价']);

const PRICE_RE =
  /(原价|参考价|划线价|日常价|定价|百亿补贴价|到手价|券后价|补贴价|现价|拼单价|到手|券后)\s*[:：=]?\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*元?|[¥￥]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*元/g;

const SUBSIDY_RE = /百亿补贴|百补|补贴价|万人团|品牌补贴/;

interface PriceCandidate {
  value: number;
  isList: boolean;
}

function maskNoise(text: string): string {
  let output = text;
  for (const pattern of NOISE_PATTERNS) {
    output = output.replace(pattern, (match) => ' '.repeat(match.length));
  }
  return output;
}

function extractUrl(rawText: string): string | null {
  for (const match of rawText.matchAll(URL_RE)) {
    const trimmed = match[0].replace(URL_TRAILING_PUNCTUATION, '');
    if (trimmed) return trimmed;
  }
  return null;
}

function extractGoodsId(rawText: string, url: string | null): string | null {
  if (url) {
    const goodsMatch = url.match(/goods_id=(\d+)/i);
    if (goodsMatch?.[1]) return goodsMatch[1];
    const psMatch = url.match(/[?&]ps=([A-Za-z0-9_-]+)/i);
    if (psMatch?.[1]) return psMatch[1];
  }
  const textGoodsMatch = rawText.match(/goods_id[^\d]{0,6}(\d+)/i);
  if (textGoodsMatch?.[1]) return textGoodsMatch[1];
  const textPsMatch = rawText.match(/\bps=([A-Za-z0-9_-]+)/i);
  if (textPsMatch?.[1]) return textPsMatch[1];
  return null;
}

function extractCouponNote(rawText: string): string | null {
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const pattern of COUPON_PATTERNS) {
    for (const match of rawText.matchAll(pattern)) {
      const note = match[0].replace(/\s+/g, '');
      if (!note || seen.has(note)) continue;
      seen.add(note);
      notes.push(note);
    }
  }
  return notes.length > 0 ? notes.join(' · ') : null;
}

function extractPriceCandidates(rawText: string): PriceCandidate[] {
  const masked = maskNoise(rawText);
  const candidates: PriceCandidate[] = [];
  for (const match of masked.matchAll(PRICE_RE)) {
    const label = match[1];
    const rawValue = match[2] ?? match[3] ?? match[4];
    if (!rawValue) continue;
    const value = Number.parseFloat(rawValue);
    if (!Number.isFinite(value)) continue;
    candidates.push({ value, isList: label != null && LIST_PRICE_LABELS.has(label) });
  }
  return candidates;
}

function pickPrices(candidates: PriceCandidate[]): { price: number | null; listPrice: number | null } {
  const valid = candidates.filter(
    (candidate) => candidate.value >= MIN_PRICE && candidate.value <= MAX_PRICE,
  );
  if (valid.length === 0) return { price: null, listPrice: null };

  const nonList = valid.filter((candidate) => !candidate.isList);
  const pool = nonList.length > 0 ? nonList : valid;
  const price = Math.min(...pool.map((candidate) => candidate.value));

  const higher = valid
    .filter((candidate) => candidate.value > price)
    .map((candidate) => candidate.value);
  const listPrice = higher.length > 0 ? Math.max(...higher) : null;
  return { price, listPrice };
}

function cleanShareTitle(rawText: string): string | null {
  let text = rawText.replace(URL_RE, ' ');
  // 只剥离营销性质的方括号前缀，避免误删标题里的版本标注。
  text = text.replace(/【[^】]*(?:拼多多|百亿补贴|百补)[^】]*】/g, ' ');
  for (const pattern of COUPON_PATTERNS) {
    text = text.replace(pattern, ' ');
  }
  for (const pattern of NOISE_PATTERNS) {
    text = text.replace(pattern, ' ');
  }
  text = text.replace(PRICE_RE, ' ');
  text = text.replace(/百亿补贴|百补|补贴价|万人团|品牌补贴/g, ' ');
  // 分享文案：复制这段描述 / 打开拼多多 / 快来拼单 等。
  text = text.replace(/复制这段描述[^，。,.!！\s]*[，。,.!！]?/g, ' ');
  text = text.replace(/复制(?:这段|此条|本段)?(?:描述|口令|链接|文字)[^，。,.!！\s]*[，。,.!！]?/g, ' ');
  text = text.replace(/(?:直接)?打开\s*(?:拼多多|APP|App|app)[^，。,.!！\s]*[，。,.!！]?/g, ' ');
  text = text.replace(/快来拼单[^，。,.!！\s]*[，。,.!！]?/g, ' ');
  text = text.replace(/点击(?:链接|这里)[^，。,.!！\s]*[，。,.!！]?/g, ' ');
  text = text.replace(/拼多多/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^[\s,，。.、:：;；\-—|]+|[\s,，。.、:：;；\-—|]+$/g, '');
  return text.length > 0 ? text : null;
}

function resolveVariantSource(rawText: string, title: string | null): string {
  const base = title ?? rawText.replace(URL_RE, ' ');
  // LP 前缀是 NS2 钥匙卡编号；像「LP开头」这种描述也按钥匙卡处理。
  if (/LP\s*开头|\bLP[-－][A-Za-z0-9]/i.test(base)) {
    return `${base} 钥匙卡`;
  }
  return base;
}

export function parsePddShareTip(rawText: string): ParsedShareTip {
  const text = String(rawText ?? '');
  const url = extractUrl(text);
  const goodsId = extractGoodsId(text, url);
  const candidates = extractPriceCandidates(text);
  const { price, listPrice } = pickPrices(candidates);
  const couponNote = extractCouponNote(text);
  const subsidyHint = SUBSIDY_RE.test(text);
  const title = cleanShareTitle(text);
  const variant = parseListingVariant(resolveVariantSource(text, title));

  return {
    rawText: text,
    title,
    price,
    listPrice,
    url,
    goodsId,
    subsidyHint,
    couponNote,
    region: variant.region ?? null,
    edition: variant.edition,
    cardType: variant.cardType,
  };
}
