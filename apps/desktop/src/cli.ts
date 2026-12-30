#!/usr/bin/env node
/**
 * CardRadar 本地桌面端启动入口（Windows / Linux 通用）。
 *
 * 用法：
 *   pnpm desktop [--port=18787] [--cloud=https://cardradar.cc] [--data-dir=~/.cardradar] [--sync] [--open]
 *   pnpm desktop --open          # 优先用本机 Chrome / Edge 以独立应用窗口打开工作台
 *   pnpm desktop --open --browser  # 强制用系统默认浏览器的普通标签页打开
 *   pnpm desktop [--update-url=<url>] [--no-update-check]
 *   pnpm desktop [--no-staged-release]
 *   pnpm desktop --port 18787 --cloud https://cardradar.cc --data-dir ~/.cardradar --sync
 *   pnpm desktop --help
 *   pnpm desktop --version
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { type SnapshotImportResult } from '@cardradar/local-db';
import { isNewerVersion, parseSemver } from '@cardradar/shared';
import { forceKillDesktopBrowsers } from './pdd-browser-adapter.js';
import {
  createDesktopRuntime,
  normalizeCloudApiBase,
} from './sidecar.js';

// Node 22+ 通过 NODE_USE_ENV_PROXY 读取系统 HTTP(S)_PROXY；必须在首次网络请求前设置，
// 这样 Windows / Linux 都不需要 POSIX 风格的 `VAR=1 command` 前缀。
process.env.NODE_USE_ENV_PROXY ||= '1';

type ParsedArgs = Record<string, string | boolean>;

/** 同时支持 `--key=value` 与 `--key value` 两种写法。 */
function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (!arg.startsWith('--')) {
      args[arg] = true;
      continue;
    }
    const equalsAt = arg.indexOf('=');
    if (equalsAt !== -1) {
      args[arg.slice(2, equalsAt)] = arg.slice(equalsAt + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function readVersion(): string {
  try {
    const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

// ---------------------------------------------------------------------------
// 运行态文件（runtime.json）：单实例唤醒与跨版本平滑接管的事实来源
// ---------------------------------------------------------------------------

/**
 * 后台实例的运行态快照。
 *
 * 只落在 `<dataDir>/runtime.json`（0600），含本机一次性 Bearer Token；
 * 新进程据此唤醒同版本窗口，或请求旧版本优雅退出后再接管。
 */
export interface RuntimeState {
  pid: number;
  port: number;
  version: string;
  authToken: string;
  workbenchUrl: string;
  startedAt: string;
}

/** `<dataDir>/runtime.json` 的绝对路径。 */
export function runtimeStatePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'runtime.json');
}

function isRuntimeStateRecord(value: unknown): value is RuntimeState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.pid === 'number' &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    typeof record.port === 'number' &&
    Number.isInteger(record.port) &&
    record.port > 0 &&
    record.port <= 65_535 &&
    typeof record.version === 'string' &&
    record.version.trim() !== '' &&
    typeof record.authToken === 'string' &&
    record.authToken.trim() !== '' &&
    typeof record.workbenchUrl === 'string' &&
    record.workbenchUrl.trim() !== '' &&
    typeof record.startedAt === 'string' &&
    record.startedAt.trim() !== ''
  );
}

/**
 * 读取运行态文件。
 *
 * 文件缺失、JSON 损坏或字段不全一律返回 `null`（绝不抛错），
 * 这样每次启动都能安全地继续做单实例协商。
 */
export function readRuntimeState(dataDir: string): RuntimeState | null {
  try {
    const raw = fs.readFileSync(runtimeStatePath(dataDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRuntimeStateRecord(parsed)) return null;
    return {
      pid: parsed.pid,
      port: parsed.port,
      version: parsed.version,
      authToken: parsed.authToken,
      workbenchUrl: parsed.workbenchUrl,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

/** 原子写入运行态文件：目录 0700，临时文件 chmod 0600 后 rename。 */
export function writeRuntimeState(dataDir: string, state: RuntimeState): void {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows 上 chmod 语义有限；在 POSIX 平台确保数据目录始终为 0700。
  }
  const filePath = path.join(dir, 'runtime.json');
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 同上：Windows 无法精确表达 POSIX 权限位。
  }
  fs.renameSync(tmp, filePath);
}

/**
 * 删除运行态文件，但**仅当**文件内 pid === `expectedPid`。
 *
 * 避免旧进程退出时误删刚接管的新实例写下的 runtime.json。
 */
export function removeRuntimeState(dataDir: string, expectedPid: number): void {
  const state = readRuntimeState(dataDir);
  if (!state || state.pid !== expectedPid) return;
  try {
    fs.rmSync(runtimeStatePath(dataDir), { force: true });
  } catch {
    // 删除失败不影响关停流程：下一次启动会按过期运行态清理。
  }
}

/** `<dataDir>/last-error.log` 的绝对路径（Terminal=false 桌面快捷方式看不到 stderr）。 */
export function desktopErrorLogPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'last-error.log');
}

/** 脱敏：本机 Token 与 Bearer 凭证绝不落进日志。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/#token=[^\s"'&]+/gi, '#token=[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
}

/** 把致命错误追加到 `<dataDir>/last-error.log`（0600）；本身绝不抛错。 */
export function appendDesktopErrorLog(dataDir: string, message: string): void {
  try {
    const dir = path.resolve(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = desktopErrorLogPath(dir);
    fs.appendFileSync(filePath, `[${new Date().toISOString()}] ${redactSecrets(message).trim()}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows 上 chmod 语义有限。
    }
  } catch {
    // 日志写入失败绝不影响主流程。
  }
}

/**
 * 重启令牌环境变量。
 *
 * 一键更新后 CLI 会优雅关停旧进程再拉起新版本；沿用同一个 Token 才能让已经打开的
 * 工作台页面（Token 只存在 URL fragment 里）自动重连，不必让用户重新扫码输入。
 */
const RESTART_TOKEN_ENV = 'CARDRADAR_RESTART_TOKEN';
/** 只接受「随机十六进制串」形态的 Token，避免被任意环境变量注入弱口令。 */
const RESTART_TOKEN_RE = /^[0-9a-f]{32,128}$/i;

function readRestartToken(): string | null {
  const raw = (process.env[RESTART_TOKEN_ENV] ?? '').trim();
  return RESTART_TOKEN_RE.test(raw) ? raw : null;
}

/** 目录是否为 CardRadar 仓库 / 客户端根（必须含匹配 name 的 package.json）。 */
function isCardRadarAppRoot(dir: string): boolean {
  const packagePath = path.join(dir, 'package.json');
  if (!fs.existsSync(packagePath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as { name?: unknown };
    return pkg.name === 'cardradar' || pkg.name === 'cardradar-client';
  } catch {
    return false;
  }
}

/**
 * 发行安装根判定：打包脚本产出的目录只有 `cardradar-portable.json` / `portable.json`
 * 与 `app/apps/desktop/dist/cli.js`，根目录没有 `package.json`。
 *
 * 只认标记文件里明确写着 CardRadar 的目录，避免把用户其它项目的 portable.json 当成更新目标。
 */
function isCardRadarPortableRoot(dir: string): boolean {
  for (const marker of ['cardradar-portable.json', 'portable.json']) {
    const markerPath = path.join(dir, marker);
    if (!fs.existsSync(markerPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
        product?: unknown;
        packageName?: unknown;
      };
      if (
        parsed.product === 'CardRadar' ||
        parsed.packageName === 'cardradar-client' ||
        parsed.packageName === 'cardradar'
      ) {
        return true;
      }
    } catch {
      // 标记文件损坏：继续尝试下一个候选。
    }
  }
  return false;
}

/**
 * 安装根目录：从入口文件向上寻找 Git 工作副本 / pnpm workspace 根，便于更新引擎识别安装形态。
 *
 * 只有 package.json 的 name 明确为 `cardradar` 或 `cardradar-client` 的目录才认作仓库根，
 * 绝不把用户其它无关的 `.git` 仓库当作更新目标。
 */
export function resolveAppRoot(entry: string): string {
  let current = path.dirname(path.resolve(entry));
  for (let depth = 0; depth < 6; depth += 1) {
    // 发行安装包（.deb / tar.gz / 安装器）根目录没有 package.json，优先按发行标记识别。
    if (isCardRadarPortableRoot(current)) return current;
    const hasMarker =
      fs.existsSync(path.join(current, '.git')) ||
      fs.existsSync(path.join(current, 'pnpm-workspace.yaml'));
    if (hasMarker && isCardRadarAppRoot(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // 兜底：入口目录自身就是一个解压即用的发行目录（便携包 / 已暂存的新版本）。
  const entryDir = path.dirname(path.resolve(entry));
  if (isCardRadarPortableRoot(entryDir) || isCardRadarAppRoot(entryDir)) return entryDir;
  return process.cwd();
}

/** 热更新暂存目录的启动引导开关（子进程置 1，防止反复自我拉起）。 */
const BOOTSTRAPPED_ENV = 'CARDRADAR_BOOTSTRAPPED';
/** 基础安装入口：热更进程重启时回落到系统安装目录（/opt/cardradar-client 等）。 */
const BASE_ENTRY_ENV = 'CARDRADAR_BASE_ENTRY';
/** 基础安装版本：用于判断是否允许热更版本接管，以及零拷贝回滚。 */
const BASE_VERSION_ENV = 'CARDRADAR_BASE_VERSION';

export interface StagedBootstrapTargetOptions {
  dataDir: string;
  currentVersion: string;
  currentEntry: string;
  env?: NodeJS.ProcessEnv;
  disableStaged?: boolean;
}

/**
 * 计算「启动时是否应透明拉起已热更版本」。
 *
 * 仅当 `<dataDir>/updates/current.json` 指向一个严格更新的便携版、入口位于该版本的
 * releases 目录内且真实存在时才接管；用户以后手工安装更高版本的 .deb / .exe 时，
 * `currentVersion` 更高，这里返回 null，自动回到系统安装版而不是倒退。
 */
export function resolveStagedBootstrapTarget(
  options: StagedBootstrapTargetOptions,
): { entry: string; version: string } | null {
  const env = options.env ?? process.env;
  if (options.disableStaged === true || env[BOOTSTRAPPED_ENV] === '1') return null;

  const dataDir = path.resolve(options.dataDir);
  let pointer: { mode?: unknown; version?: unknown; entry?: unknown };
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'updates', 'current.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    pointer = parsed as { mode?: unknown; version?: unknown; entry?: unknown };
  } catch {
    return null;
  }
  if (pointer.mode !== 'portable') return null;
  if (typeof pointer.version !== 'string' || !parseSemver(pointer.version.trim())) return null;
  if (typeof pointer.entry !== 'string' || !pointer.entry.trim()) return null;

  const version = pointer.version.trim();
  // 只有已暂存版本严格高于当前运行版本时才接管：手工安装的系统包更新后自动走新包。
  if (!isNewerVersion(version, options.currentVersion)) return null;

  const releaseRoot = path.resolve(dataDir, 'updates', 'releases', version);
  const candidate = path.resolve(releaseRoot, pointer.entry.trim());
  const relative = path.relative(releaseRoot, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (!fs.existsSync(candidate)) return null;

  // 当前进程已经在热更产物里运行（或启动的就是同一入口）：不再重复拉起。
  const currentResolved = path.resolve(options.currentEntry);
  if (currentResolved === candidate) return null;
  const currentRelative = path.relative(releaseRoot, currentResolved);
  if (currentRelative !== '' && !currentRelative.startsWith('..') && !path.isAbsolute(currentRelative)) {
    return null;
  }
  return { entry: candidate, version };
}

/**
 * 重启时要拉起的入口。
 *
 * 便携版更新会把新版本暂存到 `<dataDir>/updates/releases/<version>/`，重启必须拉起那份产物；
 * Git 模式是原地改写工作副本，仍回到原入口即可。拿不到有效指针时一律回退原入口。
 */
function resolveLaunchEntry(
  dataDir: string,
  fallbackEntry: string,
): { entry: string; fromStagedRelease: boolean } {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'updates', 'current.json'), 'utf8');
    const pointer = JSON.parse(raw) as { mode?: unknown; version?: unknown; entry?: unknown };
    if (
      pointer.mode === 'portable' &&
      typeof pointer.version === 'string' &&
      parseSemver(pointer.version.trim()) &&
      typeof pointer.entry === 'string' &&
      pointer.entry.trim()
    ) {
      const releaseRoot = path.resolve(dataDir, 'updates', 'releases', pointer.version.trim());
      const candidate = path.resolve(releaseRoot, pointer.entry.trim());
      const relative = path.relative(releaseRoot, candidate);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return { entry: fallbackEntry, fromStagedRelease: false };
      }
      if (fs.existsSync(candidate)) return { entry: candidate, fromStagedRelease: true };
    }
  } catch {
    // 没有版本指针 / 指针损坏：按原入口重启（Git 模式与首次启动都走这里）。
  }
  return { entry: fallbackEntry, fromStagedRelease: false };
}

/** 当前 CLI 入口（dist/cli.js 优先，开发态回退到 process.argv[1]）。 */
function resolveCliEntry(): string {
  try {
    const candidate = fileURLToPath(new URL('./cli.js', import.meta.url));
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // 继续回退。
  }
  const argvEntry = process.argv[1];
  if (argvEntry && fs.existsSync(argvEntry)) return argvEntry;
  throw new Error('找不到 cli.js 入口，无法自动重启');
}

/** 尽力拿到当前入口路径（拿不到时回退 process.argv[1] / 工作目录）。 */
function resolveCurrentEntry(): string {
  try {
    return resolveCliEntry();
  } catch {
    return process.argv[1] ?? process.cwd();
  }
}

/** 重启参数：原样透传，只去掉 `--open`，避免重复弹出新浏览器标签页。 */
function buildRestartArgs(argv: string[]): string[] {
  const result: string[] = [];
  for (const arg of argv) {
    if (arg === '--open' || arg === '--open=true' || arg === 'open') continue;
    result.push(arg);
  }
  return result;
}

/**
 * 启动引导：系统快捷方式 / `/usr/bin/cardradar` 永远执行基础安装里的 cli.js，
 * 这里在真正启动前无缝切换到已热更的版本，让用户下次点图标就进入新版本。
 *
 * 子进程通过 `CARDRADAR_BOOTSTRAPPED=1` 防死循环，并携带基础安装入口 / 版本，
 * 供更新引擎写入版本指针、实现零拷贝回滚。
 */
async function bootstrapStagedRelease(
  parsed: ParsedArgs,
  dataDir: string,
  currentVersion: string,
): Promise<void> {
  const currentEntry = resolveCurrentEntry();
  const target = resolveStagedBootstrapTarget({
    dataDir,
    currentVersion,
    currentEntry,
    env: process.env,
    disableStaged: parsed['no-staged-release'] === true,
  });
  if (!target) return;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [BOOTSTRAPPED_ENV]: '1',
    [BASE_ENTRY_ENV]: currentEntry,
    [BASE_VERSION_ENV]: currentVersion,
  };
  const passthrough = process.argv.slice(2);
  const child = /\.exe$/i.test(target.entry)
    ? spawn(target.entry, passthrough, { stdio: 'inherit', env })
    : spawn(process.execPath, [target.entry, ...passthrough], { stdio: 'inherit', env });
  const forward = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch {
      // 子进程可能已经退出。
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  console.log(`[desktop] 检测到已热更新版本 ${target.version}，正在进入新版本…`);

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>(
    (resolve) => {
      child.once('error', () => resolve(null));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );
  if (!outcome) {
    // 拉起失败：继续用当前基础安装启动，不影响用户使用。
    console.error('[desktop] 拉起热更新版本失败，回退到当前安装版本');
    return;
  }
  process.exit(outcome.code ?? (outcome.signal ? 1 : 0));
}

const HELP_TEXT = `CardRadar 本地桌面端

用法:
  pnpm desktop [options]

选项:
  --port <port>        本地服务端口（默认 18787，仅监听 127.0.0.1）
  --cloud <url>        云端公开快照地址（默认 https://cardradar.cc）
  --data-dir <dir>     本地数据目录（默认 ~/.cardradar）
  --update-url <url>   客户端更新清单地址（默认 <cloud>/api/client/latest，国内镜像优先）
  --no-update-check    关闭后台自动检查更新（仍可在工作台手动检查）
  --no-staged-release  跳过启动时自动进入已热更新版本（排错用）
  --sync               启动时先从云端同步公开快照
  --open               启动后自动打开本地工作台（优先 Chrome/Edge 独立应用窗口）
  --browser            配合 --open 使用：强制用系统默认浏览器的普通标签页打开
  --help               显示帮助
  --version            显示版本

示例:
  pnpm desktop --port=18787 --cloud=https://cardradar.cc --sync
  pnpm desktop --port 18787 --cloud https://cardradar.cc --sync
  pnpm desktop --open
  pnpm desktop --open --browser
  pnpm desktop --update-url=https://cardradar.cc/api/client/latest
  pnpm desktop --no-update-check
  pnpm desktop --no-staged-release
`;

function expandHome(value: string): string {
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : path.resolve(value);
}

// ---------------------------------------------------------------------------
// 打开本地工作台
// ---------------------------------------------------------------------------

/** 判定路径是否是真实文件（Chrome/Edge 探测用，读不到一律当作没有）。 */
function isExecutableFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * 各平台 Chrome / Edge / Chromium 的常见安装位置。
 *
 * 与 `pdd-browser-adapter.ts` 的候选清单保持一致：领券用哪个浏览器，工作台就用哪个，
 * 用户不必为两件事分别装两套环境。
 */
function appWindowBrowserCandidates(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? env.PROGRAMFILES_X86 ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? env.LocalAppData ?? path.win32.join(home, 'AppData', 'Local');
    const candidates: string[] = [];
    for (const root of [programFiles, programFilesX86, localAppData]) {
      candidates.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.win32.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
    return candidates;
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.posix.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      path.posix.join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
      path.posix.join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/opt/google/chrome/chrome',
    '/opt/microsoft/msedge/msedge',
  ];
}

/**
 * 查找可用于 `--app=` 独立窗口的 Chrome / Edge。
 *
 * 优先级：`PDD_CHROME_PATH` → `CHROME_PATH` → 各平台常见安装路径。
 * 显式配置了却不存在时直接判定为「没有」，交给默认浏览器兜底，绝不在这里抛错中断启动。
 */
function findAppWindowBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = isExecutableFile,
): string | null {
  for (const value of [env.PDD_CHROME_PATH, env.CHROME_PATH]) {
    const explicit = typeof value === 'string' ? value.trim() : '';
    if (explicit) return exists(explicit) ? explicit : null;
  }
  for (const candidate of appWindowBrowserCandidates(env, platform)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * 应用窗口模式的启动参数。
 *
 * `--app=<url>` 会拉出一个没有地址栏、没有标签栏的独立窗口，视觉上就是桌面应用；
 * 首次运行参数只是压制「设为默认浏览器」之类的打扰弹窗。
 */
function appWindowArgs(url: string): string[] {
  return [
    `--app=${url}`,
    '--window-size=1440,960',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
  ];
}

/** 用系统默认浏览器打开（Windows `cmd /c start`、macOS `open`、Linux `xdg-open`）。 */
function openDefaultBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const cmdArgs = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface OpenBrowserOptions {
  /** 强制用系统默认浏览器的普通标签页打开，不使用 Chrome/Edge 的独立应用窗口。 */
  plainBrowser?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
}

/**
 * 打开本地工作台。
 *
 * 默认优先用本机 Chrome / Edge 的 `--app=` 独立窗口，这样从安装包快捷方式点进来看到的就是
 * 一个没有地址栏的桌面应用窗口；找不到浏览器或拉起失败时无缝回退到系统默认浏览器，
 * 并且在拉起失败（`error` 事件）时也只回退一次，不会重复弹窗。
 */
export function openBrowser(url: string, options: OpenBrowserOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (!options.plainBrowser) {
    const executable = findAppWindowBrowser(env, platform, options.exists ?? isExecutableFile);
    if (executable) {
      let fellBack = false;
      const fallback = () => {
        if (fellBack) return;
        fellBack = true;
        console.warn('[desktop] Chrome/Edge 独立窗口拉起失败，回退到系统默认浏览器');
        openDefaultBrowser(url, platform);
      };
      try {
        const child = spawn(executable, appWindowArgs(url), { detached: true, stdio: 'ignore' });
        child.on('error', fallback);
        child.unref();
        return;
      } catch {
        fallback();
        return;
      }
    }
  }
  openDefaultBrowser(url, platform);
}

// ---------------------------------------------------------------------------
// 单实例协商：后台已有实例时绝不硬撞 profile.lock / EADDRINUSE
// ---------------------------------------------------------------------------

export interface HandleExistingInstanceOptions {
  dataDir: string;
  /** 当前进程的版本（与 `runtime.json` 里的旧实例版本比对）。 */
  currentVersion: string;
  /** 接管成功后是否唤醒现有工作台窗口，默认 true。 */
  open?: boolean;
  isPidAlive?: (pid: number) => boolean;
  fetchImpl?: typeof fetch;
  signalPid?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  openUrl?: (url: string) => void;
  platform?: NodeJS.Platform;
  /** 等待旧进程退出的最长毫秒数，默认 6000。 */
  timeoutMs?: number;
}

/** 协商结果：唤醒现有窗口 / 已平滑接管 / 被占用 / 无冲突。 */
export type ExistingInstanceOutcome =
  | { action: 'handed_off'; url: string; pid: number }
  | { action: 'replaced'; oldPid: number; oldVersion: string }
  | { action: 'blocked'; reason: string }
  | { action: 'start_fresh' };

const DEFAULT_EXISTING_INSTANCE_TIMEOUT_MS = 6_000;
/** 本机探测 / 关停请求的单次超时：后台进程正常时应在毫秒级返回。 */
const LOCAL_INSTANCE_PROBE_TIMEOUT_MS = 1_500;
const LEGACY_LOCK_BLOCKED_MESSAGE = '检测到旧版 CardRadar 进程仍在后台运行，请先结束旧进程后重试';

/** 进程存活判定：`EPERM` 表示进程存在但无权发信号，依然算存活。 */
function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 读取旧版（v0.1.0–v0.1.3，尚未写 runtime.json）留下的 `profile.lock` 持有者 pid。
 *
 * 只读不写：真正释放锁由旧进程收到信号后的关停流程负责。
 */
function readLegacyLockPid(dataDir: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(path.resolve(dataDir), 'profile.lock'), 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = parsed.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 探测旧实例的 `GET /api/local/status` 是否健康（200 即视为可接管 / 可唤醒）。 */
async function probeExistingInstance(fetchImpl: typeof fetch, state: RuntimeState): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${state.port}/api/local/status`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${state.authToken}` },
      signal: AbortSignal.timeout(LOCAL_INSTANCE_PROBE_TIMEOUT_MS),
    });
    const healthy = response.status === 200;
    try {
      await response.body?.cancel();
    } catch {
      // 丢弃响应体失败不影响健康判定。
    }
    return healthy;
  } catch {
    return false;
  }
}

/** 请求旧实例优雅关停（`POST /api/local/shutdown`）；失败返回 false 交给信号兜底。 */
async function requestExistingShutdown(fetchImpl: typeof fetch, state: RuntimeState): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${state.port}/api/local/shutdown`, {
      method: 'POST',
      headers: { accept: 'application/json', authorization: `Bearer ${state.authToken}` },
      signal: AbortSignal.timeout(LOCAL_INSTANCE_PROBE_TIMEOUT_MS),
    });
    const accepted = response.status === 202 || response.status === 200;
    try {
      await response.body?.cancel();
    } catch {
      // 旧实例可能已开始关停并断开连接，忽略即可。
    }
    return accepted;
  } catch {
    return false;
  }
}

/**
 * 单实例协商（纯离线可测）。
 *
 * 顺序：
 * 1. `runtime.json` 指向的进程存活且本机服务健康、版本不旧于当前版本 → 唤醒现有工作台窗口
 *    （绝不杀现有实例）；
 * 2. 当前版本严格更新（覆盖安装）→ 请求旧实例 `/api/local/shutdown` 优雅退出，POSIX 下
 *    请求失败再回退 `SIGTERM`，等待退出后接管；
 * 3. 没有有效 `runtime.json` 时，检查旧版遗留的 `profile.lock` 持有者：POSIX 下发送
 *    `SIGTERM` 等其释放锁；Windows 或超时未退出则提示用户手动结束；
 * 4. 无冲突 → 直接启动。
 */
export async function handleExistingInstance(
  options: HandleExistingInstanceOptions,
): Promise<ExistingInstanceOutcome> {
  const dataDir = path.resolve(options.dataDir);
  const currentVersion = options.currentVersion;
  const shouldOpen = options.open !== false;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const fetchImpl = options.fetchImpl ?? fetch;
  const signalPid =
    options.signalPid ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const openUrl =
    options.openUrl ??
    ((url: string) => {
      openBrowser(url);
    });
  const platform = options.platform ?? process.platform;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs >= 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_EXISTING_INSTANCE_TIMEOUT_MS;

  const waitForExit = async (pid: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!isPidAlive(pid)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(150, remaining));
    }
  };

  const state = readRuntimeState(dataDir);
  if (state) {
    if (state.pid === process.pid || !isPidAlive(state.pid)) {
      // 过期运行态（上次异常退出 / pid 已消失）：清理后继续判断是否有冲突实例。
      removeRuntimeState(dataDir, state.pid);
    } else {
      const healthy = await probeExistingInstance(fetchImpl, state);
      if (healthy && !isNewerVersion(currentVersion, state.version)) {
        // 同版本（或本机版本更旧）重复启动：只唤醒已有窗口，绝不杀现有实例。
        if (shouldOpen) {
          try {
            openUrl(state.workbenchUrl);
          } catch {
            // 唤醒失败不能阻断：用户仍可手动打开该地址。
          }
        }
        return { action: 'handed_off', url: state.workbenchUrl, pid: state.pid };
      }

      if (isNewerVersion(currentVersion, state.version)) {
        // 覆盖安装了更新版本：先请求优雅关停，让旧进程释放端口 / SQLite / Chromium / 锁。
        const accepted = await requestExistingShutdown(fetchImpl, state);
        if (!accepted && platform !== 'win32') {
          try {
            signalPid(state.pid, 'SIGTERM');
          } catch {
            // 进程可能刚好已退出，继续轮询即可。
          }
        }
        if (await waitForExit(state.pid)) {
          removeRuntimeState(dataDir, state.pid);
          return { action: 'replaced', oldPid: state.pid, oldVersion: state.version };
        }
        return {
          action: 'blocked',
          reason: `旧版 CardRadar 后台进程（pid ${state.pid}）在 ${timeoutMs}ms 内未退出，请先结束该进程后重试`,
        };
      }

      // 进程存活但本机服务无响应（关停中 / 卡死）：既不能唤醒也不能抢锁。
      return {
        action: 'blocked',
        reason: `CardRadar 后台进程（pid ${state.pid}）仍在运行但本机服务无响应，请稍后重试或先结束该进程`,
      };
    }
  }

  // 旧版（v0.1.0–v0.1.3）不写 runtime.json：只能从 profile.lock 判断是否已有实例。
  const lockPid = readLegacyLockPid(dataDir);
  if (lockPid != null && lockPid !== process.pid && isPidAlive(lockPid)) {
    if (platform !== 'win32') {
      try {
        signalPid(lockPid, 'SIGTERM');
      } catch {
        // 旧进程可能刚好已退出，继续轮询即可。
      }
      if (await waitForExit(lockPid)) {
        return { action: 'replaced', oldPid: lockPid, oldVersion: 'legacy' };
      }
    }
    return { action: 'blocked', reason: LEGACY_LOCK_BLOCKED_MESSAGE };
  }

  return { action: 'start_fresh' };
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

const args = parseArgs(process.argv.slice(2));

/**
 * 当前进程使用的数据目录（`main()` 解析参数后写入）。
 *
 * 供 `main().catch` 这类「数据目录已解析但进程即将退出」的场景写 `last-error.log`。
 */
let activeDataDir: string | null = null;

if (isCliEntrypoint()) {
  if (args.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
}

async function main(): Promise<void> {
  const dataDir =
    typeof args['data-dir'] === 'string'
      ? expandHome(args['data-dir'])
      : process.env.CARDRADAR_DATA_DIR
        ? expandHome(process.env.CARDRADAR_DATA_DIR)
        : path.join(os.homedir(), '.cardradar');
  const currentVersion = readVersion();
  activeDataDir = dataDir;

  // 系统快捷方式 / /usr/bin/cardradar 固定执行基础安装的 cli.js：
  // 在 --version、单实例协商与运行时创建之前先切到已热更新版本。
  if (isCliEntrypoint()) {
    await bootstrapStagedRelease(args, dataDir, currentVersion);
    if (args.version) {
      console.log(currentVersion);
      process.exit(0);
    }
  }

  const portValue =
    typeof args.port === 'string'
      ? Number(args.port)
      : Number(process.env.CARDRADAR_DESKTOP_PORT ?? 18787);
  const port = Number.isFinite(portValue) && portValue >= 0 ? Math.floor(portValue) : 18787;

  const cloudArg =
    typeof args.cloud === 'string' ? args.cloud : process.env.CARD_CLOUD_API ?? 'https://cardradar.cc';
  const cloudApiBase = normalizeCloudApiBase(cloudArg);
  if (!cloudApiBase) {
    console.error(`[desktop] 云端地址无效（必须以 http:// 或 https:// 开头）：${cloudArg}`);
    process.exit(1);
  }

  // 一键更新后的平滑重启：沿用同一个本机 Token，已打开的工作台页面无需重新输入。
  const restartToken = readRestartToken();
  let restartHandler: (() => Promise<void>) | null = null;
  let shutdownHandler: (() => Promise<void>) | null = null;
  let shuttingDown = false;

  /**
   * 单实例协商：必须在抢 `profile.lock` / 监听端口**之前**完成。
   *
   * - 后台已有同版本实例 → 唤醒工作台窗口后退出；
   * - 覆盖安装了更新版本 → 请求旧进程优雅关停并等待其释放端口 / 锁后接管；
   * - 被无法自动接管的旧进程占用 → 写入 last-error.log 后退出（快捷方式下也能排错）。
   */
  try {
    const outcome = await handleExistingInstance({
      dataDir,
      currentVersion,
      open: true,
      openUrl: (url) => openBrowser(url, { plainBrowser: args.browser === true }),
    });
    if (outcome.action === 'handed_off') {
      console.log('CardRadar 已在后台运行，已为你重新打开工作台窗口');
      process.exit(0);
    }
    if (outcome.action === 'replaced') {
      console.log('已平滑结束旧版后台进程，正在启动新版本…');
    } else if (outcome.action === 'blocked') {
      console.error(`[desktop] ${outcome.reason}`);
      appendDesktopErrorLog(dataDir, `启动被后台实例阻止：${outcome.reason}`);
      process.exit(1);
    }
  } catch (error) {
    console.warn(
      `[desktop] 后台实例探测失败，继续正常启动：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 后台价格提醒：默认每 15 分钟检查一次（测试/库调用默认关闭）。
  const runtime = createDesktopRuntime({
    dataDir,
    cloudApiBase,
    alertIntervalMs: 15 * 60_000,
    appRoot: resolveAppRoot(resolveCurrentEntry()),
    currentVersion,
    ...(typeof args['update-url'] === 'string' ? { updateManifestUrl: args['update-url'] } : {}),
    autoCheckUpdates: args['no-update-check'] !== true,
    onRequestRestart: () => {
      void restartHandler?.();
    },
    onRequestShutdown: () => {
      void shutdownHandler?.();
    },
    ...(restartToken ? { authToken: restartToken } : {}),
  });
  await runtime.lock.acquire({ waitMs: 500 });
  runtime.lock.startHeartbeat();

  if (args.sync) {
    try {
      // 启动同步复用工作台同一个 `/api/local/sync`：增量价格、目录按需、304、重试与
      // SSRF 防护全部由 sidecar 统一实现，CLI 不再自己拼请求。
      const res = await runtime.app.request('http://127.0.0.1/api/local/sync', {
        method: 'POST',
        headers: {
          host: '127.0.0.1',
          authorization: `Bearer ${runtime.authToken}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        notModified?: boolean;
        imported?: SnapshotImportResult | null;
        catalogUpdated?: boolean;
        syncMode?: string;
        stats?: { games?: number };
        error?: string;
        message?: string;
      } | null;
      if (!res.ok) {
        console.warn(
          `[desktop] 启动同步失败：${payload?.message ?? `云端同步接口返回 HTTP ${res.status}`}`,
        );
      } else if (payload?.notModified) {
        console.log('[desktop] 云端价格快照未变化（HTTP 304），已跳过本地 SQLite 重导');
      } else if (!payload?.imported) {
        console.warn('[desktop] 启动同步失败：同步结果缺少 imported 字段');
      } else {
        const imported = payload.imported;
        console.log(
          `[desktop] 已同步云端快照（${payload.syncMode ?? 'full'}）：games=${
            payload.stats?.games ?? imported.games
          }, obs=${imported.observationsInserted}, eshop=${imported.eshopUpserted}, catalogUpdated=${
            payload.catalogUpdated === true ? 'yes' : 'no'
          }`,
        );
      }
    } catch (error) {
      console.warn(`[desktop] 启动同步失败（可稍后在工作台手动重试）：${(error as Error).message}`);
    }
  }

  // 启动同步完成后检查本地心愿单是否命中目标价，并通过内置本地接口触发提醒（含可选 Webhook）。
  try {
    const checkRes = await runtime.app.request('http://127.0.0.1/api/local/alerts/check', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        authorization: `Bearer ${runtime.authToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (checkRes.ok) {
      const result = (await checkRes.json()) as {
        halted?: boolean;
        hits?: Array<{
          titleZh?: string;
          slug?: string;
          currentBest?: number | null;
          targetPrice?: number;
        }>;
        webhookSent?: boolean;
        webhookError?: string | null;
      };
      if (result.halted) {
        console.warn('[desktop] 会话需要人工完成拼多多验证，已暂停价格提醒检查');
      } else {
        const hits = result.hits ?? [];
        if (hits.length > 0) {
          console.log(`[desktop] 心愿单命中目标价 ${hits.length} 款：`);
          for (const hit of hits) {
            const current = typeof hit.currentBest === 'number' ? `¥${hit.currentBest}` : '暂无价格';
            console.log(
              `  - ${hit.titleZh ?? hit.slug ?? '未知游戏'}：当前 ${current} / 目标 ¥${hit.targetPrice ?? '-'}`,
            );
          }
          if (result.webhookSent) console.log('[desktop] 已推送 Webhook 提醒');
          if (result.webhookError) console.warn(`[desktop] Webhook 推送失败：${result.webhookError}`);
        }
      }
    }
  } catch (error) {
    console.warn(`[desktop] 心愿单价格检查失败（可稍后在桌面端手动重试）：${(error as Error).message}`);
  }

  const server = serve(
    {
      fetch: runtime.app.fetch,
      hostname: '127.0.0.1',
      port,
    },
    (info) => {
      const baseUrl = `http://127.0.0.1:${info.port}`;
      const workbenchUrl = `${baseUrl}/workbench#token=${runtime.authToken}`;
      // 运行态文件：下一个实例据此唤醒工作台或请求本进程优雅退出（覆盖安装平滑接管）。
      try {
        writeRuntimeState(dataDir, {
          pid: process.pid,
          port: info.port,
          version: currentVersion,
          authToken: runtime.authToken,
          workbenchUrl,
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        console.warn(
          `[desktop] 运行态文件写入失败，单实例唤醒可能不可用：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      console.log('');
      console.log('==============================================================');
      console.log('  CardRadar 本地桌面端已启动（严格只监听 127.0.0.1）');
      console.log(`  本地数据库：${runtime.dbPath}`);
      console.log(`  云端快照源：${runtime.cloudApiBase}`);
      console.log(`  本地工作台：${workbenchUrl}`);
      console.log('  提示：Token 仅放于 URL fragment (#token=...)，不会发往任何外部服务器');
      console.log('==============================================================');
      console.log('');
      if (args.open) openBrowser(workbenchUrl, { plainBrowser: args.browser === true });
    },
  );

  server.on('error', (error: NodeJS.ErrnoException) => {
    const message =
      error.code === 'EADDRINUSE'
        ? `端口 ${port} 已被占用，请使用 --port 指定其他端口后重试。`
        : `本地服务启动失败：${error.message}`;
    console.error(`[desktop] ${message}`);
    // Terminal=false 的桌面快捷方式看不到 stderr，落盘一份脱敏日志便于排错。
    appendDesktopErrorLog(dataDir, message);
    runtime.stopScheduler();
    void runtime.close().finally(() => process.exit(1));
  });

  /** 关停兜底：5 秒内没能优雅退出就强杀残留无头浏览器，绝不留孤儿进程。 */
  const SHUTDOWN_FALLBACK_MS = 5_000;
  const forceShutdown = (code: number): void => {
    const killed = forceKillDesktopBrowsers();
    if (killed > 0) {
      console.error(`[desktop] 已强制结束 ${killed} 个残留无头浏览器进程`);
    }
    process.exit(code);
  };
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const fallbackTimer = setTimeout(() => {
      console.error('[desktop] 关停超时（5s），强制结束残留浏览器进程后退出');
      forceShutdown(1);
    }, SHUTDOWN_FALLBACK_MS);
    runtime.stopScheduler();
    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await runtime.close();
    } catch (error) {
      console.error(`[desktop] 关停过程出错：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(fallbackTimer);
      forceKillDesktopBrowsers();
      // 退出前释放运行态文件（仅当仍属于本进程，避免误删新接管实例的文件）。
      removeRuntimeState(dataDir, process.pid);
    }
    process.exit(0);
  };
  shutdownHandler = shutdown;

  /**
   * 平滑自重启（一键更新后调用）。
   *
   * 顺序严格遵守：先优雅关停（停定时器、关端口、关 Chromium、释 ProfileLock、关 SQLite），
   * 再以 detached 方式拉起新版本 cli.js，最后退出旧进程。新进程通过
   * `CARDRADAR_RESTART_TOKEN` 沿用同一个 Token，已打开的工作台页面无需重新输入即可重连。
   */
  const restartToNewVersion = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const fallbackTimer = setTimeout(() => {
      console.error('[desktop] 重启关停超时（5s），强制结束残留浏览器进程后退出');
      forceShutdown(1);
    }, SHUTDOWN_FALLBACK_MS);
    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      runtime.stopScheduler();
      await runtime.close();
    } catch (error) {
      console.error(`[desktop] 重启前关停出错：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(fallbackTimer);
      forceKillDesktopBrowsers();
      // 先释放运行态文件再拉起新版本：否则新进程会误认本进程「同版本存活」而直接唤醒退出。
      removeRuntimeState(dataDir, process.pid);
    }
    try {
      // 当前进程若已在热更版本里运行，基础安装入口由启动引导通过环境变量传入。
      const baseEntryEnv = (process.env[BASE_ENTRY_ENV] ?? '').trim();
      const fallbackEntry =
        baseEntryEnv && fs.existsSync(baseEntryEnv) ? path.resolve(baseEntryEnv) : resolveCliEntry();
      const target = resolveLaunchEntry(runtime.dataDir, fallbackEntry);
      const passthrough = buildRestartArgs(process.argv.slice(2));
      // 开发态（tsx 直接跑 .ts）需要带上 --import tsx 才能拉起新进程。
      const env: NodeJS.ProcessEnv = { ...process.env, [RESTART_TOKEN_ENV]: runtime.authToken };
      // 新进程必须重新做一次启动检查（否则会误跳过已热更新版本 / 基础安装的切换）。
      delete env[BOOTSTRAPPED_ENV];
      if (target.fromStagedRelease) {
        env[BASE_ENTRY_ENV] = fallbackEntry;
        // 连续热更（0.1.5 → 0.1.6 → 0.1.7）时基础版本必须始终是最初的系统安装版本。
        const inheritedBaseVersion = (process.env[BASE_VERSION_ENV] ?? '').trim();
        env[BASE_VERSION_ENV] =
          inheritedBaseVersion && parseSemver(inheritedBaseVersion)
            ? inheritedBaseVersion
            : currentVersion;
      }
      const child = /\.(exe)$/i.test(target.entry)
        ? spawn(target.entry, passthrough, { detached: true, stdio: 'ignore', env })
        : spawn(
            process.execPath,
            target.entry.endsWith('.ts')
              ? ['--import', 'tsx', target.entry, ...passthrough]
              : [target.entry, ...passthrough],
            { detached: true, stdio: 'ignore', env },
          );
      child.on('error', () => undefined);
      child.unref();
      console.log(
        `[desktop] 新版本已拉起（${target.fromStagedRelease ? '便携包暂存目录' : '原安装目录'}），` +
          '工作台页面会自动重连（Token 已沿用，无需重新输入）',
      );
    } catch (error) {
      console.error(`[desktop] 拉起新版本失败：${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    process.exit(0);
  };
  restartHandler = restartToNewVersion;

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // 异常退出兜底：绝不留下占用 Profile 目录的孤儿 Chromium。
  process.on('uncaughtException', (error) => {
    console.error('[desktop] 未捕获异常：', error instanceof Error ? error.message : error);
    forceKillDesktopBrowsers();
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[desktop] 未处理的 Promise 拒绝：', reason instanceof Error ? reason.message : reason);
    forceKillDesktopBrowsers();
    process.exit(1);
  });
}

if (isCliEntrypoint()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[desktop] 启动失败：', message);
    // Terminal=false 的桌面快捷方式看不到 stderr：脱敏后落盘一份致命错误日志。
    if (activeDataDir) appendDesktopErrorLog(activeDataDir, `启动失败：${message}`);
    forceKillDesktopBrowsers();
    process.exit(1);
  });
}
