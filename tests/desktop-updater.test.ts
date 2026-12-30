/**
 * 客户端更新引擎离线单测（Wave 10）。
 *
 * 全程不触网、不启动浏览器、不依赖真实 Git / pnpm：`fetchImpl` 与 `execFileImpl` 全部注入
 * 纯内存实现，只验证更新引擎自身的安全约束与回滚语义。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ClientReleaseManifest } from '../packages/shared/src/index.ts';
import {
  ClientUpdater,
  MAX_UPDATE_BYTES,
  isSafeUpdateUrl,
  type ExecFileImpl,
} from '../apps/desktop/src/updater.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cardradar-updater-'));
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

interface ZipEntryInput {
  name: string;
  data: string | Buffer;
}

/** 生成一个 store（不压缩）ZIP，供便携包测试使用（不依赖任何外部压缩工具）。 */
function buildStoredZip(files: ZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const name = Buffer.from(file.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // 存储（不压缩）
    local.writeUInt32LE(0, 14); // CRC 由解压侧忽略
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, data]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    locals.push(localRecord);
    offset += localRecord.length;
  }
  const localPart = Buffer.concat(locals);
  const centralPart = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, eocd]);
}

function makeBundle(version = '0.2.0'): Buffer {
  return buildStoredZip([
    { name: 'cardradar.js', data: `// CardRadar ${version}\n` },
    { name: 'package.json', data: JSON.stringify({ name: 'cardradar-client', version }) },
    { name: 'bin/cardradar.js', data: `#!/usr/bin/env node\n// ${version}\n` },
  ]);
}

const GITHUB_ASSET_URL =
  'https://github.com/alei37/cardradar-client/releases/download/v0.2.0/cardradar-0.2.0.zip';
const MIRROR_ASSET_URL = 'https://cardradar.cc/api/client/download/v0.2.0/cardradar-0.2.0.zip';

function makeManifest(overrides: Partial<ClientReleaseManifest> = {}): ClientReleaseManifest {
  const bundle = makeBundle();
  const base: ClientReleaseManifest = {
    version: '0.2.0',
    tag: 'v0.2.0',
    channel: 'stable',
    publishedAt: '2026-01-01T00:00:00.000Z',
    notes: ['修复若干问题', '新增更新面板'],
    releaseUrl: 'https://github.com/alei37/cardradar-client/releases/tag/v0.2.0',
    assets: [
      {
        platform: 'portable-bundle',
        filename: 'cardradar-0.2.0.zip',
        url: GITHUB_ASSET_URL,
        mirrorUrl: MIRROR_ASSET_URL,
        sha256: sha256Hex(bundle),
        size: bundle.length,
      },
    ],
  };
  return { ...base, ...overrides };
}

interface FakeRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  const raw = init?.headers;
  if (!raw) return {};
  if (raw instanceof Headers) {
    return Object.fromEntries(raw.entries());
  }
  if (Array.isArray(raw)) {
    return Object.fromEntries(raw.map(([key, value]) => [String(key).toLowerCase(), String(value)]));
  }
  return Object.fromEntries(
    Object.entries(raw as Record<string, string>).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
}

function makeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ url, method: init?.method ?? 'GET', headers: headersOf(init) });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl: impl, requests };
}

function jsonResponse(payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

interface RecordedCall {
  file: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

function makeExec(
  handler: (call: RecordedCall) => { stdout?: string; stderr?: string } | Promise<{ stdout?: string; stderr?: string }>,
): { execFileImpl: ExecFileImpl; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const impl: ExecFileImpl = async (file, args, options) => {
    const call = { file, args: [...args], cwd: options.cwd, ...(options.env ? { env: options.env } : {}) };
    calls.push(call);
    const result = await handler(call);
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { execFileImpl: impl, calls };
}

interface PortableFixture {
  root: string;
  appRoot: string;
  dataDir: string;
}

/** 便携安装目录（带 portable.json 标记）＋ 一份必须原样保留的本机用户数据。 */
function makePortableFixture(): PortableFixture {
  const root = tmpDir();
  const appRoot = path.join(root, 'CardRadar-Portable');
  fs.mkdirSync(path.join(appRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'cardradar.js'), '// current install 0.1.0\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  fs.writeFileSync(path.join(appRoot, 'portable.json'), JSON.stringify({ portable: true }), 'utf8');

  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'pdd-profile', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cardradar.db'), 'SQLITE-SENTINEL-0');
  fs.writeFileSync(path.join(dataDir, 'wallet.json'), '{"accountLabel":"本机券包","items":[]}');
  fs.writeFileSync(path.join(dataDir, 'wishlist.json'), '[]');
  fs.writeFileSync(path.join(dataDir, 'collection.json'), '[]');
  fs.writeFileSync(path.join(dataDir, 'pdd-profile', 'Default', 'Cookies'), 'COOKIE-SENTINEL');
  return { root, appRoot, dataDir };
}

/** 递归快照用户数据文件（内容哈希 + 大小 + mtime），用于断言更新过程零触碰。 */
function snapshotUserData(dataDir: string): Record<string, { hash: string; size: number; mtimeMs: number }> {
  const out: Record<string, { hash: string; size: number; mtimeMs: number }> = {};
  const walk = (dir: string): void => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!item.isFile()) continue;
      const stat = fs.statSync(absolute);
      out[path.relative(dataDir, absolute)] = {
        hash: sha256Hex(fs.readFileSync(absolute)),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    }
  };
  walk(dataDir);
  return out;
}

test('checkForUpdate 只读检查：User-Agent 无敏感信息、ETag 304 只刷新 checkedAt、状态文件 0600', async () => {
  const root = tmpDir();
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const manifest = makeManifest();
    const { fetchImpl, requests } = makeFetch((_url, init) => {
      if (headersOf(init)['if-none-match'] === '"etag-1"') return new Response(null, { status: 304 });
      return jsonResponse(manifest, { etag: '"etag-1"' });
    });
    let clock = new Date('2026-01-01T00:00:00.000Z');
    const updater = new ClientUpdater({
      appRoot: path.join(root, 'missing-app'),
      dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      now: () => clock,
    });

    const first = await updater.checkForUpdate();
    assert.equal(first.ok, true);
    assert.equal(first.state.latest?.version, '0.2.0');
    assert.equal(first.state.updateAvailable, true);
    assert.equal(first.state.checkedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(first.state.phase, 'idle');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, 'https://cardradar.cc/api/client/latest');
    assert.equal(requests[0]?.method, 'GET');
    // 零个人数据出网：只有版本号组成的 UA，没有任何鉴权 / Cookie / 账号字段。
    assert.equal(requests[0]?.headers['user-agent'], 'CardRadar-Client/0.1.0');
    assert.equal(requests[0]?.headers['authorization'], undefined);
    assert.equal(requests[0]?.headers['cookie'], undefined);
    assert.equal(requests[0]?.headers['if-none-match'], undefined);

    const statePath = path.join(dataDir, 'update-state.json');
    assert.equal(fs.existsSync(statePath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(statePath).mode & 0o777, 0o600, 'update-state.json 必须是 0600');
    }
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { etag: string; latest: { version: string } };
    assert.equal(persisted.etag, '"etag-1"');
    assert.equal(persisted.latest.version, '0.2.0');

    clock = new Date('2026-01-01T01:00:00.000Z');
    const second = await updater.checkForUpdate();
    assert.equal(second.ok, true);
    assert.equal(second.notModified, true);
    assert.equal(second.state.checkedAt, '2026-01-01T01:00:00.000Z', '304 只刷新 checkedAt');
    assert.equal(second.state.latest?.version, '0.2.0');
    assert.equal(requests[1]?.headers['if-none-match'], '"etag-1"');

    // force 时绕过 ETag 取新清单。
    await updater.checkForUpdate({ force: true });
    assert.equal(requests[2]?.headers['if-none-match'], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autoCheckEnabled=false 时自动检查短路，force 仍可手动检查', async () => {
  const root = tmpDir();
  try {
    const { fetchImpl, requests } = makeFetch(() => jsonResponse(makeManifest()));
    const updater = new ClientUpdater({
      appRoot: root,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      autoCheckEnabled: false,
    });
    const skipped = await updater.checkForUpdate();
    assert.equal(skipped.skipped, 'disabled');
    assert.equal(requests.length, 0, '关闭自动检查后绝不出网');
    const forced = await updater.checkForUpdate({ force: true });
    assert.equal(forced.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(forced.state.updateAvailable, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dismissVersion 忽略指定版本并跨进程持久化，传 null 可恢复提醒', async () => {
  const root = tmpDir();
  try {
    const dataDir = path.join(root, 'data');
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest, { etag: '"e"' }));
    const updater = new ClientUpdater({
      appRoot: root,
      dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    await updater.checkForUpdate();
    const dismissed = updater.dismissVersion('0.2.0');
    assert.equal(dismissed.dismissedVersion, '0.2.0');
    assert.equal(dismissed.updateAvailable, false);

    // 模拟下次启动：新实例读同一份 update-state.json。
    const restarted = new ClientUpdater({
      appRoot: root,
      dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    assert.equal(restarted.getState().dismissedVersion, '0.2.0');
    assert.equal(restarted.getState().updateAvailable, false);
    assert.equal(restarted.getState().latest?.version, '0.2.0');

    const cleared = restarted.dismissVersion(null);
    assert.equal(cleared.dismissedVersion, null);
    assert.equal(cleared.updateAvailable, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('便携包更新：镜像优先、镜像失败回退 GitHub、校验 SHA-256、不触碰本机用户数据', async () => {
  const fixture = makePortableFixture();
  try {
    const bundle = makeBundle();
    const manifest = makeManifest();
    const { fetchImpl, requests } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest, { etag: '"e"' });
      if (url === MIRROR_ASSET_URL) return new Response('mirror down', { status: 503 });
      if (url === GITHUB_ASSET_URL) return new Response(bundle, { status: 200 });
      return new Response('not found', { status: 404 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    const before = snapshotUserData(fixture.dataDir);
    await updater.checkForUpdate();
    assert.equal(updater.getState().mode, 'portable');

    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.mode, 'portable');
    assert.equal(result.version, '0.2.0');
    assert.equal(result.requiresRestart, true);
    // 下载顺序：镜像 → GitHub 回退。
    assert.equal(requests[1]?.url, MIRROR_ASSET_URL);
    assert.equal(requests[2]?.url, GITHUB_ASSET_URL);

    const releaseDir = path.join(fixture.dataDir, 'updates', 'releases', '0.2.0');
    assert.equal(fs.existsSync(path.join(releaseDir, 'cardradar.js')), true, '入口文件必须解压到位');
    assert.match(fs.readFileSync(path.join(releaseDir, 'cardradar.js'), 'utf8'), /CardRadar 0\.2\.0/);
    const pointer = JSON.parse(
      fs.readFileSync(path.join(fixture.dataDir, 'updates', 'current.json'), 'utf8'),
    ) as { version: string; previousVersion: string; entry: string; mode: string };
    assert.equal(pointer.version, '0.2.0');
    assert.equal(pointer.previousVersion, '0.1.0');
    assert.equal(pointer.entry, 'cardradar.js');
    assert.equal(pointer.mode, 'portable');
    // 临时包必须清理干净。
    const tmpFiles = fs.existsSync(path.join(fixture.dataDir, 'updates', 'tmp'))
      ? fs.readdirSync(path.join(fixture.dataDir, 'updates', 'tmp'))
      : [];
    assert.deepEqual(tmpFiles, []);
    // 首次升级要为旧版本留快照，rollback 才能秒切回。
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.1.0', 'cardradar.js')), true);

    const after = snapshotUserData(fixture.dataDir);
    for (const [relative, beforeEntry] of Object.entries(before)) {
      const current = after[relative];
      assert.ok(current, `用户数据文件必须保留：${relative}`);
      assert.equal(current.hash, beforeEntry.hash, `更新不得修改用户数据：${relative}`);
    }
    assert.equal(updater.getState().phase, 'ready_restart');
    assert.equal(updater.getState().progressPercent, 100);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('SHA-256 与清单不符时强制拒绝、删除临时包且不落地新版本', async () => {
  const fixture = makePortableFixture();
  try {
    const bundle = makeBundle();
    const manifest = makeManifest({
      assets: [
        {
          platform: 'portable-bundle',
          filename: 'cardradar-0.2.0.zip',
          url: GITHUB_ASSET_URL,
          sha256: 'a'.repeat(64),
          size: bundle.length,
        },
      ],
    });
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(bundle, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    await updater.checkForUpdate();
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'HASH_MISMATCH');
    assert.match(result.error?.message ?? '', /SHA-256 校验失败/);
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.2.0')), false);
    const tmpFiles = fs.existsSync(path.join(fixture.dataDir, 'updates', 'tmp'))
      ? fs.readdirSync(path.join(fixture.dataDir, 'updates', 'tmp'))
      : [];
    assert.deepEqual(tmpFiles, [], '校验失败必须删除临时包');
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'current.json')), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('SSRF 防护：拒绝内网 / 云元数据 / 非 https 下载地址，镜像不安全时回退安全地址', async () => {
  assert.equal(isSafeUpdateUrl('https://github.com/alei37/cardradar-client/x.zip'), true);
  assert.equal(isSafeUpdateUrl('http://169.254.169.254/latest/meta-data/iam'), false);
  assert.equal(isSafeUpdateUrl('https://169.254.169.254/latest/meta-data/iam'), false);
  assert.equal(isSafeUpdateUrl('http://127.0.0.1:8080/evil.zip'), false);
  assert.equal(isSafeUpdateUrl('https://10.0.0.5/evil.zip'), false);
  assert.equal(isSafeUpdateUrl('file:///etc/passwd'), false);
  assert.equal(isSafeUpdateUrl('http://cardradar.cc/x.zip', 'http://cardradar.cc'), true, '与云端同源放行');
  assert.equal(isSafeUpdateUrl('javascript:alert(1)'), false);

  const fixture = makePortableFixture();
  try {
    const bundle = makeBundle();
    // 只有内网元数据地址：必须直接拒绝且绝不发请求。
    const blockedManifest = makeManifest({
      assets: [
        {
          platform: 'portable-bundle',
          filename: 'cardradar-0.2.0.zip',
          url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
          sha256: sha256Hex(bundle),
          size: bundle.length,
        },
      ],
    });
    const first = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(blockedManifest);
      return new Response(bundle, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl: first.fetchImpl,
    });
    await updater.checkForUpdate();
    const blocked = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'UNSAFE_URL');
    assert.equal(
      first.requests.some((request) => request.url.includes('169.254.169.254')),
      false,
      '绝不向云元数据地址发起任何请求',
    );

    // 镜像指向内网（http://127.0.0.1）时必须跳过镜像、只回退到安全 GitHub 地址。
    const fallbackManifest = makeManifest({
      assets: [
        {
          platform: 'portable-bundle',
          filename: 'cardradar-0.2.0.zip',
          url: GITHUB_ASSET_URL,
          mirrorUrl: 'http://127.0.0.1:9/cardradar-0.2.0.zip',
          sha256: sha256Hex(bundle),
          size: bundle.length,
        },
      ],
    });
    const second = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(fallbackManifest);
      if (url === GITHUB_ASSET_URL) return new Response(bundle, { status: 200 });
      return new Response('not found', { status: 404 });
    });
    const updater2 = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: path.join(fixture.root, 'data2'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl: second.fetchImpl,
    });
    await updater2.checkForUpdate();
    const applied = await updater2.applyUpdate({ confirmedByUser: true });
    assert.equal(applied.ok, true, applied.message);
    assert.equal(
      second.requests.some((request) => request.url.includes('127.0.0.1')),
      false,
      '不安全的镜像地址必须被跳过',
    );
    assert.equal(second.requests.some((request) => request.url === GITHUB_ASSET_URL), true);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('超过 80MB 的便携包在下载前即被拒绝', async () => {
  const fixture = makePortableFixture();
  try {
    const manifest = makeManifest({
      assets: [
        {
          platform: 'portable-bundle',
          filename: 'cardradar-0.2.0.zip',
          url: GITHUB_ASSET_URL,
          sha256: 'b'.repeat(64),
          size: MAX_UPDATE_BYTES + 1,
        },
      ],
    });
    const { fetchImpl, requests } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response('should not happen', { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    await updater.checkForUpdate();
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'DOWNLOAD_TOO_LARGE');
    assert.equal(requests.some((request) => request.url === GITHUB_ASSET_URL), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('便携包内出现 .. 越界路径时拒绝解压', async () => {
  const fixture = makePortableFixture();
  try {
    const evil = buildStoredZip([
      { name: 'cardradar.js', data: '// evil\n' },
      { name: '../escaped.txt', data: 'pwned' },
    ]);
    const manifest = makeManifest({
      assets: [
        {
          platform: 'portable-bundle',
          filename: 'cardradar-0.2.0.zip',
          url: GITHUB_ASSET_URL,
          sha256: sha256Hex(evil),
          size: evil.length,
        },
      ],
    });
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(evil, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    await updater.checkForUpdate();
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'EXTRACT_FAILED');
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.2.0')), false);
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'escaped.txt')), false);
    assert.equal(fs.existsSync(path.join(fixture.root, 'escaped.txt')), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('便携版 rollback 切回 previousVersion 且保留用户数据', async () => {
  const fixture = makePortableFixture();
  try {
    const bundle = makeBundle();
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      if (url === MIRROR_ASSET_URL) return new Response(bundle, { status: 200 });
      return new Response('not found', { status: 404 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    const before = snapshotUserData(fixture.dataDir);
    await updater.checkForUpdate();
    assert.equal((await updater.applyUpdate({ confirmedByUser: true })).ok, true);
    assert.equal(updater.getState().rollbackAvailable, true);

    const rolled = await updater.rollback();
    assert.equal(rolled.ok, true, rolled.message);
    assert.equal(rolled.mode, 'portable');
    assert.equal(rolled.version, '0.1.0');
    const pointer = JSON.parse(
      fs.readFileSync(path.join(fixture.dataDir, 'updates', 'current.json'), 'utf8'),
    ) as { version: string; previousVersion: string; entry: string };
    assert.equal(pointer.version, '0.1.0');
    assert.equal(pointer.previousVersion, '0.2.0');
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.1.0', pointer.entry)), true);
    const after = snapshotUserData(fixture.dataDir);
    for (const [relative, beforeEntry] of Object.entries(before)) {
      assert.equal(after[relative]?.hash, beforeEntry.hash, `回滚不得修改用户数据：${relative}`);
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('Git 工作区有未提交改动时拒绝覆盖并给出中文提示', async () => {
  const root = tmpDir();
  try {
    const appRoot = path.join(root, 'repo');
    fs.mkdirSync(path.join(appRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(appRoot, 'apps', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(appRoot, 'apps', 'desktop', 'package.json'), JSON.stringify({ version: '0.1.0' }));
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest));
    const { execFileImpl, calls } = makeExec((call) => {
      if (call.file === 'git' && call.args.join(' ') === 'status --porcelain') {
        return { stdout: ' M apps/desktop/src/sidecar.ts\n' };
      }
      return { stdout: '' };
    });
    const updater = new ClientUpdater({
      appRoot,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      execFileImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    assert.equal(updater.getState().mode, 'git');
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'GIT_DIRTY_WORKTREE');
    assert.match(result.message, /未提交的本地改动/);
    assert.match(result.message, /git stash/);
    // 工作区脏时绝不执行 fetch / checkout / reset，用户改动一个字都不许动。
    assert.equal(calls.some((call) => call.args.includes('checkout')), false);
    assert.equal(calls.some((call) => call.args.includes('reset')), false);
    assert.equal(calls.some((call) => call.args.includes('fetch')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git 一键更新：fetch → checkout tag → install → build → 版本校验，并记录 previousRef', async () => {
  const root = tmpDir();
  const previousRestartToken = process.env.CARDRADAR_RESTART_TOKEN;
  try {
    process.env.CARDRADAR_RESTART_TOKEN = 'secret-local-api-token';
    const appRoot = path.join(root, 'repo');
    fs.mkdirSync(path.join(appRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(appRoot, 'apps', 'desktop'), { recursive: true });
    const packagePath = path.join(appRoot, 'apps', 'desktop', 'package.json');
    fs.writeFileSync(packagePath, JSON.stringify({ version: '0.1.0' }));
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest));
    const headRef = 'c'.repeat(40);
    const { execFileImpl, calls } = makeExec((call) => {
      if (call.file === 'git' && call.args.join(' ') === 'status --porcelain') return { stdout: '' };
      if (call.file === 'git' && call.args.join(' ') === 'rev-parse HEAD') return { stdout: `${headRef}\n` };
      if (call.file === 'git' && call.args[0] === 'checkout') {
        // 模拟 checkout 到 tag 后工作区版本变化（构建产物校验依赖它）。
        fs.writeFileSync(packagePath, JSON.stringify({ version: '0.2.0' }));
        return { stdout: '' };
      }
      return { stdout: '' };
    });
    const updater = new ClientUpdater({
      appRoot,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      execFileImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.mode, 'git');
    assert.equal(result.version, '0.2.0');
    const commandLine = calls.map((call) => `${call.file} ${call.args.join(' ')}`);
    assert.ok(commandLine.includes('git status --porcelain'));
    assert.ok(commandLine.includes('git rev-parse HEAD'));
    assert.ok(commandLine.includes('git fetch --tags origin'));
    assert.ok(commandLine.includes('git checkout --force v0.2.0'));
    assert.ok(commandLine.includes('pnpm install --prefer-offline'));
    assert.ok(commandLine.includes('pnpm build'));
    const pnpmCalls = calls.filter((call) => call.file === 'pnpm');
    assert.ok(pnpmCalls.length >= 2);
    for (const call of pnpmCalls) {
      assert.equal(
        call.env?.CARDRADAR_RESTART_TOKEN,
        undefined,
        'pnpm install/build 子进程绝不能继承本机 API Token',
      );
    }
    const persisted = JSON.parse(
      fs.readFileSync(path.join(root, 'data', 'update-state.json'), 'utf8'),
    ) as { previousRef: string; mode: string };
    assert.equal(persisted.previousRef, headRef);
    assert.equal(persisted.mode, 'git');
    assert.equal(updater.getState().rollbackAvailable, true);
    assert.equal(updater.getState().previousVersion, '0.1.0');
  } finally {
    if (previousRestartToken === undefined) delete process.env.CARDRADAR_RESTART_TOKEN;
    else process.env.CARDRADAR_RESTART_TOKEN = previousRestartToken;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git 更新任一步失败自动回滚到 previousRef 并汇报原因', async () => {
  const root = tmpDir();
  try {
    const appRoot = path.join(root, 'repo');
    fs.mkdirSync(path.join(appRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(appRoot, 'apps', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(appRoot, 'apps', 'desktop', 'package.json'), JSON.stringify({ version: '0.1.0' }));
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest));
    const headRef = 'd'.repeat(40);
    const { execFileImpl, calls } = makeExec((call) => {
      const line = call.args.join(' ');
      if (call.file === 'git' && line === 'status --porcelain') return { stdout: '' };
      if (call.file === 'git' && line === 'rev-parse HEAD') return { stdout: `${headRef}\n` };
      if (call.file === 'pnpm' && line.startsWith('install')) {
        throw new Error('pnpm install 失败（模拟网络中断）');
      }
      return { stdout: '' };
    });
    const updater = new ClientUpdater({
      appRoot,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      execFileImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true);
    assert.match(result.message, /已自动回滚到原提交/);
    assert.match(result.message, /pnpm install 失败/);
    const commandLine = calls.map((call) => `${call.file} ${call.args.join(' ')}`);
    assert.ok(
      commandLine.includes(`git reset --hard ${headRef}`),
      '任何一步失败都必须 git reset --hard <previousRef>',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git rollback 回到 previousRef 并重新安装 / 构建', async () => {
  const root = tmpDir();
  try {
    const appRoot = path.join(root, 'repo');
    fs.mkdirSync(path.join(appRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(appRoot, 'apps', 'desktop'), { recursive: true });
    const packagePath = path.join(appRoot, 'apps', 'desktop', 'package.json');
    fs.writeFileSync(packagePath, JSON.stringify({ version: '0.1.0' }));
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest));
    const headRef = 'e'.repeat(40);
    const { execFileImpl, calls } = makeExec((call) => {
      const line = call.args.join(' ');
      if (call.file === 'git' && line === 'status --porcelain') return { stdout: '' };
      if (call.file === 'git' && line === 'rev-parse HEAD') return { stdout: `${headRef}\n` };
      if (call.file === 'git' && call.args[0] === 'checkout') {
        fs.writeFileSync(packagePath, JSON.stringify({ version: '0.2.0' }));
        return { stdout: '' };
      }
      return { stdout: '' };
    });
    const updater = new ClientUpdater({
      appRoot,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      execFileImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    assert.equal((await updater.applyUpdate({ confirmedByUser: true })).ok, true);
    calls.length = 0;
    const rolled = await updater.rollback();
    assert.equal(rolled.ok, true, rolled.message);
    assert.equal(rolled.mode, 'git');
    const commandLine = calls.map((call) => `${call.file} ${call.args.join(' ')}`);
    assert.ok(commandLine.includes(`git reset --hard ${headRef}`));
    assert.ok(commandLine.includes('pnpm install --prefer-offline'));
    assert.ok(commandLine.includes('pnpm build'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('手动回退模式：环境不满足时给出原因并引导打开发布页', async () => {
  const root = tmpDir();
  try {
    const appRoot = path.join(root, 'plain-dir');
    fs.mkdirSync(appRoot, { recursive: true });
    const manifest = makeManifest();
    const { fetchImpl } = makeFetch(() => jsonResponse(manifest));
    const updater = new ClientUpdater({
      appRoot,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    assert.equal(updater.getState().mode, 'manual');
    const result = await updater.applyUpdate({ confirmedByUser: true });
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'manual');
    assert.equal(result.error?.code, 'MANUAL_UPDATE_REQUIRED');
    assert.match(result.message, /不支持一键更新/);
    assert.match(result.message, new RegExp(manifest.releaseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('未经用户确认（confirmedByUser 缺失）时拒绝执行更新', async () => {
  const fixture = makePortableFixture();
  try {
    const manifest = makeManifest();
    const { fetchImpl, requests } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(makeBundle(), { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    await updater.checkForUpdate();
    const before = requests.length;
    const result = await updater.applyUpdate();
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'USER_CONFIRMATION_REQUIRED');
    assert.equal(requests.length, before, '未确认时不得发起任何下载');
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases')), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('后台定时检查只做只读检查、绝不自动应用更新，且 stopBackgroundChecks 可停止', async () => {
  const fixture = makePortableFixture();
  try {
    const manifest = makeManifest();
    const { fetchImpl, requests } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest, { etag: '"bg"' });
      return new Response(makeBundle(), { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.appRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      initialCheckDelayMs: 10,
      checkIntervalMs: 1_000,
    });
    updater.startBackgroundChecks(1_000);
    assert.equal(updater.backgroundChecksRunning, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(updater.getState().updateAvailable, true, '后台检查应发现新版本');
    assert.equal(updater.getState().checkedAt !== null, true);
    // 只读：不允许出现任何下载 / 落地产物。
    assert.equal(requests.length, 1);
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases')), false);
    updater.stopBackgroundChecks();
    assert.equal(updater.backgroundChecksRunning, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('云端分层响应 { available, manifest } 兼容：available=false 视为已是最新而非错误', async () => {
  const root = tmpDir();
  try {
    const manifest = makeManifest();
    let payload: unknown = { available: true, channel: 'stable', manifest };
    const { fetchImpl, requests } = makeFetch(() => jsonResponse(payload, { etag: '"wrap"' }));
    const updater = new ClientUpdater({
      appRoot: root,
      dataDir: path.join(root, 'data'),
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
    });
    const wrapped = await updater.checkForUpdate();
    assert.equal(wrapped.ok, true);
    assert.equal(wrapped.state.latest?.version, '0.2.0');
    assert.equal(wrapped.state.updateAvailable, true);

    payload = { available: false, channel: 'stable', manifest: null };
    const empty = await updater.checkForUpdate({ force: true });
    assert.equal(empty.ok, true, '云端没有发布不是错误');
    assert.equal(empty.state.latest, null);
    assert.equal(empty.state.updateAvailable, false);
    assert.equal(requests.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

interface SystemInstallFixture {
  root: string;
  installRoot: string;
  dataDir: string;
  entry: string;
  pointerPath: string;
}

/**
 * 模拟 .deb 安装后的 `/opt/cardradar-client`：
 * 只有 `cardradar-portable.json` + `app/apps/desktop/dist/cli.js`，根目录没有 package.json。
 */
function makeSystemInstallFixture(): SystemInstallFixture {
  const root = tmpDir();
  const installRoot = path.join(root, 'opt', 'cardradar-client');
  const entry = path.join(installRoot, 'app', 'apps', 'desktop', 'dist', 'cli.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(path.join(installRoot, 'runtime'), { recursive: true });
  fs.writeFileSync(
    path.join(installRoot, 'cardradar-portable.json'),
    JSON.stringify({ product: 'CardRadar', packageName: 'cardradar-client', version: '0.1.0' }),
  );
  fs.writeFileSync(entry, '// system install 0.1.0\n');
  // 真实发行包把运行依赖放在 app/node_modules；回滚快照会跳过它，故首次升级必须走零拷贝。
  fs.mkdirSync(path.join(installRoot, 'app', 'node_modules', '@cardradar', 'shared'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(installRoot, 'app', 'node_modules', '@cardradar', 'shared', 'index.js'),
    'export const version = "0.1.0";\n',
  );
  fs.writeFileSync(path.join(installRoot, 'runtime', 'node'), 'embedded-node-placeholder');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, installRoot, dataDir, entry, pointerPath: path.join(dataDir, 'updates', 'current.json') };
}

/** 发行安装包：解压后仍是 `<root>/cardradar-portable.json` + `app/apps/desktop/dist/cli.js`。 */
function makeSystemBundle(version = '0.2.0'): Buffer {
  return buildStoredZip([
    {
      name: 'cardradar-portable.json',
      data: JSON.stringify({ product: 'CardRadar', packageName: 'cardradar-client', version }),
    },
    { name: 'app/apps/desktop/dist/cli.js', data: `// CardRadar ${version}\n` },
  ]);
}

function makeSystemManifest(bundle: Buffer): ClientReleaseManifest {
  return makeManifest({
    assets: [
      {
        platform: 'portable-bundle',
        filename: 'cardradar-0.2.0.zip',
        url: GITHUB_ASSET_URL,
        sha256: sha256Hex(bundle),
        size: bundle.length,
      },
    ],
  });
}

function chmodTree(root: string, directoryMode: number): void {
  const walk = (dir: string): void => {
    try {
      fs.chmodSync(dir, directoryMode);
    } catch {
      // 忽略：仅用于测试夹具的权限模拟。
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(absolute);
        continue;
      }
      try {
        fs.chmodSync(absolute, directoryMode === 0o555 ? 0o444 : 0o644);
      } catch {
        // 同上。
      }
    }
  };
  walk(root);
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!item.isFile()) continue;
      out[path.relative(root, absolute)] = sha256Hex(fs.readFileSync(absolute));
    }
  };
  walk(root);
  return out;
}

test('只读系统安装目录（/opt/cardradar-client 布局）一键更新只写数据目录，rollback 回到基础安装版本', async () => {
  const fixture = makeSystemInstallFixture();
  try {
    // 模拟 root 所有的系统安装目录：当前用户没有写权限。
    chmodTree(fixture.installRoot, 0o555);
    const before = snapshotTree(fixture.installRoot);

    const bundle = makeSystemBundle();
    const manifest = makeSystemManifest(bundle);
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(bundle, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.installRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      platform: 'linux',
      arch: 'x64',
    });

    await updater.checkForUpdate();
    assert.equal(updater.getState().mode, 'portable', '发行安装包必须识别为便携模式');
    const applied = await updater.applyUpdate({ confirmedByUser: true, restart: false });
    assert.equal(applied.ok, true, applied.message);
    assert.equal(applied.mode, 'portable');
    assert.equal(applied.version, '0.2.0');
    assert.equal(applied.requiresRestart, true);

    const releaseEntry = path.join(
      fixture.dataDir,
      'updates',
      'releases',
      '0.2.0',
      'app',
      'apps',
      'desktop',
      'dist',
      'cli.js',
    );
    assert.equal(fs.existsSync(releaseEntry), true, '新版本必须解压到数据目录');
    assert.match(fs.readFileSync(releaseEntry, 'utf8'), /CardRadar 0\.2\.0/);
    // 基础安装目录一个字节都不许变（只读目录写入本来也会失败）。
    assert.deepEqual(snapshotTree(fixture.installRoot), before);

    const pointer = JSON.parse(fs.readFileSync(fixture.pointerPath, 'utf8')) as {
      baseVersion: string;
      baseEntry: string;
    };
    assert.equal(pointer.baseVersion, '0.1.0');
    assert.equal(pointer.baseEntry, fixture.entry, '必须记录基础安装入口，供零拷贝回滚使用');

    const rolled = await updater.rollback();
    assert.equal(rolled.ok, true, rolled.message);
    assert.equal(rolled.mode, 'portable');
    assert.equal(rolled.version, '0.1.0');
    assert.equal(rolled.requiresRestart, true);
    assert.equal(rolled.rolledBack, true);
    // 有本地快照时切回快照；没有快照时移除指针回到基础安装。两种路径都必须回到 0.1.0。
    if (fs.existsSync(fixture.pointerPath)) {
      const after = JSON.parse(fs.readFileSync(fixture.pointerPath, 'utf8')) as { version: string };
      assert.equal(after.version, '0.1.0');
    }
  } finally {
    chmodTree(fixture.installRoot, 0o755);
    chmodTree(fixture.dataDir, 0o755);
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('基础安装没有本地快照时 rollback 直接移除版本指针（零拷贝回到系统安装版）', async () => {
  const fixture = makeSystemInstallFixture();
  try {
    chmodTree(fixture.installRoot, 0o555);
    const bundle = makeSystemBundle();
    const manifest = makeSystemManifest(bundle);
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(bundle, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.installRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    assert.equal((await updater.applyUpdate({ confirmedByUser: true, restart: false })).ok, true);

    // 模拟本地回滚快照缺失（只读系统包本来就可以直接回到 /opt）。
    const snapshotDir = path.join(fixture.dataDir, 'updates', 'releases', '0.1.0');
    chmodTree(snapshotDir, 0o755);
    fs.rmSync(snapshotDir, { recursive: true, force: true });

    const rolled = await updater.rollback();
    assert.equal(rolled.ok, true, rolled.message);
    assert.equal(rolled.mode, 'portable');
    assert.equal(rolled.version, '0.1.0');
    assert.equal(rolled.requiresRestart, true);
    assert.equal(rolled.rolledBack, true);
    assert.equal(fs.existsSync(fixture.pointerPath), false, '零拷贝回滚后必须移除 current.json');
    assert.equal(updater.getState().rollbackAvailable, false, '回滚后状态必须与新指针一致');
  } finally {
    chmodTree(fixture.installRoot, 0o755);
    chmodTree(fixture.dataDir, 0o755);
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('基础安装目录可写时首次热更也不生成残缺快照，rollback 零拷贝回到基础版本', async () => {
  // 可写的基础安装目录（便携发行版 / 用户有权修改的 /opt）：快照会跳过 node_modules，
  // 必须直接走零拷贝回滚，绝不能把残缺副本留在 releases/<baseVersion> 里。
  const fixture = makeSystemInstallFixture();
  try {
    const bundle = makeSystemBundle();
    const manifest = makeSystemManifest(bundle);
    const { fetchImpl } = makeFetch((url) => {
      if (url === 'https://cardradar.cc/api/client/latest') return jsonResponse(manifest);
      return new Response(bundle, { status: 200 });
    });
    const updater = new ClientUpdater({
      appRoot: fixture.installRoot,
      dataDir: fixture.dataDir,
      cloudApiBase: 'https://cardradar.cc',
      currentVersion: '0.1.0',
      fetchImpl,
      platform: 'linux',
      arch: 'x64',
    });
    await updater.checkForUpdate();
    const applied = await updater.applyUpdate({ confirmedByUser: true, restart: false });
    assert.equal(applied.ok, true, applied.message);
    assert.equal(applied.version, '0.2.0');
    assert.equal(
      fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.1.0')),
      false,
      '基础安装仍完整驻留磁盘时不得生成跳过 node_modules 的残缺回滚快照',
    );
    assert.equal(
      fs.existsSync(path.join(fixture.dataDir, 'updates', 'releases', '0.2.0')),
      true,
      '新版本仍必须解压到数据目录',
    );

    const pointer = JSON.parse(fs.readFileSync(fixture.pointerPath, 'utf8')) as {
      baseVersion: string;
      baseEntry: string;
    };
    assert.equal(pointer.baseVersion, '0.1.0');
    assert.equal(pointer.baseEntry, fixture.entry);
    assert.equal(updater.getState().rollbackAvailable, true, '零拷贝回滚点必须被识别为可回滚');

    const rolled = await updater.rollback();
    assert.equal(rolled.ok, true, rolled.message);
    assert.equal(rolled.mode, 'portable');
    assert.equal(rolled.version, '0.1.0');
    assert.equal(rolled.requiresRestart, true);
    assert.equal(rolled.rolledBack, true);
    assert.equal(fs.existsSync(fixture.pointerPath), false, '零拷贝回滚必须移除 current.json');
    assert.equal(updater.getState().rollbackAvailable, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
