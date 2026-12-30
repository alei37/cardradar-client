/**
 * CardRadar 客户端更新引擎（Wave 10）。
 *
 * 设计目标：
 * 1. **只读检查、零个人数据出网**：检查更新只发 `GET updateManifestUrl`，带一个无敏感信息的
 *    `User-Agent: CardRadar-Client/<version>` 与持久化的 `If-None-Match`，绝不携带 Token / Cookie /
 *    券包 / 心愿单 / 收藏等内容；`304` 只刷新 `checkedAt`。
 * 2. **可注入、可离线测试**：`fetchImpl` / `execFileImpl` / `onRestart` / `now` / `appRoot` / `dataDir` /
 *    `currentVersion` / `updateManifestUrl` / `autoCheckEnabled` 全部可注入，单测不触网、不起浏览器。
 * 3. **下载即校验**：只允许 `https://` 或与配置 `cloudApiBase` 同源的地址（防 SSRF 到
 *    `169.254.169.254` 等内网地址）、重定向逐跳复核、限制 80MB、流式计算 SHA-256 并与清单强制比对。
 * 4. **绝不自动应用**：`checkForUpdate` / 后台定时器只做只读检查；真正落盘替换必须由用户点击触发的
 *    `applyUpdate()` 执行（并需显式确认），失败自动回滚。
 * 5. **不碰用户数据**：所有更新产物只写 `<dataDir>/updates/`，绝不触碰 `cardradar.db`、`wallet.json`、
 *    `wishlist.json`、`collection.json`、`pdd-profile/`。
 */
import { execFile as nodeExecFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  isNewerVersion,
  isValidSha256,
  parseSemver,
  type ClientReleaseAsset,
  type ClientReleaseManifest,
  type ClientUpdateMode,
  type ClientUpdatePhase,
  type ClientUpdateState,
} from '@cardradar/shared';

/** 默认发布清单路径（相对 `cloudApiBase`）。 */
export const DEFAULT_UPDATE_MANIFEST_PATH = '/api/client/latest';

/** 便携包下载上限：80MB（超出即中断，绝不无限落盘）。 */
export const MAX_UPDATE_BYTES = 80 * 1024 * 1024;

/** 后台自动检查间隔：4 小时。 */
export const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** 首检延迟：5 秒（不拖慢启动）。 */
export const INITIAL_CHECK_DELAY_MS = 5_000;

/** 便携包允许的入口文件名（按顺序探测，允许位于单层解压目录内）。 */
export const DEFAULT_ENTRY_CANDIDATES = [
  'cardradar.js',
  'cli.js',
  'cardradar',
  'cardradar.cmd',
  'cardradar.exe',
  'CardRadar.exe',
  'bin/cardradar.js',
  'app/apps/desktop/dist/cli.js',
] as const;

/**
 * 更新请求的瞬时网络重试节奏：最多 3 次尝试（首试 + 2 次重试），退避 300ms / 900ms。
 *
 * 只用于清单检查与网络异常；下载侧本身已有「镜像 → GitHub Releases」回退链，
 * 再对同一地址原地重试会把失败等待放大三倍，所以下载默认不重试 5xx。
 */
export const UPDATE_RETRY_DELAYS_MS: readonly number[] = [0, 300, 900];

/** 可重试的临时网关错误（GitHub / 镜像反代抖动）。 */
function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * 瞬时网络异常判定：`fetch failed` / `TypeError` / 超时 / DNS 抖动 / 连接被重置。
 */
function isTransientNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    if (
      /fetch failed|network|timed?\s?out|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up/i.test(
        error.message,
      )
    ) {
      return true;
    }
    if (error.cause) return isTransientNetworkFailure(error.cause);
  }
  return false;
}

/** 网络异常的可读细节：带上底层 cause，方便用户判断是不是代理 / 网络问题。 */
function describeNetworkFailure(error: unknown): string {
  if (error instanceof Error) {
    const cause =
      error.cause instanceof Error && error.cause.message ? `（${error.cause.message}）` : '';
    const message = error.message?.trim() || '网络请求失败';
    return `${message}${cause}`;
  }
  if (typeof error === 'string' && error.trim()) return error.trim();
  return '网络请求失败';
}

function waitMs(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 允许的更新错误码（可审计：路由 / 工作台直接展示对应中文原因）。 */
export type UpdateErrorCode =
  | 'INVALID_MANIFEST'
  | 'UPDATE_NOT_AVAILABLE'
  | 'USER_CONFIRMATION_REQUIRED'
  | 'UNSAFE_URL'
  | 'DOWNLOAD_FAILED'
  | 'DOWNLOAD_TOO_LARGE'
  | 'HASH_MISMATCH'
  | 'EXTRACT_FAILED'
  | 'ENTRY_MISSING'
  | 'GIT_NOT_REPOSITORY'
  | 'GIT_DIRTY_WORKTREE'
  | 'GIT_UPDATE_FAILED'
  | 'MANUAL_UPDATE_REQUIRED'
  | 'ROLLBACK_UNAVAILABLE'
  | 'STATE_INVALID';

export interface UpdateError {
  code: UpdateErrorCode;
  message: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  /** 命中 `304 Not Modified`：只刷新 checkedAt，不重下清单。 */
  notModified?: boolean;
  /** 自动检查被关闭 / 已有检查在飞行中时的短路原因。 */
  skipped?: 'disabled' | 'in_flight';
  state: ClientUpdateState;
  error?: UpdateError;
}

export interface UpdateActionResult {
  ok: boolean;
  mode: ClientUpdateMode;
  /** 应用成功后的目标版本（失败时为 null）。 */
  version: string | null;
  message: string;
  /** 需要重启客户端才能生效（便携版替换 / Git 重新构建）。 */
  requiresRestart?: boolean;
  /** 失败后是否已自动回滚到原版本 / 原提交。 */
  rolledBack?: boolean;
  error?: UpdateError;
}

/**
 * 外部命令执行器（`git` / `pnpm` 等）。默认实现走 `node:child_process.execFile`；
 * 单测注入纯内存实现即可完全离线验证 Git 更新与自动回滚。
 */
export type ExecFileImpl = (
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface ClientUpdaterOptions {
  /** 安装根目录（Git 工作副本 / 便携目录）。默认当前进程工作目录。 */
  appRoot?: string;
  /** 本地数据目录，默认 `~/.cardradar`。更新产物只写 `<dataDir>/updates/`。 */
  dataDir?: string;
  /** 当前客户端版本，默认读取本包 package.json。 */
  currentVersion?: string;
  /** 云端基地址，用于「同源放行」判定与默认清单地址。 */
  cloudApiBase?: string;
  /** 更新清单地址，默认 `${cloudApiBase}/api/client/latest`。 */
  updateManifestUrl?: string;
  /** 是否允许后台自动检查（默认 true；关闭后仅显式 `force` 检查可用）。 */
  autoCheckEnabled?: boolean;
  /** 覆盖平台标识（默认 `process.platform`），便于跨平台单测。 */
  platform?: string;
  /** 覆盖架构标识（默认 `process.arch`）。 */
  arch?: string;
  /** 显式指定便携 / 托管目录；传入即认为处于便携安装。 */
  portableRoot?: string;
  /** 便携包入口文件候选（按顺序探测）。 */
  entryCandidates?: readonly string[];
  fetchImpl?: typeof fetch;
  execFileImpl?: ExecFileImpl;
  /** 更新成功后需要重启时回调（由 CLI 负责优雅关停并拉起新版本）。 */
  onRestart?: () => void | Promise<void>;
  /** 时间源注入，便于单测断言 `checkedAt` / `appliedAt`。 */
  now?: () => Date;
  /** 首次后台检查延迟（默认 5000ms）。 */
  initialCheckDelayMs?: number;
  /** 后台检查间隔（默认 4 小时）。 */
  checkIntervalMs?: number;
  /** 诊断日志（默认静默，避免污染 CLI 输出）。 */
  logger?: (message: string) => void;
}

/** `~/.cardradar/update-state.json` 的持久化结构（0600）。 */
export interface PersistedUpdateState {
  etag: string | null;
  checkedAt: string | null;
  latest: ClientReleaseManifest | null;
  dismissedVersion: string | null;
  previousVersion: string | null;
  previousRef: string | null;
  mode: ClientUpdateMode | null;
  lastError: string | null;
}

/** `<dataDir>/updates/current.json`：版本指针，便携版秒回滚依赖它。 */
export interface PortableVersionPointer {
  version: string;
  previousVersion: string | null;
  entry: string;
  mode: 'portable' | 'git';
  appliedAt: string;
  /** 基础安装（系统包 / 便携发行目录）的版本，用于零拷贝回滚。 */
  baseVersion?: string | null;
  /** 基础安装入口的绝对路径（或相对安装根的路径），回滚时直接拉起它。 */
  baseEntry?: string | null;
}

/** 内部更新异常：带可审计错误码与中文原因。 */
class UpdaterError extends Error {
  readonly code: UpdateErrorCode;

  constructor(code: UpdateErrorCode, message: string) {
    super(message);
    this.name = 'UpdaterError';
    this.code = code;
  }
}

/** 私有 / 回环 / 链路本地（含云元数据）主机名判定（与 sidecar 的同步白名单口径一致）。 */
function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;
  if (host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') return true;
  const mapped = host.startsWith('::ffff:') ? host.slice(7) : host;
  const octets = mapped.split('.');
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = octets.map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地 / 云元数据 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

function normalizeBase(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * 更新下载 / 清单地址白名单（防 SSRF）。
 *
 * 只放行两类地址：
 * 1. 与本机配置的 `cloudApiBase` **同源**（用户显式配置的国内镜像 / 本地开发地址）；
 * 2. 公开 `https://` 地址，且主机不是回环 / 私有 / 链路本地 / 云元数据网段。
 */
export function isSafeUpdateUrl(candidate: string, cloudApiBase?: string): boolean {
  let target: URL;
  try {
    target = new URL(String(candidate).trim());
  } catch {
    return false;
  }
  if (target.username || target.password) return false;
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;

  const configured = normalizeBase(cloudApiBase);
  if (configured) {
    try {
      if (new URL(configured).origin === target.origin) return true;
    } catch {
      // 配置本身不可解析时继续走公开 https 规则。
    }
  }
  if (target.protocol !== 'https:') return false;
  return !isPrivateHostname(target.hostname);
}

/** 归一化版本号（去空白与可选 `v` 前缀），用于构建产物版本比对。 */
export function normalizeUpdateVersion(raw: string): string {
  return String(raw).trim().replace(/^v(?=\d)/i, '');
}

function readPackageVersion(packagePath: string): string | null {
  try {
    const raw = fs.readFileSync(packagePath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

/** 默认当前版本：本包 package.json（src/ 与 dist/ 都是包目录下一层，路径一致）。 */
function defaultCurrentVersion(): string {
  const candidates = [
    new URL('../package.json', import.meta.url),
    new URL('../../package.json', import.meta.url),
    new URL('../../../package.json', import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      const version = readPackageVersion(fileURLToPath(candidate));
      if (version) return version;
    } catch {
      // 继续尝试下一个候选。
    }
  }
  return '0.0.0';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** 校验并归一化发布清单；结构不符时抛出 `INVALID_MANIFEST`。 */
export function normalizeUpdateManifest(input: unknown): ClientReleaseManifest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UpdaterError('INVALID_MANIFEST', '更新清单格式不正确：不是 JSON 对象');
  }
  const record = input as Record<string, unknown>;

  const version = typeof record.version === 'string' ? record.version.trim() : '';
  if (!parseSemver(version)) {
    throw new UpdaterError('INVALID_MANIFEST', `更新清单版本号非法：${String(record.version ?? '')}`);
  }
  const tag = typeof record.tag === 'string' ? record.tag.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(tag)) {
    throw new UpdaterError('INVALID_MANIFEST', '更新清单缺少合法的 Git tag');
  }
  const channel = record.channel === 'beta' ? 'beta' : record.channel === 'stable' ? 'stable' : null;
  if (!channel) {
    throw new UpdaterError('INVALID_MANIFEST', '更新清单渠道必须是 stable 或 beta');
  }
  const publishedAt = typeof record.publishedAt === 'string' ? record.publishedAt : '';
  if (!publishedAt || !Number.isFinite(Date.parse(publishedAt))) {
    throw new UpdaterError('INVALID_MANIFEST', '更新清单缺少合法的发布时间');
  }
  const releaseUrl = typeof record.releaseUrl === 'string' ? record.releaseUrl.trim() : '';
  if (!/^https?:\/\//i.test(releaseUrl)) {
    throw new UpdaterError('INVALID_MANIFEST', '更新清单缺少合法的发布页地址');
  }

  const assets: ClientReleaseAsset[] = [];
  for (const candidate of Array.isArray(record.assets) ? record.assets : []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const asset = candidate as Record<string, unknown>;
    const platform = typeof asset.platform === 'string' ? asset.platform.trim() : '';
    const filename = typeof asset.filename === 'string' ? asset.filename.trim() : '';
    const url = typeof asset.url === 'string' ? asset.url.trim() : '';
    const mirrorUrl = typeof asset.mirrorUrl === 'string' ? asset.mirrorUrl.trim() : '';
    const sha256 = typeof asset.sha256 === 'string' ? asset.sha256.trim().toLowerCase() : '';
    const size = typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : -1;
    if (!platform || !filename || !url || !sha256 || !isValidSha256(sha256) || size < 0) continue;
    if (/[/\\]/.test(filename) || filename === '.' || filename === '..') continue;
    assets.push({
      platform,
      filename,
      url,
      ...(mirrorUrl ? { mirrorUrl } : {}),
      sha256,
      size: Math.floor(size),
    });
  }

  const minVersionRaw = typeof record.minVersion === 'string' ? record.minVersion.trim() : '';
  const minVersion = minVersionRaw && parseSemver(minVersionRaw) ? minVersionRaw : undefined;

  return {
    version,
    tag,
    channel,
    publishedAt,
    ...(minVersion ? { minVersion } : {}),
    ...(record.mandatory === true ? { mandatory: true } : {}),
    notes: asStringArray(record.notes).slice(0, 50),
    releaseUrl,
    ...(typeof record.signature === 'string' && record.signature.trim()
      ? { signature: record.signature.trim() }
      : {}),
    assets,
  };
}

/**
 * 兼容两种发布清单响应形态：
 * 1. 云端 `/api/client/latest` 的分层响应 `{ available, channel, manifest }`；
 * 2. 直接返回清单对象（镜像 / 自建静态托管）。
 *
 * `available: false` 表示云端还没有任何发布，属于正常「已是最新」而非错误。
 */
export function unwrapUpdateManifestPayload(payload: unknown): {
  available: boolean;
  manifest: ClientReleaseManifest | null;
} {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if ('available' in record && 'manifest' in record) {
      if (record.available === false) return { available: false, manifest: null };
      if (!record.manifest || typeof record.manifest !== 'object' || Array.isArray(record.manifest)) {
        return { available: false, manifest: null };
      }
      return { available: true, manifest: normalizeUpdateManifest(record.manifest) };
    }
  }
  return { available: true, manifest: normalizeUpdateManifest(payload) };
}

/** 生成 0600 权限的原子写入（与 sidecar 的个人数据落盘口径一致）。 */
function writePrivateJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Windows 上 chmod 语义有限；POSIX 平台确保更新状态始终为 0600。
  }
  fs.renameSync(tmp, filePath);
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** 解压路径安全校验：绝对路径、盘符、`..` 与符号链接越界一律拒绝。 */
function safeJoin(root: string, entryName: string): string {
  const normalized = entryName.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new UpdaterError('EXTRACT_FAILED', `便携包包含非法绝对路径：${entryName}`);
  }
  if (normalized.split('/').some((part) => part === '..')) {
    throw new UpdaterError('EXTRACT_FAILED', `便携包包含越界路径（..）：${entryName}`);
  }
  const absolute = path.resolve(root, normalized);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UpdaterError('EXTRACT_FAILED', `便携包路径越界：${entryName}`);
  }
  return absolute;
}

function readCString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.toString('utf8', 0, end === -1 ? slice.length : end);
}

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
/** 解压后总大小上限（防压缩炸弹）。 */
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;

function findZipEocd(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIG) return offset;
  }
  throw new UpdaterError('EXTRACT_FAILED', '便携包不是合法的 ZIP 文件（找不到中央目录）');
}

function extractZip(buffer: Buffer, root: string): void {
  const eocd = findZipEocd(buffer);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  let extracted = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIG) {
      throw new UpdaterError('EXTRACT_FAILED', '便携包 ZIP 中央目录损坏');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) {
      fs.mkdirSync(safeJoin(root, name), { recursive: true, mode: 0o755 });
      continue;
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG) {
      throw new UpdaterError('EXTRACT_FAILED', `便携包条目损坏：${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) {
      throw new UpdaterError('EXTRACT_FAILED', `便携包条目被截断：${name}`);
    }

    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_EXTRACTED_BYTES });
    else throw new UpdaterError('EXTRACT_FAILED', `便携包使用了不支持的 ZIP 压缩算法：${method}`);

    if (uncompressedSize > 0 && data.length !== uncompressedSize) {
      throw new UpdaterError('EXTRACT_FAILED', `便携包条目大小不一致：${name}`);
    }
    extracted += data.length;
    if (extracted > MAX_EXTRACTED_BYTES) {
      throw new UpdaterError('EXTRACT_FAILED', '便携包解压后体积超出安全上限');
    }
    const absolute = safeJoin(root, name);
    fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o755 });
    const executable = /(^bin\/|\.sh$|\.cmd$|\.exe$)/i.test(name);
    fs.writeFileSync(absolute, data, { mode: executable ? 0o755 : 0o644 });
  }
}

function extractTarGz(buffer: Buffer, root: string): void {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(buffer, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch {
    throw new UpdaterError('EXTRACT_FAILED', '便携包解压失败：不是合法的 tar.gz');
  }
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const rawSize = readCString(header, 124, 12).trim();
    const size = Number.parseInt(rawSize || '0', 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new UpdaterError('EXTRACT_FAILED', `便携包 tar 头损坏：${fullName}`);
    }
    const type = String.fromCharCode(header[156] ?? 48);
    const dataStart = offset + 512;
    if (type === '5' || fullName.endsWith('/')) {
      fs.mkdirSync(safeJoin(root, fullName), { recursive: true, mode: 0o755 });
    } else if (type === '0' || type === '\0' || type === '7') {
      const absolute = safeJoin(root, fullName);
      fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o755 });
      const data = tar.subarray(dataStart, dataStart + size);
      if (data.length !== size) throw new UpdaterError('EXTRACT_FAILED', `便携包条目被截断：${fullName}`);
      const executable = /(^bin\/|\.sh$|\.cmd$|\.exe$)/i.test(fullName);
      fs.writeFileSync(absolute, data, { mode: executable ? 0o755 : 0o644 });
    }
    // 符号链接 / 硬链接等其它类型一律跳过：更新包不允许多余的链接语义。
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
}

/** 在解压目录（含单层子目录）里探测入口文件，返回相对路径。 */
function resolveEntryFile(root: string, candidates: readonly string[]): string | null {
  const probe = (base: string, prefix: string): string | null => {
    for (const candidate of candidates) {
      const relative = prefix ? `${prefix}/${candidate}` : candidate;
      const absolute = path.resolve(base, relative);
      try {
        if (fs.statSync(absolute).isFile()) return relative;
      } catch {
        // 继续探测下一个候选。
      }
    }
    return null;
  };
  const direct = probe(root, '');
  if (direct) return direct;
  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const nested = probe(root, child.name);
    if (nested) return nested;
  }
  return null;
}

function rmQuiet(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // 清理失败不应掩盖真正的更新错误。
  }
}

export class ClientUpdater {
  readonly appRoot: string;
  readonly dataDir: string;
  readonly currentVersion: string;
  readonly cloudApiBase: string | undefined;
  readonly updateManifestUrl: string;
  readonly autoCheckEnabled: boolean;
  readonly platform: string;
  readonly arch: string;

  private readonly portableRoot: string | null;
  private readonly entryCandidates: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly execFileImpl: ExecFileImpl;
  private readonly onRestart: (() => void | Promise<void>) | null;
  private readonly now: () => Date;
  private readonly logger: (message: string) => void;
  private readonly initialCheckDelayMs: number;
  private readonly checkIntervalMs: number;

  private readonly updateStatePath: string;
  private readonly updatesDir: string;
  private readonly releasesDir: string;
  private readonly tmpDir: string;
  private readonly pointerPath: string;

  private phase: ClientUpdatePhase = 'idle';
  private progressPercent: number | null = null;
  private message: string | null = null;
  private lastError: string | null = null;
  private checking = false;
  private applying = false;
  private restartScheduled = false;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ClientUpdaterOptions = {}) {
    this.dataDir = path.resolve(options.dataDir ?? path.join(os.homedir(), '.cardradar'));
    this.appRoot = path.resolve(options.appRoot ?? process.cwd());
    this.currentVersion = options.currentVersion?.trim() || defaultCurrentVersion();
    this.cloudApiBase = normalizeBase(options.cloudApiBase) ?? undefined;
    const configuredManifestUrl =
      options.updateManifestUrl?.trim() ||
      (this.cloudApiBase ? `${this.cloudApiBase}${DEFAULT_UPDATE_MANIFEST_PATH}` : '');
    this.updateManifestUrl = configuredManifestUrl;
    this.autoCheckEnabled = options.autoCheckEnabled !== false;
    this.platform = (options.platform ?? process.platform).toLowerCase();
    this.arch = (options.arch ?? process.arch).toLowerCase();
    this.portableRoot = options.portableRoot ? path.resolve(options.portableRoot) : null;
    this.entryCandidates = options.entryCandidates ?? DEFAULT_ENTRY_CANDIDATES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.execFileImpl = options.execFileImpl ?? defaultExecFile;
    this.onRestart = options.onRestart ?? null;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? (() => undefined);
    this.initialCheckDelayMs = Math.max(
      0,
      Math.floor(options.initialCheckDelayMs ?? INITIAL_CHECK_DELAY_MS),
    );
    this.checkIntervalMs = Math.max(1000, Math.floor(options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS));

    this.updateStatePath = path.join(this.dataDir, 'update-state.json');
    this.updatesDir = path.join(this.dataDir, 'updates');
    this.releasesDir = path.join(this.updatesDir, 'releases');
    this.tmpDir = path.join(this.updatesDir, 'tmp');
    this.pointerPath = path.join(this.updatesDir, 'current.json');
  }

  // ---------------------------------------------------------------------------
  // 状态读取
  // ---------------------------------------------------------------------------

  /** 读取持久化状态（损坏时回退空状态，绝不因坏文件阻塞启动）。 */
  readPersistedState(): PersistedUpdateState {
    const raw = readJson(this.updateStatePath);
    const empty: PersistedUpdateState = {
      etag: null,
      checkedAt: null,
      latest: null,
      dismissedVersion: null,
      previousVersion: null,
      previousRef: null,
      mode: null,
      lastError: null,
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    const record = raw as Record<string, unknown>;
    let latest: ClientReleaseManifest | null = null;
    if (record.latest) {
      try {
        latest = normalizeUpdateManifest(record.latest);
      } catch {
        latest = null;
      }
    }
    return {
      etag: typeof record.etag === 'string' && record.etag.trim() ? record.etag.trim() : null,
      checkedAt: typeof record.checkedAt === 'string' ? record.checkedAt : null,
      latest,
      dismissedVersion:
        typeof record.dismissedVersion === 'string' && record.dismissedVersion.trim()
          ? record.dismissedVersion.trim()
          : null,
      previousVersion:
        typeof record.previousVersion === 'string' && record.previousVersion.trim()
          ? record.previousVersion.trim()
          : null,
      previousRef: typeof record.previousRef === 'string' && record.previousRef.trim() ? record.previousRef.trim() : null,
      mode:
        record.mode === 'portable' || record.mode === 'git' || record.mode === 'manual' ? record.mode : null,
      lastError: typeof record.lastError === 'string' && record.lastError ? record.lastError : null,
    };
  }

  /** 读取便携版版本指针（回滚依据）。 */
  readPointer(): PortableVersionPointer | null {
    const raw = readJson(this.pointerPath);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.version !== 'string' || !record.version.trim()) return null;
    if (typeof record.entry !== 'string' || !record.entry.trim()) return null;
    return {
      version: record.version.trim(),
      previousVersion:
        typeof record.previousVersion === 'string' && record.previousVersion.trim()
          ? record.previousVersion.trim()
          : null,
      entry: record.entry.trim(),
      mode: record.mode === 'git' ? 'git' : 'portable',
      appliedAt: typeof record.appliedAt === 'string' ? record.appliedAt : this.now().toISOString(),
      baseVersion:
        typeof record.baseVersion === 'string' && record.baseVersion.trim()
          ? record.baseVersion.trim()
          : null,
      baseEntry:
        typeof record.baseEntry === 'string' && record.baseEntry.trim() ? record.baseEntry.trim() : null,
    };
  }

  private writePersistedState(patch: Partial<PersistedUpdateState>): PersistedUpdateState {
    const next: PersistedUpdateState = { ...this.readPersistedState(), ...patch };
    writePrivateJson(this.updateStatePath, next);
    return next;
  }

  private writePointer(pointer: PortableVersionPointer): void {
    writePrivateJson(this.pointerPath, pointer);
  }

  /** 更新状态快照（工作台面板直接渲染）。 */
  getState(): ClientUpdateState {
    const persisted = this.readPersistedState();
    const latest = persisted.latest;
    const pointer = this.readPointer();
    const newer = latest != null && isNewerVersion(latest.version, this.currentVersion);
    const dismissedKey = persisted.dismissedVersion ? normalizeUpdateVersion(persisted.dismissedVersion) : null;
    const latestKey = latest ? normalizeUpdateVersion(latest.version) : null;
    const updateAvailable = newer && dismissedKey !== latestKey;
    const previousVersion = pointer?.previousVersion ?? persisted.previousVersion ?? null;
    return {
      currentVersion: this.currentVersion,
      channel: latest?.channel ?? 'stable',
      mode: this.detectMode(latest),
      autoCheckEnabled: this.autoCheckEnabled,
      updateAvailable,
      dismissedVersion: persisted.dismissedVersion,
      checkedAt: persisted.checkedAt,
      phase: this.phase,
      progressPercent: this.progressPercent,
      message: this.message,
      lastError: persisted.lastError,
      latest,
      rollbackAvailable:
        this.isPortableRollbackReady(pointer) ||
        persisted.previousRef != null ||
        persisted.previousVersion != null,
      previousVersion,
    };
  }

  /** 解析基础安装入口：绝对路径直接用，相对路径按安装根解析；必须仍指向真实文件。 */
  private resolveBaseEntryPath(raw: string | null | undefined): string | null {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return null;
    const candidate = path.isAbsolute(value) ? value : path.resolve(this.appRoot, value);
    try {
      return fs.statSync(candidate).isFile() ? candidate : null;
    } catch {
      return null;
    }
  }

  /** 路径是否位于 `<dataDir>/updates/releases` 之内（用于区分基础安装与暂存版本）。 */
  private isInsideReleasesDir(candidate: string): boolean {
    const relative = path.relative(this.releasesDir, path.resolve(candidate));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /**
   * 基础安装是否依赖 node_modules 才能启动。
   *
   * 发行包把运行依赖放在 `<root>/node_modules`（便携更新版）或 `<root>/app/node_modules`
   * （deb / tar.gz / 安装器）；回滚快照会跳过 node_modules，因此这类安装绝不能生成快照副本。
   */
  private baseInstallHasNodeModules(): boolean {
    const candidates = [
      path.join(this.appRoot, 'node_modules'),
      path.join(this.appRoot, 'app', 'node_modules'),
    ];
    return candidates.some((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  }

  /** 指针是否真的可回滚：本地快照完整，或基础安装版本匹配且基础入口仍然存在。 */
  private isPortableRollbackReady(pointer: PortableVersionPointer | null): boolean {
    if (!pointer || pointer.mode !== 'portable' || !pointer.previousVersion) return false;
    if (this.hasReleaseEntry(pointer.previousVersion)) return true;
    const baseVersion = pointer.baseVersion ? normalizeUpdateVersion(pointer.baseVersion) : null;
    if (!baseVersion || baseVersion !== normalizeUpdateVersion(pointer.previousVersion)) return false;
    return this.resolveBaseEntryPath(pointer.baseEntry) !== null;
  }

  // ---------------------------------------------------------------------------
  // 模式识别
  // ---------------------------------------------------------------------------

  /** 为当前平台挑选便携包产物（`portable-bundle` 或 `${platform}-${arch}`）。 */
  resolveAssetForPlatform(manifest: ClientReleaseManifest | null): ClientReleaseAsset | null {
    if (!manifest) return null;
    // 常见产物命名：linux-x64 / win32-x64 / windows-x64 / darwin-arm64 / macos-arm64。
    const aliases =
      this.platform === 'win32'
        ? ['windows']
        : this.platform === 'darwin'
          ? ['macos', 'mac']
          : [this.platform];
    const wanted = new Set<string>([
      `${this.platform}-${this.arch}`,
      ...aliases.map((alias) => `${alias}-${this.arch}`),
      'portable-bundle',
      `portable-bundle-${this.platform}`,
      ...aliases.map((alias) => `portable-bundle-${alias}`),
      `portable-bundle-${this.platform}-${this.arch}`,
    ]);
    for (const key of wanted) {
      const asset = manifest.assets.find((entry) => entry.platform.toLowerCase() === key);
      if (asset) return asset;
    }
    return null;
  }

  /** `appRoot` 是否为 Git 工作副本。 */
  isGitRepository(): boolean {
    try {
      return fs.existsSync(path.join(this.appRoot, '.git'));
    } catch {
      return false;
    }
  }

  /** 是否处于便携 / 托管目录（显式 `portableRoot`、标记文件、`portable` 目录名或非 Git 托管目录）。 */
  isPortableInstall(): boolean {
    if (this.portableRoot) return true;
    const markers = ['portable.json', 'cardradar-portable.json', '.cardradar-portable'];
    // 发行目录结构是 <installRoot>/app/apps/...：入口可能被解析到 app 子目录，向上再兜底一层。
    const markerDirs = [this.appRoot];
    if (path.basename(this.appRoot) === 'app') markerDirs.push(path.dirname(this.appRoot));
    for (const dir of markerDirs) {
      for (const marker of markers) {
        try {
          if (fs.existsSync(path.join(dir, marker))) return true;
        } catch {
          // 继续探测。
        }
      }
    }
    if (/portable/i.test(path.basename(this.appRoot))) return true;
    // 托管目录：既不是 Git 工作副本，又直接带着可执行入口（解压即用的发行包）。
    if (!this.isGitRepository()) {
      for (const candidate of this.entryCandidates) {
        try {
          if (fs.statSync(path.join(this.appRoot, candidate)).isFile()) return true;
        } catch {
          // 继续探测。
        }
      }
    }
    return false;
  }

  /** 智能模式识别：便携版优先，其次 Git 工作副本，最后回退手动下载。 */
  detectMode(manifest: ClientReleaseManifest | null = this.readPersistedState().latest): ClientUpdateMode {
    if (this.resolveAssetForPlatform(manifest) && this.isPortableInstall()) return 'portable';
    if (this.isGitRepository()) return 'git';
    return 'manual';
  }

  // ---------------------------------------------------------------------------
  // 只读检查
  // ---------------------------------------------------------------------------

  /**
   * 检查更新（只读）。
   *
   * - `force: true` 时忽略「自动检查已关闭」与本地 ETag，强制重新拉取清单；
   * - 非 force 且 `autoCheckEnabled === false` 时直接短路；
   * - `304` 只刷新 `checkedAt`，绝不改动版本判定。
   */
  async checkForUpdate(options: { force?: boolean } = {}): Promise<UpdateCheckResult> {
    const force = options.force === true;
    if (!force && !this.autoCheckEnabled) {
      return {
        ok: true,
        skipped: 'disabled',
        state: this.getState(),
      };
    }
    if (this.checking) {
      return { ok: true, skipped: 'in_flight', state: this.getState() };
    }
    this.checking = true;
    this.phase = 'checking';
    this.message = '正在检查更新…';
    try {
      const persisted = this.readPersistedState();
      if (!isSafeUpdateUrl(this.updateManifestUrl, this.cloudApiBase)) {
        throw new UpdaterError(
          'UNSAFE_URL',
          '更新清单地址不在允许范围内：仅支持 https:// 或与已配置云端同源的地址',
        );
      }
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': `CardRadar-Client/${this.currentVersion}`,
      };
      if (!force && persisted.etag) headers['if-none-match'] = persisted.etag;

      const { response } = await this.fetchWithSafeRedirects(this.updateManifestUrl, {
        headers,
        timeoutMs: 20_000,
        maxRedirects: 3,
        // 清单检查：瞬时网络异常 + 临时 502/503/504 都短退避重试，避免一次抖动就报「检查更新失败」。
        retryTransientStatus: true,
      });

      const checkedAt = this.now().toISOString();
      if (response.status === 304 && headers['if-none-match']) {
        this.writePersistedState({ checkedAt, lastError: null });
        this.phase = 'idle';
        this.message = '已是最新版本';
        this.logger('[updater] 清单未变化（HTTP 304）');
        return { ok: true, notModified: true, state: this.getState() };
      }
      if (!response.ok) {
        throw new UpdaterError('DOWNLOAD_FAILED', `更新清单请求失败（HTTP ${response.status}）`);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new UpdaterError('INVALID_MANIFEST', '更新清单不是合法的 JSON');
      }
      const unwrapped = unwrapUpdateManifestPayload(payload);
      const manifest = unwrapped.manifest;
      const etag = response.headers.get('etag');
      if (!unwrapped.available || !manifest) {
        // 云端尚未发布任何客户端版本：正常「已是最新」，不是错误。
        this.writePersistedState({ etag: etag ?? persisted.etag, checkedAt, latest: null, lastError: null });
        this.phase = 'idle';
        this.progressPercent = null;
        this.message = '云端暂无可用发布';
        this.logger('[updater] 云端暂无可用客户端发布');
        return { ok: true, state: this.getState() };
      }
      this.writePersistedState({
        etag: etag ?? persisted.etag,
        checkedAt,
        latest: manifest,
        lastError: null,
      });
      const newer = isNewerVersion(manifest.version, this.currentVersion);
      this.phase = 'idle';
      this.progressPercent = null;
      this.message = newer ? `发现新版本 ${manifest.version}` : '已是最新版本';
      this.logger(`[updater] 检查完成：latest=${manifest.version}, current=${this.currentVersion}, newer=${newer}`);
      return { ok: true, state: this.getState() };
    } catch (error) {
      const updaterError = toUpdaterError(error, 'DOWNLOAD_FAILED');
      this.phase = 'error';
      this.message = updaterError.message;
      this.lastError = updaterError.message;
      this.writePersistedState({ lastError: updaterError.message, checkedAt: this.now().toISOString() });
      this.logger(`[updater] 检查失败：${updaterError.message}`);
      return { ok: false, state: this.getState(), error: updaterError };
    } finally {
      this.checking = false;
    }
  }

  /** 记住被用户忽略的版本；传 `null` 清除忽略标记。 */
  dismissVersion(version: string | null): ClientUpdateState {
    const normalized =
      typeof version === 'string' && version.trim()
        ? normalizeUpdateVersion(version.trim().slice(0, 40))
        : null;
    this.writePersistedState({ dismissedVersion: normalized });
    this.logger(`[updater] 已忽略版本：${normalized ?? '（清除）'}`);
    return this.getState();
  }

  // ---------------------------------------------------------------------------
  // 一键更新
  // ---------------------------------------------------------------------------

  /**
   * 应用更新（只能由用户点击触发）。
   *
   * @param options.confirmedByUser 必须显式为 `true`：引擎拒绝被任何自动流程静默调用。
   * @param options.restart 应用成功后是否请求重启（异步触发注入的 `onRestart`）。
   */
  async applyUpdate(options: { confirmedByUser?: boolean; restart?: boolean } = {}): Promise<UpdateActionResult> {
    if (options.confirmedByUser !== true) {
      const mode = this.detectMode();
      return {
        ok: false,
        mode,
        version: null,
        message: '必须由用户在工作台点击「立即更新」后才能执行更新，拒绝静默自动更新',
        error: {
          code: 'USER_CONFIRMATION_REQUIRED',
          message: '必须由用户在工作台点击「立即更新」后才能执行更新，拒绝静默自动更新',
        },
      };
    }
    if (this.applying) {
      return {
        ok: false,
        mode: this.detectMode(),
        version: null,
        message: '更新正在进行中，请稍后再试',
        error: { code: 'STATE_INVALID', message: '更新正在进行中，请稍后再试' },
      };
    }
    const persisted = this.readPersistedState();
    const manifest = persisted.latest;
    if (!manifest) {
      return {
        ok: false,
        mode: this.detectMode(null),
        version: null,
        message: '尚未检查到可用更新，请先点击「检查更新」',
        error: { code: 'UPDATE_NOT_AVAILABLE', message: '尚未检查到可用更新，请先点击「检查更新」' },
      };
    }
    if (!isNewerVersion(manifest.version, this.currentVersion)) {
      return {
        ok: false,
        mode: this.detectMode(manifest),
        version: null,
        message: `当前已是最新版本（${this.currentVersion}）`,
        error: { code: 'UPDATE_NOT_AVAILABLE', message: `当前已是最新版本（${this.currentVersion}）` },
      };
    }

    this.applying = true;
    this.progressPercent = 0;
    this.message = '准备更新…';
    try {
      const mode = this.detectMode(manifest);
      if (mode === 'portable') {
        const result = await this.applyPortableUpdate(manifest);
        if (result.ok && options.restart) this.scheduleRestart();
        return result;
      }
      if (mode === 'git') {
        const result = await this.applyGitUpdate(manifest);
        if (result.ok && options.restart) this.scheduleRestart();
        return result;
      }
      const message =
        '当前安装方式不支持一键更新（未检测到便携包或 Git 工作副本）。' +
        `请打开发布页手动下载：${manifest.releaseUrl}`;
      this.phase = 'idle';
      this.progressPercent = null;
      this.message = message;
      return {
        ok: false,
        mode: 'manual',
        version: null,
        message,
        error: { code: 'MANUAL_UPDATE_REQUIRED', message },
      };
    } catch (error) {
      const updaterError = toUpdaterError(error, 'UPDATE_NOT_AVAILABLE');
      this.phase = 'error';
      this.progressPercent = null;
      this.message = updaterError.message;
      this.lastError = updaterError.message;
      this.writePersistedState({ lastError: updaterError.message });
      this.logger(`[updater] 更新失败：${updaterError.message}`);
      return {
        ok: false,
        mode: this.detectMode(manifest),
        version: null,
        message: updaterError.message,
        error: updaterError,
      };
    } finally {
      this.applying = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 便携版更新
  // ---------------------------------------------------------------------------

  private async applyPortableUpdate(manifest: ClientReleaseManifest): Promise<UpdateActionResult> {
    const asset = this.resolveAssetForPlatform(manifest);
    if (!asset) {
      const message = `当前平台没有可用的便携包（${this.platform}-${this.arch}）`;
      this.phase = 'idle';
      this.message = message;
      return {
        ok: false,
        mode: 'portable',
        version: null,
        message,
        error: { code: 'MANUAL_UPDATE_REQUIRED', message },
      };
    }
    if (asset.size > MAX_UPDATE_BYTES) {
      throw new UpdaterError(
        'DOWNLOAD_TOO_LARGE',
        `便携包体积 ${asset.size} 字节超过 80MB 安全上限，已拒绝下载`,
      );
    }

    this.phase = 'downloading';
    this.progressPercent = 5;
    this.message = '正在从镜像 / GitHub 下载便携包…';
    const downloaded = await this.downloadAsset(asset);

    this.phase = 'verifying';
    this.progressPercent = 60;
    this.message = '正在校验 SHA-256 并解压…';
    fs.mkdirSync(this.releasesDir, { recursive: true, mode: 0o700 });
    const staging = path.join(this.releasesDir, `.staging-${manifest.version}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      extractPortableArchive(downloaded.filePath, asset.filename, staging);
      const entry = resolveEntryFile(staging, this.entryCandidates);
      if (!entry) {
        throw new UpdaterError(
          'ENTRY_MISSING',
          `便携包解压后未找到启动入口（期望 ${this.entryCandidates.slice(0, 3).join(' / ')} 之一）`,
        );
      }
      const target = path.join(this.releasesDir, manifest.version);
      rmQuiet(target);
      fs.renameSync(staging, target);
      const finalEntry = path.join(target, entry);
      if (!fs.existsSync(finalEntry)) {
        throw new UpdaterError('ENTRY_MISSING', `便携包入口文件缺失：${entry}`);
      }

      const pointerBefore = this.readPointer();
      let previousVersion: string | null = pointerBefore?.version ?? this.currentVersion;
      // 与目标版本相同时无法形成回滚点（避免 rename 覆盖掉唯一的旧副本）。
      if (normalizeUpdateVersion(previousVersion) === normalizeUpdateVersion(manifest.version)) {
        previousVersion = pointerBefore?.previousVersion ?? null;
      }
      const baseVersion = this.resolveBaseVersion();
      const baseEntry = this.resolveBaseEntry();
      if (previousVersion && !this.hasReleaseEntry(previousVersion)) {
        // 首次从基础安装目录（/opt/cardradar-client、便携发行目录）升级时，快照会跳过
        // node_modules，是个残缺副本；基础安装仍完整驻留磁盘，直接走零拷贝回滚即可。
        const baseInstallStaysOnDisk =
          baseEntry !== null &&
          !this.isInsideReleasesDir(baseEntry) &&
          normalizeUpdateVersion(previousVersion) === normalizeUpdateVersion(baseVersion) &&
          this.baseInstallHasNodeModules();
        if (!baseInstallStaysOnDisk) {
          // 多代热更：把上一代暂存版本快照到 releases/<旧版本>，保证「秒回滚」真的可用。
          this.snapshotCurrentInstall(previousVersion);
        } else {
          this.logger(
            `[updater] 基础安装目录仍完整（${baseEntry}），跳过 ${previousVersion} 的本地快照，回滚走零拷贝`,
          );
        }
      }
      this.phase = 'applying';
      this.progressPercent = 85;
      this.message = '正在切换新版本…';
      this.writePointer({
        version: manifest.version,
        previousVersion,
        entry,
        mode: 'portable',
        appliedAt: this.now().toISOString(),
        baseVersion,
        baseEntry,
      });
      this.writePersistedState({
        previousVersion,
        mode: 'portable',
        lastError: null,
        dismissedVersion: null,
      });
      this.phase = 'ready_restart';
      this.progressPercent = 100;
      this.message = `已下载并校验新版本 ${manifest.version}${downloaded.usedMirror ? '（镜像加速）' : ''}，重启后生效`;
      this.logger(`[updater] 便携版更新就绪：${previousVersion} -> ${manifest.version}`);
      return {
        ok: true,
        mode: 'portable',
        version: manifest.version,
        message: this.message,
        requiresRestart: true,
      };
    } finally {
      rmQuiet(staging);
      rmQuiet(downloaded.filePath);
    }
  }

  /** 指定版本在本地是否已有可用副本（目录存在且入口文件在）。 */
  private hasReleaseEntry(version: string): boolean {
    try {
      const dir = path.join(this.releasesDir, version);
      if (!fs.existsSync(dir)) return false;
      return resolveEntryFile(dir, this.entryCandidates) !== null;
    } catch {
      return false;
    }
  }

  /**
   * 首次升级时把当前安装目录快照到 `releases/<旧版本>/`，让「秒回滚」对第一次更新同样可用。
   *
   * 只读当前安装目录（绝不写用户数据），跳过 `node_modules` / `.git` 等大目录，超过体积上限
   * 则放弃快照（回滚时会给出清晰的中文原因）。
   */
  private snapshotCurrentInstall(version: string): boolean {
    const target = path.join(this.releasesDir, version);
    if (path.resolve(target) === path.resolve(this.appRoot)) return this.hasReleaseEntry(version);
    if (this.hasReleaseEntry(version)) return true;
    if (!resolveEntryFile(this.appRoot, this.entryCandidates)) return false;

    // runtime 是 ~90MB 的内嵌 Node：绝不复制进回滚快照。
    const excluded = new Set([
      'node_modules',
      '.git',
      '.pnpm-store',
      'coverage',
      'logs',
      'updates',
      'runtime',
    ]);
    const maxBytes = 150 * 1024 * 1024;
    let total = 0;
    const measure = (dir: string): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const item of entries) {
        if (excluded.has(item.name)) continue;
        const absolute = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!measure(absolute)) return false;
          continue;
        }
        if (!item.isFile()) continue;
        try {
          total += fs.statSync(absolute).size;
        } catch {
          continue;
        }
        if (total > maxBytes) return false;
      }
      return true;
    };
    if (!measure(this.appRoot)) {
      this.logger(`[updater] 当前安装目录超过快照上限，跳过 ${version} 的本地回滚快照`);
      return false;
    }
    try {
      fs.mkdirSync(this.releasesDir, { recursive: true, mode: 0o700 });
      rmQuiet(target);
      fs.cpSync(this.appRoot, target, {
        recursive: true,
        filter: (src) => !excluded.has(path.basename(src)),
      });
      return this.hasReleaseEntry(version);
    } catch (error) {
      this.logger(
        `[updater] 回滚快照失败（不影响更新）：${error instanceof Error ? error.message : String(error)}`,
      );
      rmQuiet(target);
      return false;
    }
  }

  /**
   * 基础安装版本：启动引导拉起的进程会带 `CARDRADAR_BASE_VERSION`（系统包 / 便携发行版），
   * 否则当前运行版本就是基础安装版本。
   */
  private resolveBaseVersion(): string {
    const fromEnv = (process.env.CARDRADAR_BASE_VERSION ?? '').trim();
    if (fromEnv && parseSemver(fromEnv)) return normalizeUpdateVersion(fromEnv);
    return normalizeUpdateVersion(this.currentVersion);
  }

  /** 基础安装入口：优先启动引导传入的绝对路径，否则取当前安装目录里的入口文件。 */
  private resolveBaseEntry(): string | null {
    const fromEnv = this.resolveBaseEntryPath(process.env.CARDRADAR_BASE_ENTRY);
    if (fromEnv) return fromEnv;
    try {
      const relative = resolveEntryFile(this.appRoot, this.entryCandidates);
      return relative ? path.resolve(this.appRoot, relative) : null;
    } catch {
      return null;
    }
  }

  /**
   * 下载便携包：镜像优先、失败自动回退 GitHub Releases。
   *
   * 安全约束：逐跳校验 `https` / 同源白名单（防 SSRF、防重定向绕过）、限制 80MB、
   * 流式计算 SHA-256，摘要不符立即删除临时文件并中断。
   */
  private async downloadAsset(asset: ClientReleaseAsset): Promise<{ filePath: string; usedMirror: boolean }> {
    const candidates: Array<{ url: string; mirror: boolean }> = [];
    if (asset.mirrorUrl) candidates.push({ url: asset.mirrorUrl, mirror: true });
    candidates.push({ url: asset.url, mirror: false });

    const safeCandidates = candidates.filter((entry) => isSafeUpdateUrl(entry.url, this.cloudApiBase));
    if (safeCandidates.length === 0) {
      throw new UpdaterError(
        'UNSAFE_URL',
        `下载地址不在允许范围内已拒绝（防 SSRF，仅允许 https:// 或与云端同源）：${candidates
          .map((entry) => entry.url)
          .join(' , ')}`,
      );
    }

    let lastError: unknown = null;
    for (const candidate of safeCandidates) {
      try {
        if (candidate.mirror) this.logger(`[updater] 尝试国内镜像：${candidate.url}`);
        return await this.downloadFrom(asset, candidate.url, candidate.mirror);
      } catch (error) {
        lastError = error;
        const reason = error instanceof Error ? error.message : String(error);
        this.logger(`[updater] 下载失败（${candidate.mirror ? '镜像' : 'GitHub'}）：${reason}`);
        if (error instanceof UpdaterError && error.code === 'UNSAFE_URL') throw error;
        this.message = `下载失败，正在回退${candidate.mirror ? ' GitHub Releases' : ''}…`;
      }
    }
    const normalized = toUpdaterError(lastError, 'DOWNLOAD_FAILED');
    throw new UpdaterError(normalized.code, normalized.message);
  }

  private async downloadFrom(
    asset: ClientReleaseAsset,
    url: string,
    usedMirror: boolean,
  ): Promise<{ filePath: string; usedMirror: boolean }> {
    fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(this.tmpDir, `${asset.filename}.${crypto.randomBytes(4).toString('hex')}.part`);
    const { response } = await this.fetchWithSafeRedirects(url, {
      headers: {
        accept: 'application/octet-stream',
        'user-agent': `CardRadar-Client/${this.currentVersion}`,
      },
      timeoutMs: 120_000,
      maxRedirects: 4,
      // 网络异常仍会自动重试；5xx 不在原地重试，交给上层「镜像 → GitHub」回退链。
      retryTransientStatus: false,
    });
    if (!response.ok) {
      throw new UpdaterError('DOWNLOAD_FAILED', `下载失败（HTTP ${response.status}）`);
    }
    const declaredLength = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPDATE_BYTES) {
      throw new UpdaterError(
        'DOWNLOAD_TOO_LARGE',
        `便携包 ${declaredLength} 字节超过 80MB 安全上限，已中断下载`,
      );
    }

    const hash = crypto.createHash('sha256');
    let total = 0;
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      const body = response.body as unknown as AsyncIterable<Uint8Array> | null;
      if (body) {
        for await (const chunk of body) {
          const buffer = Buffer.from(chunk);
          total += buffer.length;
          if (total > MAX_UPDATE_BYTES) {
            throw new UpdaterError('DOWNLOAD_TOO_LARGE', '便携包超过 80MB 安全上限，已中断下载');
          }
          hash.update(buffer);
          fs.writeSync(fd, buffer);
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        total = buffer.length;
        if (total > MAX_UPDATE_BYTES) {
          throw new UpdaterError('DOWNLOAD_TOO_LARGE', '便携包超过 80MB 安全上限，已中断下载');
        }
        hash.update(buffer);
        fs.writeSync(fd, buffer);
      }
    } catch (error) {
      fs.closeSync(fd);
      rmQuiet(tmpPath);
      throw error;
    }
    fs.closeSync(fd);

    const digest = hash.digest('hex');
    const expected = asset.sha256.toLowerCase();
    if (digest !== expected) {
      rmQuiet(tmpPath);
      throw new UpdaterError(
        'HASH_MISMATCH',
        `SHA-256 校验失败，已删除临时包并中断更新（期望 ${expected.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…）`,
      );
    }
    if (total === 0) {
      rmQuiet(tmpPath);
      throw new UpdaterError('DOWNLOAD_FAILED', '下载到的便携包为空');
    }
    if (asset.size > 0 && total !== asset.size) {
      rmQuiet(tmpPath);
      throw new UpdaterError(
        'HASH_MISMATCH',
        `便携包大小与清单不一致（清单 ${asset.size} 字节，实际 ${total} 字节）`,
      );
    }
    this.logger(`[updater] 下载完成：${total} 字节，SHA-256 校验通过`);
    return { filePath: tmpPath, usedMirror };
  }

  /** 手动跟随重定向：每一跳都重新做白名单校验，杜绝「公开地址跳到内网」。 */
  private async fetchWithSafeRedirects(
    url: string,
    options: {
      headers: Record<string, string>;
      timeoutMs: number;
      maxRedirects: number;
      /**
       * 是否对临时 502/503/504 原地重试。清单检查开启；下载关闭（下载已有
       * 镜像 → GitHub 的回退链，原地重试会把失败等待放大三倍）。
       */
      retryTransientStatus?: boolean;
      /** 覆盖重试节奏（毫秒，长度 = 最多尝试次数）；默认 `UPDATE_RETRY_DELAYS_MS`。 */
      retryDelaysMs?: readonly number[];
    },
  ): Promise<{ response: Response; finalUrl: string }> {
    let current = url;
    for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
      if (!isSafeUpdateUrl(current, this.cloudApiBase)) {
        throw new UpdaterError('UNSAFE_URL', `重定向目标不在允许范围内：${current}`);
      }
      const delays = options.retryDelaysMs ?? UPDATE_RETRY_DELAYS_MS;
      const attempts = Math.max(1, delays.length);
      let response: Response | null = null;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await waitMs(delays[attempt] ?? 0);
        try {
          const attemptResponse = (await this.fetchImpl(current, {
            method: 'GET',
            headers: options.headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(options.timeoutMs),
          })) as unknown as Response;
          if (
            options.retryTransientStatus === true &&
            isTransientStatus(attemptResponse.status) &&
            attempt < attempts - 1
          ) {
            lastError = new UpdaterError(
              'DOWNLOAD_FAILED',
              `云端暂时不可用（HTTP ${attemptResponse.status}）`,
            );
            try {
              await (
                attemptResponse as unknown as { body?: { cancel?: () => Promise<void> } }
              ).body?.cancel?.();
            } catch {
              // 取消响应体失败不影响重试。
            }
            continue;
          }
          response = attemptResponse;
          break;
        } catch (error) {
          lastError = error;
          if (attempt === attempts - 1 || !isTransientNetworkFailure(error)) {
            throw new UpdaterError(
              'DOWNLOAD_FAILED',
              `更新请求失败：${describeNetworkFailure(error)}。如开启代理或网络波动请稍后重试`,
            );
          }
        }
      }
      if (!response) {
        throw new UpdaterError(
          'DOWNLOAD_FAILED',
          `更新请求失败：${describeNetworkFailure(lastError)}。如开启代理或网络波动请稍后重试`,
        );
      }
      // 只有 301/302/303/307/308 是重定向；304 Not Modified 必须原样交给上层判断。
      if (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308) {
        const location = response.headers.get('location');
        if (!location) {
          throw new UpdaterError('DOWNLOAD_FAILED', `HTTP ${response.status} 重定向缺少 Location`);
        }
        const next = new URL(location, current).toString();
        if (!isSafeUpdateUrl(next, this.cloudApiBase)) {
          throw new UpdaterError('UNSAFE_URL', `重定向目标不在允许范围内：${next}`);
        }
        current = next;
        continue;
      }
      return { response, finalUrl: current };
    }
    throw new UpdaterError('DOWNLOAD_FAILED', '重定向次数过多，已中断请求');
  }

  // ---------------------------------------------------------------------------
  // Git 工作副本更新
  // ---------------------------------------------------------------------------

  private async runGit(args: string[], timeoutMs = 300_000): Promise<string> {
    const result = await this.execFileImpl('git', args, { cwd: this.appRoot, timeoutMs });
    return result.stdout ?? '';
  }

  private async runPnpm(args: string[], timeoutMs = 900_000): Promise<string> {
    const binary = this.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    // P1-9：pnpm 生命周期脚本属于第三方代码，绝不能把本机重启 API Token 传给子进程。
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CARDRADAR_RESTART_TOKEN;
    const result = await this.execFileImpl(binary, args, { cwd: this.appRoot, timeoutMs, env });
    return result.stdout ?? '';
  }

  /** 读取 Git 构建产物版本（优先 apps/desktop/package.json）。 */
  private readBuiltVersion(): string | null {
    const candidates = [
      path.join(this.appRoot, 'apps', 'desktop', 'package.json'),
      path.join(this.appRoot, 'package.json'),
    ];
    for (const candidate of candidates) {
      const version = readPackageVersion(candidate);
      if (version) return version;
    }
    return null;
  }

  private async applyGitUpdate(manifest: ClientReleaseManifest): Promise<UpdateActionResult> {
    if (!this.isGitRepository()) {
      throw new UpdaterError('GIT_NOT_REPOSITORY', `安装目录不是 Git 工作副本：${this.appRoot}`);
    }
    let previousRef: string | null = null;
    let rolledBack = false;
    try {
      const status = (await this.runGit(['status', '--porcelain'], 60_000)).trim();
      if (status) {
        throw new UpdaterError(
          'GIT_DIRTY_WORKTREE',
          '当前 Git 工作区有未提交的本地改动，为避免覆盖你的修改已拒绝更新。' +
            '请先 git stash 或提交后再试。',
        );
      }
      previousRef = (await this.runGit(['rev-parse', 'HEAD'], 60_000)).trim();
      if (!/^[0-9a-f]{7,40}$/i.test(previousRef)) {
        throw new UpdaterError('GIT_UPDATE_FAILED', '无法读取当前 Git 提交（git rev-parse HEAD 失败）');
      }
      // 先落盘回滚指针：即使更新中途进程崩溃 / 断电，也能 `rollback()` 回到原提交。
      this.writePersistedState({ previousRef, mode: 'git', lastError: null });

      this.phase = 'applying';
      this.progressPercent = 20;
      this.message = `正在拉取 ${manifest.tag}…`;
      await this.runGit(['fetch', '--tags', 'origin'], 600_000);

      const tag = manifest.tag;
      let checkoutOk = false;
      try {
        await this.runGit(['checkout', '--force', tag], 120_000);
        checkoutOk = true;
      } catch {
        // 远端只存在分支 / 未打本地 tag 时，退一步用远端引用快进验证。
        try {
          await this.runGit(['checkout', '--force', '--detach', `origin/${tag}`], 120_000);
          checkoutOk = true;
        } catch (error) {
          throw new UpdaterError(
            'GIT_UPDATE_FAILED',
            `切换到 ${tag} 失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!checkoutOk) throw new UpdaterError('GIT_UPDATE_FAILED', `切换到 ${tag} 失败`);

      this.progressPercent = 50;
      this.message = '正在安装依赖（pnpm install --prefer-offline）…';
      await this.runPnpm(['install', '--prefer-offline']);

      this.progressPercent = 75;
      this.message = '正在构建新版本（pnpm build）…';
      await this.runPnpm(['build']);

      this.phase = 'verifying';
      this.progressPercent = 90;
      const built = this.readBuiltVersion();
      if (!built) {
        throw new UpdaterError('GIT_UPDATE_FAILED', '构建完成后未找到版本信息，无法确认新版本');
      }
      if (normalizeUpdateVersion(built) !== normalizeUpdateVersion(manifest.version)) {
        throw new UpdaterError(
          'GIT_UPDATE_FAILED',
          `构建产物版本不符（期望 ${manifest.version}，实际 ${built}）`,
        );
      }

      this.writePersistedState({ previousRef, mode: 'git', previousVersion: this.currentVersion, lastError: null });
      this.phase = 'ready_restart';
      this.progressPercent = 100;
      this.message = `Git 工作副本已更新到 ${manifest.version}，重启后生效`;
      this.logger(`[updater] Git 更新成功：${previousRef.slice(0, 8)} -> ${manifest.tag}`);
      return {
        ok: true,
        mode: 'git',
        version: manifest.version,
        message: this.message,
        requiresRestart: true,
      };
    } catch (error) {
      const updaterError = toUpdaterError(error, 'GIT_UPDATE_FAILED');
      this.phase = 'error';
      this.progressPercent = null;
      if (previousRef) {
        rolledBack = await this.rollbackGitRef(previousRef);
      }
      const message = rolledBack
        ? `更新失败：${updaterError.message}。已自动回滚到原提交 ${previousRef?.slice(0, 8) ?? ''}`
        : `更新失败：${updaterError.message}${previousRef ? '（自动回滚未完成，请手动 git reset --hard ' + previousRef.slice(0, 8) + '）' : ''}`;
      this.message = message;
      this.lastError = message;
      this.writePersistedState({ lastError: message });
      this.logger(`[updater] ${message}`);
      return {
        ok: false,
        mode: 'git',
        version: null,
        message,
        rolledBack,
        error: { code: updaterError.code, message },
      };
    }
  }

  /** 自动回滚：`git reset --hard <ref>` 后尽力重建旧产物（重建失败不掩盖回滚本身）。 */
  private async rollbackGitRef(ref: string): Promise<boolean> {
    try {
      await this.runGit(['reset', '--hard', ref], 120_000);
    } catch (error) {
      this.logger(`[updater] 回滚 git reset --hard 失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    try {
      await this.runPnpm(['install', '--prefer-offline']);
      await this.runPnpm(['build']);
    } catch (error) {
      this.logger(`[updater] 回滚后重建失败（可手动 pnpm install && pnpm build）：${String(error)}`);
    }
    this.phase = 'idle';
    this.progressPercent = null;
    return true;
  }

  // ---------------------------------------------------------------------------
  // 回滚
  // ---------------------------------------------------------------------------

  /** 回滚到上一个版本：便携版切回 `previousVersion`，Git 版回到 `previousRef` 并重新构建。 */
  async rollback(): Promise<UpdateActionResult> {
    if (this.applying) {
      return {
        ok: false,
        mode: this.detectMode(),
        version: null,
        message: '更新正在进行中，无法回滚',
        error: { code: 'STATE_INVALID', message: '更新正在进行中，无法回滚' },
      };
    }
    this.applying = true;
    try {
      const persisted = this.readPersistedState();
      const pointer = this.readPointer();
      const portableTarget = pointer?.previousVersion ?? null;
      if (pointer?.mode === 'portable' && portableTarget) {
        const targetDir = path.join(this.releasesDir, portableTarget);
        let entry: string | null = null;
        try {
          entry = resolveEntryFile(targetDir, this.entryCandidates);
        } catch {
          entry = null;
        }
        if (!entry) {
          // 零拷贝回滚：首次从只读系统安装目录 / 便携发行目录升级时本地没有快照，
          // 只要基础安装版本匹配且基础入口仍然存在，移除指针即可回到基础安装目录。
          const baseVersionMatches =
            pointer.baseVersion != null &&
            normalizeUpdateVersion(pointer.baseVersion) === normalizeUpdateVersion(portableTarget);
          const baseEntryPath =
            !fs.existsSync(targetDir) && baseVersionMatches
              ? this.resolveBaseEntryPath(pointer.baseEntry)
              : null;
          if (baseEntryPath) {
            try {
              fs.rmSync(this.pointerPath, { force: true });
            } catch (error) {
              throw new UpdaterError(
                'ROLLBACK_UNAVAILABLE',
                `移除热更新指针失败，无法回滚到基础安装：${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            this.writePersistedState({ previousVersion: null, mode: 'portable', lastError: null });
            this.phase = 'ready_restart';
            this.progressPercent = 100;
            this.message = `已回滚到基础安装版本 ${portableTarget}，重启后生效`;
            this.logger(`[updater] 便携版零拷贝回滚：${pointer.version} -> 基础安装 ${portableTarget}`);
            return {
              ok: true,
              mode: 'portable',
              version: portableTarget,
              message: this.message,
              requiresRestart: true,
              rolledBack: true,
            };
          }
          throw new UpdaterError(
            'ROLLBACK_UNAVAILABLE',
            `上一个版本 ${portableTarget} 的本地副本不完整，无法秒回滚；请重新检查更新`,
          );
        }
        const current = pointer.version;
        this.writePointer({
          version: portableTarget,
          previousVersion: current,
          entry,
          mode: 'portable',
          appliedAt: this.now().toISOString(),
          baseVersion: pointer.baseVersion ?? null,
          baseEntry: pointer.baseEntry ?? null,
        });
        this.writePersistedState({ previousVersion: current, mode: 'portable', lastError: null });
        this.phase = 'ready_restart';
        this.progressPercent = 100;
        this.message = `已回滚到 ${portableTarget}，重启后生效`;
        this.logger(`[updater] 便携版回滚：${current} -> ${portableTarget}`);
        return {
          ok: true,
          mode: 'portable',
          version: portableTarget,
          message: this.message,
          requiresRestart: true,
          rolledBack: true,
        };
      }

      if (this.isGitRepository() && persisted.previousRef) {
        this.phase = 'applying';
        this.progressPercent = 30;
        this.message = `正在回滚到 ${persisted.previousRef.slice(0, 8)}…`;
        const ok = await this.rollbackGitRef(persisted.previousRef);
        if (!ok) {
          throw new UpdaterError('ROLLBACK_UNAVAILABLE', 'Git 回滚失败：git reset --hard 未成功');
        }
        this.writePersistedState({ previousVersion: this.currentVersion, lastError: null });
        this.phase = 'ready_restart';
        this.progressPercent = 100;
        this.message = `已回滚到 ${persisted.previousRef.slice(0, 8)} 并重新构建，重启后生效`;
        this.logger(`[updater] Git 回滚完成：${persisted.previousRef.slice(0, 8)}`);
        return {
          ok: true,
          mode: 'git',
          version: null,
          message: this.message,
          requiresRestart: true,
          rolledBack: true,
        };
      }

      const message = '没有可用的回滚点（尚未通过一键更新安装过新版本）';
      this.message = message;
      return {
        ok: false,
        mode: this.detectMode(),
        version: null,
        message,
        error: { code: 'ROLLBACK_UNAVAILABLE', message },
      };
    } catch (error) {
      const updaterError = toUpdaterError(error, 'ROLLBACK_UNAVAILABLE');
      this.phase = 'error';
      this.progressPercent = null;
      this.message = updaterError.message;
      this.writePersistedState({ lastError: updaterError.message });
      this.logger(`[updater] 回滚失败：${updaterError.message}`);
      return {
        ok: false,
        mode: this.detectMode(),
        version: null,
        message: updaterError.message,
        error: updaterError,
      };
    } finally {
      this.applying = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 重启 / 后台检查
  // ---------------------------------------------------------------------------

  /** 触发注入的重启回调（只触发一次，避免重复拉起新进程）。 */
  requestRestart(): void {
    if (this.restartScheduled) return;
    this.restartScheduled = true;
    this.phase = 'restarting';
    const callback = this.onRestart;
    if (!callback) return;
    try {
      const result = callback();
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch((error) => {
          this.logger(`[updater] 重启回调失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } catch (error) {
      this.logger(`[updater] 重启回调失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private scheduleRestart(): void {
    const timer = setTimeout(() => this.requestRestart(), 0);
    (timer as { unref?: () => void }).unref?.();
  }

  /** 后台定时检查：首检 5s 后开始，之后按间隔轮询；定时器全部 `.unref()`。 */
  startBackgroundChecks(intervalMs: number = DEFAULT_CHECK_INTERVAL_MS): void {
    this.stopBackgroundChecks();
    const interval = Math.max(1000, Math.floor(intervalMs));
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      void this.runBackgroundCheck();
      this.intervalTimer = setInterval(() => {
        void this.runBackgroundCheck();
      }, interval);
      (this.intervalTimer as { unref?: () => void }).unref?.();
    }, this.initialCheckDelayMs);
    (this.firstTimer as { unref?: () => void }).unref?.();
  }

  stopBackgroundChecks(): void {
    if (this.firstTimer) {
      clearTimeout(this.firstTimer);
      this.firstTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  get backgroundChecksRunning(): boolean {
    return this.firstTimer !== null || this.intervalTimer !== null;
  }

  private async runBackgroundCheck(): Promise<void> {
    if (this.checking || this.applying) return;
    try {
      await this.checkForUpdate({ force: false });
    } catch (error) {
      this.logger(`[updater] 后台检查失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function defaultExecFile(
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 300_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: options.env ?? process.env,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

/** 按文件魔数选择解压实现（zip / tar.gz），未知格式明确报错。 */
function extractPortableArchive(archivePath: string, filename: string, targetDir: string): void {
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(archivePath);
  } catch (error) {
    throw new UpdaterError(
      'EXTRACT_FAILED',
      `读取便携包失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === ZIP_LOCAL_SIG;
  const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  if (isZip) {
    extractZip(buffer, targetDir);
    return;
  }
  if (isGzip) {
    extractTarGz(buffer, targetDir);
    return;
  }
  throw new UpdaterError(
    'EXTRACT_FAILED',
    `不支持的便携包格式：${filename}（仅支持 .zip 或 .tar.gz）`,
  );
}

function toUpdaterError(error: unknown, fallback: UpdateErrorCode): UpdateError {
  if (error instanceof UpdaterError) return { code: error.code, message: error.message };
  if (error instanceof Error) {
    return { code: fallback, message: error.message || '更新失败' };
  }
  return { code: fallback, message: String(error ?? '更新失败') };
}
