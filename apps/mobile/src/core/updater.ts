/**
 * 客户端更新检查。
 *
 * 优先读取云端发布接口，失败时回退到开源仓库 Release 的 `latest.json`；
 * 只认 `platform === 'installer-android-apk'` 的产物，用共享的 `isNewerVersion`
 * 做语义化版本比较，并优先返回国内 `mirrorUrl`。
 */
import {
  isNewerVersion,
  parseSemver,
  type ClientReleaseAsset,
  type ClientReleaseManifest,
} from '@cardradar/shared';
import type { FetchLike } from './storage.ts';

/** 云端发布接口。 */
export const MOBILE_UPDATE_CLOUD_URL = 'https://cardradar.cc/api/client/latest';

/** 开源仓库 Release 的更新清单。 */
export const MOBILE_UPDATE_GITHUB_URL =
  'https://github.com/alei37/cardradar-client/releases/latest/download/latest.json';

/** APK 产物的 platform 标识。 */
export const MOBILE_APK_ASSET_PLATFORM = 'installer-android-apk';

export interface MobileUpdateCheckOptions {
  /** 当前客户端版本（SemVer）。 */
  currentVersion: string;
  cloudUrl?: string;
  githubUrl?: string;
  fetchImpl?: FetchLike;
}

export interface MobileUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  /** 是否存在可升级的新版本。 */
  updateAvailable: boolean;
  /** 优先国内镜像；没有镜像时才回退 GitHub。 */
  downloadUrl: string;
  /** 镜像下载失败时自动回退的原始地址（通常为 GitHub Release）；没有镜像时为空。 */
  fallbackUrl?: string;
  mirrorPreferred: boolean;
  filename: string;
  sha256: string;
  size: number;
  notes: string[];
  releaseUrl: string;
  channel: string;
  /** 实际命中的清单地址（云端或 GitHub 回退）。 */
  checkedFrom: string;
}

export type MobileUpdateCheckResult =
  | ({ ok: true } & MobileUpdateInfo)
  | { ok: false; currentVersion: string; error: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * APK 资产地址只接受 `https://`。
 *
 * 与 Android WebView 的 `cleartextTrafficPermitted="false"` 保持一致，
 * 绝不允许清单里塞入明文 `http://` 下载地址。
 */
function isHttpsAssetUrl(value: string): boolean {
  return /^https:\/\//i.test(value);
}

/**
 * 归一化发布清单：既支持云端 `{ available, manifest }` 分层响应，
 * 也支持直接返回清单对象的静态托管。
 */
export function normalizeMobileReleaseManifest(input: unknown): ClientReleaseManifest | null {
  const outer = asRecord(input);
  if (!outer) return null;
  let candidate: Record<string, unknown> | null = outer;
  if ('manifest' in outer) {
    if (outer.available === false) return null;
    candidate = asRecord(outer.manifest);
  }
  if (!candidate) return null;

  const version = asString(candidate.version);
  if (!parseSemver(version)) return null;
  const assets: ClientReleaseAsset[] = [];
  for (const raw of Array.isArray(candidate.assets) ? candidate.assets : []) {
    const record = asRecord(raw);
    if (!record) continue;
    const platform = asString(record.platform);
    const filename = asString(record.filename);
    const url = asString(record.url);
    const sha256 = asString(record.sha256).toLowerCase();
    const size = typeof record.size === 'number' && Number.isFinite(record.size) ? record.size : -1;
    if (!platform || !filename || !url || !isHttpsAssetUrl(url) || !/^[0-9a-f]{64}$/.test(sha256) || size < 0) {
      continue;
    }
    const mirrorUrl = asString(record.mirrorUrl);
    assets.push({
      platform,
      filename,
      url,
      // 镜像地址同样只认 https，非 https 的镜像直接忽略，避免绕过上面的协议校验。
      ...(isHttpsAssetUrl(mirrorUrl) ? { mirrorUrl } : {}),
      sha256,
      size: Math.floor(size),
    });
  }
  return {
    version,
    tag: asString(candidate.tag) || `v${version}`,
    channel: candidate.channel === 'beta' ? 'beta' : 'stable',
    publishedAt: asString(candidate.publishedAt) || new Date(0).toISOString(),
    notes: asStringArray(candidate.notes).slice(0, 50),
    releaseUrl: asString(candidate.releaseUrl) || 'https://github.com/alei37/cardradar-client/releases',
    assets,
  };
}

function toInfo(
  manifest: ClientReleaseManifest,
  asset: ClientReleaseAsset,
  currentVersion: string,
  checkedFrom: string,
): MobileUpdateInfo {
  // 镜像与原始地址相同时不构成回退关系，只按原始地址下载。
  const mirrorUrl = asset.mirrorUrl && asset.mirrorUrl !== asset.url ? asset.mirrorUrl : null;
  return {
    currentVersion,
    latestVersion: manifest.version,
    updateAvailable: isNewerVersion(manifest.version, currentVersion),
    downloadUrl: mirrorUrl ?? asset.url,
    ...(mirrorUrl ? { fallbackUrl: asset.url } : {}),
    mirrorPreferred: mirrorUrl !== null,
    filename: asset.filename,
    sha256: asset.sha256,
    size: asset.size,
    notes: manifest.notes,
    releaseUrl: manifest.releaseUrl,
    channel: manifest.channel,
    checkedFrom,
  };
}

/**
 * 检查 Android APK 更新。
 *
 * 云端失败（网络错误 / 非 JSON / `available: false` / 没有 APK 产物）时自动回退 GitHub；
 * 两个来源都失败才返回 `{ ok: false }`，不影响离线查价主流程。
 */
export async function checkMobileUpdate(
  options: MobileUpdateCheckOptions,
): Promise<MobileUpdateCheckResult> {
  const currentVersion = asString(options.currentVersion) || '0.0.0';
  const sources = [
    asString(options.cloudUrl) || MOBILE_UPDATE_CLOUD_URL,
    asString(options.githubUrl) || MOBILE_UPDATE_GITHUB_URL,
  ];
  const fetchImpl =
    options.fetchImpl ??
    ((globalThis as { fetch?: unknown }).fetch as FetchLike | undefined);
  if (!fetchImpl) {
    return { ok: false, currentVersion, error: '检查更新失败：当前运行环境没有 fetch' };
  }

  const errors: string[] = [];
  for (const source of sources) {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(source, { method: 'GET', headers: { accept: 'application/json' } });
    } catch (error) {
      errors.push(`${source}：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!response.ok) {
      errors.push(`${source}：HTTP ${response.status}`);
      continue;
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      errors.push(`${source}：返回内容不是合法 JSON`);
      continue;
    }
    const manifest = normalizeMobileReleaseManifest(raw);
    if (!manifest) {
      errors.push(`${source}：没有可用的发布清单`);
      continue;
    }
    const asset = manifest.assets.find((entry) => entry.platform === MOBILE_APK_ASSET_PLATFORM);
    if (!asset) {
      errors.push(`${source}：发布清单里没有 Android APK 产物`);
      continue;
    }
    return { ok: true, ...toInfo(manifest, asset, currentVersion, source) };
  }

  return {
    ok: false,
    currentVersion,
    error: `检查更新失败，已尝试 ${sources.length} 个来源：${errors.join('；')}`,
  };
}
