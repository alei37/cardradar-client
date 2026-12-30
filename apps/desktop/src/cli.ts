#!/usr/bin/env node
/**
 * CardRadar 本地桌面端启动入口（Windows / Linux 通用）。
 *
 * 用法：
 *   pnpm desktop [--port=18787] [--cloud=https://cardradar.cc] [--data-dir=~/.cardradar] [--sync] [--open]
 *   pnpm desktop --open          # 优先用本机 Chrome / Edge 以独立应用窗口打开工作台
 *   pnpm desktop --open --browser  # 强制用系统默认浏览器的普通标签页打开
 *   pnpm desktop [--update-url=<url>] [--no-update-check]
 *   pnpm desktop --port 18787 --cloud https://cardradar.cc --data-dir ~/.cardradar --sync
 *   pnpm desktop --help
 *   pnpm desktop --version
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { importPublicSnapshot, type PublicSnapshot } from '@cardradar/local-db';
import { forceKillDesktopBrowsers } from './pdd-browser-adapter.js';
import {
  createDesktopRuntime,
  normalizeCloudApiBase,
  readSyncMeta,
  writeSyncMeta,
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
 * 安装根目录：从入口文件向上寻找 Git 工作副本 / pnpm workspace 根，便于更新引擎识别安装形态。
 *
 * 只有 package.json 的 name 明确为 `cardradar` 或 `cardradar-client` 的目录才认作仓库根，
 * 绝不把用户其它无关的 `.git` 仓库当作更新目标。
 */
export function resolveAppRoot(entry: string): string {
  let current = path.dirname(path.resolve(entry));
  for (let depth = 0; depth < 6; depth += 1) {
    const hasMarker =
      fs.existsSync(path.join(current, '.git')) ||
      fs.existsSync(path.join(current, 'pnpm-workspace.yaml')) ||
      fs.existsSync(path.join(current, 'portable.json')) ||
      fs.existsSync(path.join(current, 'cardradar-portable.json'));
    if (hasMarker && isCardRadarAppRoot(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // 兜底：入口目录自身就是一个解压即用的发行目录（便携包 / 已暂存的新版本）。
  const entryDir = path.dirname(path.resolve(entry));
  if (isCardRadarAppRoot(entryDir)) return entryDir;
  return process.cwd();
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
      pointer.version.trim() &&
      typeof pointer.entry === 'string' &&
      pointer.entry.trim()
    ) {
      const candidate = path.join(dataDir, 'updates', 'releases', pointer.version.trim(), pointer.entry.trim());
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

const HELP_TEXT = `CardRadar 本地桌面端

用法:
  pnpm desktop [options]

选项:
  --port <port>        本地服务端口（默认 18787，仅监听 127.0.0.1）
  --cloud <url>        云端公开快照地址（默认 https://cardradar.cc）
  --data-dir <dir>     本地数据目录（默认 ~/.cardradar）
  --update-url <url>   客户端更新清单地址（默认 <cloud>/api/client/latest，国内镜像优先）
  --no-update-check    关闭后台自动检查更新（仍可在工作台手动检查）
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

if (isCliEntrypoint()) {
  if (args.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  if (args.version) {
    console.log(readVersion());
    process.exit(0);
  }
}

async function main(): Promise<void> {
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

  const dataDir =
    typeof args['data-dir'] === 'string'
      ? expandHome(args['data-dir'])
      : process.env.CARDRADAR_DATA_DIR
        ? expandHome(process.env.CARDRADAR_DATA_DIR)
        : path.join(os.homedir(), '.cardradar');

  // 一键更新后的平滑重启：沿用同一个本机 Token，已打开的工作台页面无需重新输入。
  const restartToken = readRestartToken();
  let restartHandler: (() => Promise<void>) | null = null;
  let shuttingDown = false;

  // 后台价格提醒：默认每 15 分钟检查一次（测试/库调用默认关闭）。
  const runtime = createDesktopRuntime({
    dataDir,
    cloudApiBase,
    alertIntervalMs: 15 * 60_000,
    appRoot: resolveAppRoot(resolveCurrentEntry()),
    currentVersion: readVersion(),
    ...(typeof args['update-url'] === 'string' ? { updateManifestUrl: args['update-url'] } : {}),
    autoCheckUpdates: args['no-update-check'] !== true,
    onRequestRestart: () => {
      void restartHandler?.();
    },
    ...(restartToken ? { authToken: restartToken } : {}),
  });
  await runtime.lock.acquire({ waitMs: 500 });
  runtime.lock.startHeartbeat();

  if (args.sync) {
    try {
      // ETag 优化：上次同步记录的 ETag 与当前云端地址一致时带上 If-None-Match，
      // 云端返回 304 就跳过本地 SQLite 重导。
      const syncMeta = readSyncMeta(runtime.syncMetaPath);
      const ifNoneMatch =
        syncMeta.lastCloudUrl === runtime.cloudApiBase && syncMeta.snapshotEtag
          ? syncMeta.snapshotEtag
          : null;
      const res = await fetch(`${runtime.cloudApiBase}/api/snapshot`, {
        headers: {
          accept: 'application/json',
          ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 304 && ifNoneMatch) {
        console.log('[desktop] 云端快照未变化（HTTP 304），跳过本地 SQLite 重导');
      } else if (!res.ok) {
        console.warn(`[desktop] 启动同步失败：云端快照请求返回 HTTP ${res.status}`);
      } else {
        let snapshot: PublicSnapshot;
        try {
          snapshot = (await res.json()) as PublicSnapshot;
        } catch {
          throw new Error('云端快照不是合法的 JSON');
        }
        if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.games)) {
          console.warn('[desktop] 启动同步失败：云端快照格式不兼容');
        } else {
          const imported = importPublicSnapshot(runtime.db, snapshot);
          writeSyncMeta(runtime.syncMetaPath, {
            lastCloudUrl: runtime.cloudApiBase,
            snapshotExportedAt: snapshot.exportedAt,
            snapshotEtag: res.headers.get('etag'),
          });
          console.log(
            `[desktop] 已同步云端快照：games=${imported.games}, obs=${imported.observationsInserted}, eshop=${imported.eshopUpserted}`,
          );
        }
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
    if (error.code === 'EADDRINUSE') {
      console.error(`[desktop] 端口 ${port} 已被占用，请使用 --port 指定其他端口后重试。`);
    } else {
      console.error(`[desktop] 本地服务启动失败：${error.message}`);
    }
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
    }
    process.exit(0);
  };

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
    }
    try {
      const fallbackEntry = resolveCliEntry();
      const target = resolveLaunchEntry(runtime.dataDir, fallbackEntry);
      const passthrough = buildRestartArgs(process.argv.slice(2));
      // 开发态（tsx 直接跑 .ts）需要带上 --import tsx 才能拉起新进程。
      const env = { ...process.env, [RESTART_TOKEN_ENV]: runtime.authToken };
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
    console.error('[desktop] 启动失败：', error instanceof Error ? error.message : error);
    forceKillDesktopBrowsers();
    process.exit(1);
  });
}
