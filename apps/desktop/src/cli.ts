#!/usr/bin/env node
/**
 * CardRadar 本地桌面端启动入口（Windows / Linux 通用）。
 *
 * 用法：
 *   pnpm desktop [--port=18787] [--cloud=https://cardradar.cc] [--data-dir=~/.cardradar] [--sync] [--open]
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

const HELP_TEXT = `CardRadar 本地桌面端

用法:
  pnpm desktop [options]

选项:
  --port <port>        本地服务端口（默认 18787，仅监听 127.0.0.1）
  --cloud <url>        云端公开快照地址（默认 https://cardradar.cc）
  --data-dir <dir>     本地数据目录（默认 ~/.cardradar）
  --sync               启动时先从云端同步公开快照
  --open               启动后自动打开本地工作台
  --help               显示帮助
  --version            显示版本

示例:
  pnpm desktop --port=18787 --cloud=https://cardradar.cc --sync
  pnpm desktop --port 18787 --cloud https://cardradar.cc --sync
`;

function expandHome(value: string): string {
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : path.resolve(value);
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const cmdArgs = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
  child.on('error', () => undefined);
  child.unref();
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(HELP_TEXT);
  process.exit(0);
}
if (args.version) {
  console.log(readVersion());
  process.exit(0);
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

  // 后台价格提醒：默认每 15 分钟检查一次（测试/库调用默认关闭）。
  const runtime = createDesktopRuntime({
    dataDir,
    cloudApiBase,
    alertIntervalMs: 15 * 60_000,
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
      if (args.open) openBrowser(workbenchUrl);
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

  let shuttingDown = false;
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
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  console.error('[desktop] 启动失败：', error instanceof Error ? error.message : error);
  process.exit(1);
});
