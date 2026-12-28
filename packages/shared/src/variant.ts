import type { CardType, Game, Platform, RegionCode } from './types.js';

export interface ParsedVariant {
  region?: string;
  regionCode: RegionCode;
  edition: string;
  cardType: CardType;
  isLooseCart: boolean;
}

export function normalizeRegion(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (/港版|港行|香港|港中|亚洲版|亚版|\bHK\b|\bCHT\b/i.test(text)) return '港版';
  if (/日版|日行|日本|日文版|\bJP\b|\bJPN\b/i.test(text)) return '日版';
  if (/美版|美行|美国|北美|\bUS\b|\bUSA\b/i.test(text)) return '美版';
  if (/欧版|欧行|欧洲|\bEU\b|\bEUR\b/i.test(text)) return '欧版';
  if (/国行|腾讯版|中国大陆|\bCN\b|\bCHN\b/i.test(text)) return '国行';
  return undefined;
}

/**
 * 卖家常在 Switch 1 卡带标题里堆砌「支持 Switch 2 / 兼容 NS2」蹭流量。
 * 识别卡带形态前先剔除兼容性措辞，避免把 NS1 卡带误判为 NS2。
 */
export function stripCompatibilityCues(raw: string): string {
  return String(raw || '')
    .replace(/(?:支持|兼容|适用|可用|运行于?|可玩|适配)\s*(?:switch\s*2|switch2|ns\s*2|ns2)/gi, ' ')
    .replace(/(?:switch\s*2|switch2|ns\s*2|ns2)\s*(?:兼容|可用|支持|也能玩|版本兼容)/gi, ' ');
}

export function regionToCode(region?: string | null): RegionCode {
  switch (normalizeRegion(region)) {
    case '港版':
      return 'HK';
    case '日版':
      return 'JP';
    case '美版':
      return 'US';
    case '欧版':
      return 'EU';
    case '国行':
      return 'CN';
    default:
      return 'UNKNOWN';
  }
}

export function parseListingVariant(title: string, fallbackPlatform: Platform = 'switch'): ParsedVariant {
  const text = String(title || '');
  const regionText = text.replace(/香港(?:直邮|发货|仓|代购|包邮)/g, ' ');
  const region = normalizeRegion(regionText);
  const regionCode = regionToCode(region);

  let edition = '标准版';
  if (/含\s*dlc|带\s*dlc|全\s*dlc|完整版|终极版|年度版|plus\s*expansion|complete\s*edition|\+\s*dlc|季票版/i.test(text)) {
    edition = '含DLC完整版';
  } else if (/典藏版|限定版|豪华收藏|collector|limited\s*edition|特装版/i.test(text)) {
    edition = '典藏版';
  }

  const cardText = stripCompatibilityCues(text);
  let cardType: CardType;
  if (/钥匙卡|game[\s-]*key\s*card|game[\s-]*key|key\s*card|\blp-[a-z0-9-]+/i.test(cardText)) {
    cardType = 'key_card';
  } else if (/双版本|双兼容|ns1\s*[+/&]\s*ns2|switch\s*2\s*edition|switch2\s*edition|\bln-[a-z0-9-]+/i.test(cardText)) {
    cardType = 'ns2_hybrid';
  } else if (/switch\s*2|switch2|\bns2\b|\blb-[a-z0-9-]+/i.test(cardText)) {
    cardType = 'ns2_full';
  } else {
    cardType = fallbackPlatform === 'switch2' ? 'ns2_full' : 'ns1';
  }

  const isLooseCart = /裸卡|无盒|仅卡带|单卡无盒|散卡/i.test(text);

  return {
    region,
    regionCode,
    edition,
    cardType,
    isLooseCart,
  };
}

export function cardTypeLabel(cardType?: CardType | null): string {
  switch (cardType) {
    case 'key_card':
      return 'Switch 2 钥匙卡';
    case 'ns2_full':
      return 'Switch 2 完整卡带';
    case 'ns2_hybrid':
      return 'Switch 2 双兼容卡带';
    case 'ns1':
    default:
      return 'Switch 1 实体卡带';
  }
}

export function cardTypeShortLabel(cardType?: CardType | null): string {
  switch (cardType) {
    case 'key_card':
      return 'Switch 2 钥匙卡';
    case 'ns2_full':
      return 'Switch 2 完整卡带';
    case 'ns2_hybrid':
      return 'Switch 2 双兼容';
    case 'ns1':
    default:
      return 'Switch 1 实体卡带';
  }
}

export function cardTypePrefix(cardType?: CardType | null): string {
  switch (cardType) {
    case 'key_card':
      return 'LP-H';
    case 'ns2_full':
      return 'LB-H';
    case 'ns2_hybrid':
      return 'LN-H';
    case 'ns1':
    default:
      return 'LA-H';
  }
}

export function defaultCardTypeForPlatform(platform?: Platform | null): CardType {
  return platform === 'switch2' ? 'ns2_full' : 'ns1';
}

/**
 * 卡带形态的展示优先级：Switch 2 完整卡带 → 双兼容 → 钥匙卡 → Switch 1。
 * 一款游戏同时有 NS1 与 NS2 版本时，默认展示与列表排序都按这个顺序走。
 */
export const CARD_TYPE_PRIORITY: Record<CardType, number> = {
  ns2_full: 0,
  ns2_hybrid: 1,
  key_card: 2,
  ns1: 3,
};

export function cardTypePriority(cardType?: CardType | null): number {
  return cardType ? CARD_TYPE_PRIORITY[cardType] ?? 9 : 9;
}

/**
 * 目录里声明的卡带形态（唯一可信来源）。只有声明过的形态才该出现在版本切换、
 * 价格拆分与 3D 展示里；采集到的异常形态不应该反推目录。
 */
/** 目录里声明过的卡带形态集合；没声明（旧数据）时返回 null，表示“不过滤”。 */
export function declaredCardTypeSet(
  game: Pick<Game, 'cardTypes'>,
): Set<CardType> | null {
  if (!game.cardTypes?.length) return null;
  return new Set(game.cardTypes);
}

export function declaredCardTypes(
  game: Pick<Game, 'cardTypes' | 'cardType' | 'platform'>,
): CardType[] {
  const declared = (game.cardTypes?.length ? game.cardTypes : [game.cardType]).filter(
    (value): value is CardType => Boolean(value),
  );
  if (declared.length === 0) return [defaultCardTypeForPlatform(game.platform)];
  return Array.from(new Set(declared));
}

/**
 * 默认版本：有 NS2 就优先选 NS2（同形态里取最低价），否则取第一个/最低价。
 * 返回 null 表示没有任何可展示的版本。
 */
export function pickDefaultVariant<
  T extends { cardType: CardType; finalPrice?: number | null },
>(variants: readonly T[]): T | null {
  if (variants.length === 0) return null;
  const withPrice = variants.filter((variant) => variant.finalPrice != null);
  const pool = withPrice.length > 0 ? withPrice : variants;
  return (
    [...pool].sort(
      (a, b) =>
        cardTypePriority(a.cardType) - cardTypePriority(b.cardType) ||
        (a.finalPrice ?? Number.POSITIVE_INFINITY) - (b.finalPrice ?? Number.POSITIVE_INFINITY),
    )[0] ?? null
  );
}

export function formatVariantLabel(region?: string | null, edition?: string | null, cardType?: CardType | null): string {
  const parts: string[] = [];
  if (region && region !== '未标注') parts.push(region);
  if (edition && edition !== '标准版') parts.push(edition);
  if (cardType === 'key_card') parts.push('Switch 2 钥匙卡');
  else if (cardType === 'ns2_hybrid') parts.push('Switch 2 双兼容卡带');
  else if (cardType === 'ns2_full') parts.push('Switch 2 完整卡带');
  if (parts.length === 0) return region || '标准版';
  return parts.join(' · ');
}
