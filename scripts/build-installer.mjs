#!/usr/bin/env node
/**
 * CardRadar 跨平台安装程序构建脚本。
 *
 * 纯 Node.js ESM，零额外 npm 依赖：
 *   node scripts/build-installer.mjs --target=linux-tar
 *   node scripts/build-installer.mjs --target=linux-deb,portable-update
 *   node scripts/build-installer.mjs --target=win-iss --node-bin=/usr/local/bin/node
 *   node scripts/build-installer.mjs --target=macos-dmg --node-version=22.14.0
 *
 * 选项：
 *   --target <列表>        portable-update | linux-deb | linux-tar | win-zip | win-iss | macos-dmg | all（逗号分隔）
 *   --node-bin <路径>      直接内嵌本机 Node 可执行文件（本地测试秒出包）
 *   --node-version <版本>  未传 --node-bin 时从 https://nodejs.org/dist/v<版本>/ 下载，并校验官方 SHASUMS256.txt
 *   --out-dir <目录>       产物目录，默认 release
 *   --platform <平台>      覆盖目标平台（linux | win32 | darwin），默认按 target 推断
 *   --arch <架构>          覆盖目标架构（x64 | arm64）
 *   --no-self-check        跳过「脱离原仓库独立运行」自检
 *   --keep-work            保留中间目录，便于排查
 *   --help                 显示帮助
 *
 * 产物：
 *   cardradar-client_<ver>_<debarch>.deb     Linux 安装包（x64→amd64、arm64→arm64；/opt/cardradar-client + /usr/bin/cardradar）
 *   cardradar-client-<ver>-linux-x64.tar.gz  Linux 便携包（CardRadar 启动脚本 + install-desktop-entry.sh）
 *   CardRadar-Setup-<ver>-win-x64.exe        Windows 安装程序（需要有 iscc，缺失时只留 CardRadar.iss）
 *   CardRadar-<ver>-win-x64-portable.zip     Windows 便携包（CardRadar.vbs 无黑框启动）
 *   CardRadar-<ver>-macos-arm64.dmg          macOS 磁盘映像（CardRadar.app）
 *   cardradar-client-<ver>-portable.tar.gz   轻量便携更新包（工作台一键更新用，不含 Node 运行时）
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根目录（scripts/ 的上一级）。 */
const ROOT = path.resolve(SCRIPT_DIR, '..');

const PRODUCT = 'CardRadar';
const PRODUCT_DISPLAY_NAME = 'CardRadar 卡带雷达';
const PACKAGE_ID = 'cardradar-client';
const BUNDLE_ID = 'cc.cardradar.client';
const DEFAULT_NODE_VERSION = '22.14.0';
const NODE_DIST_BASE = 'https://nodejs.org/dist';
/** 国内镜像源单文件上限 50MB，便携更新包必须控制在它之内。 */
const PORTABLE_LIMIT_BYTES = 50 * 1024 * 1024;
const SUPPORTED_TARGETS = ['portable-update', 'linux-deb', 'linux-tar', 'win-zip', 'win-iss', 'macos-dmg'];
/** 打包前必须已经构建完成的产物。 */
const REQUIRED_BUILD_OUTPUTS = [
  'packages/shared/dist',
  'packages/pdd-core/dist',
  'packages/local-db/dist',
  'apps/desktop/dist',
  'apps/client-web/dist',
];
/** 需要进 app/ 的工作区包（真实实现落在这里，根目录推导依赖这个位置）。 */
const WORKSPACE_PACKAGES = ['shared', 'pdd-core', 'local-db'];
/** 运行期入口包：只有桌面端会被 Node 真正加载，前端产物是纯静态文件。 */
const RUNTIME_ENTRY_PACKAGES = ['apps/desktop'];
const ICON_PNG = 'apps/client-web/dist/icon-512.png';
const PORTABLE_MARKER = 'cardradar-portable.json';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function log(message) {
  console.log('[package] ' + message);
}

function warn(message) {
  console.warn('[package] ' + message);
}

function fail(message) {
  throw new Error(message);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function exists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function writeText(file, text) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, text, 'utf8');
}

function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2) + '\n');
}

function isWindows() {
  return process.platform === 'win32';
}

function chmodExecutable(file) {
  if (isWindows()) return;
  fs.chmodSync(file, 0o755);
}

function copyFile(source, target, executable) {
  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
  if (executable === true) chmodExecutable(target);
}

/** 递归复制目录：symlink 一律按实体内容复制，产物里不留任何软链。 */
function copyTree(source, target) {
  if (!exists(source)) fail('缺少待打包内容：' + path.relative(ROOT, source));
  ensureDir(path.dirname(target));
  fs.cpSync(source, target, { recursive: true, dereference: true, force: true });
}

/** 复制目录下的所有子项（不复制目录本身），用于把 app/ 摊平到发行包根目录。 */
function copyChildren(source, target) {
  if (!exists(source)) fail('缺少待打包内容：' + path.relative(ROOT, source));
  ensureDir(target);
  for (const entry of fs.readdirSync(source)) {
    const from = path.join(source, entry);
    const to = path.join(target, entry);
    fs.cpSync(from, to, { recursive: true, dereference: true, force: true });
  }
}

function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return String(bytes) + ' B';
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) total += fs.statSync(absolute).size;
    }
  }
  return total;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

/** 跑外部命令；默认非 0 退出码直接抛错，allowFail 时把结果交给调用方判断。 */
function run(command, args, options) {
  const settings = options ?? {};
  const result = spawnSync(command, args, {
    cwd: settings.cwd ?? ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const status = result.status === null ? (result.error ? 127 : 1) : result.status;
  const output = { status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
  if (status !== 0 && settings.allowFail !== true) {
    const detail = String(output.stderr || output.stdout || (result.error ? result.error.message : '')).trim();
    fail('命令执行失败（' + command + ' ' + args.join(' ') + '）：' + (detail || 'status ' + status));
  }
  return output;
}

/**
 * 判断命令是否存在。
 *
 * 探测参数必须可覆盖：macOS 自带的 hdiutil 不是 GNU 风格，hdiutil --version
 * 会返回非 0 退出码，若沿用 --version 就会把已经装好的 hdiutil 误判为「没有」，
 * 直接把 GitHub Actions 的 build-macos 打挂。hdiutil 改用 info 探测。
 */
function commandExists(command, probeArgs) {
  const probe = Array.isArray(probeArgs) && probeArgs.length > 0 ? probeArgs : ['--version'];
  const result = spawnSync(command, probe, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error && result.error.code === 'ENOENT') return false;
  return result.status === 0;
}

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      parsed[arg] = true;
      continue;
    }
    const equalsAt = arg.indexOf('=');
    if (equalsAt !== -1) {
      parsed[arg.slice(2, equalsAt)] = arg.slice(equalsAt + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      parsed[key] = next;
      index += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

function splitList(value) {
  return String(value)
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function resolveTargets(args) {
  const requested = typeof args.target === 'string' ? splitList(args.target) : ['portable-update'];
  const targets = [];
  for (const entry of requested) {
    const expanded = entry === 'all' ? SUPPORTED_TARGETS : [entry];
    for (const target of expanded) {
      if (!SUPPORTED_TARGETS.includes(target)) {
        fail('未知的 --target：' + target + '（可选：' + SUPPORTED_TARGETS.join(' / ') + ' / all）');
      }
      if (!targets.includes(target)) targets.push(target);
    }
  }
  return targets;
}

/** 目标平台：显式 --platform 优先，其次按 target 推断，最后用当前宿主平台。 */
function resolvePlatform(targets, args) {
  if (typeof args.platform === 'string' && args.platform.trim()) {
    const value = args.platform.trim();
    if (value === 'win32' || value === 'linux' || value === 'darwin') return value;
    fail('不支持的 --platform：' + value + '（可选 linux / win32 / darwin）');
  }
  const first = targets[0] ?? 'portable-update';
  if (first.startsWith('win-')) return 'win32';
  if (first.startsWith('macos-')) return 'darwin';
  if (first.startsWith('linux-')) return 'linux';
  return process.platform;
}

function resolveArch(platform, args) {
  if (typeof args.arch === 'string' && args.arch.trim()) {
    const value = args.arch.trim();
    if (value === 'x64' || value === 'arm64') return value;
    fail('不支持的 --arch：' + value + '（可选 x64 / arm64）');
  }
  if (platform === 'darwin') return 'arm64';
  return process.arch === 'arm64' ? 'arm64' : 'x64';
}

/**
 * 校验 --node-version。
 *
 * 这个值会被拼进 https://nodejs.org/dist/v<版本>/ 的下载地址，只允许 x.y.z，
 * 避免 ../ 之类的字符把请求带出 dist 目录（路径穿越）。
 */
function resolveNodeVersion(args) {
  const raw = typeof args['node-version'] === 'string' ? args['node-version'].trim() : DEFAULT_NODE_VERSION;
  const value = raw === '' ? DEFAULT_NODE_VERSION : raw;
  if (!/^\d+\.\d+\.\d+$/.test(value)) {
    fail('不支持的 --node-version：' + value + '（只接受 x.y.z 形式的官方版本号，例如 22.14.0）');
  }
  return value;
}

const HELP_TEXT = [
  'CardRadar 跨平台安装程序构建',
  '',
  '用法：',
  '  node scripts/build-installer.mjs [选项]',
  '',
  '选项：',
  '  --target <列表>         portable-update | linux-deb | linux-tar | win-zip | win-iss | macos-dmg | all',
  '                          可用逗号分隔一次出多个包，默认 portable-update',
  '  --node-bin <路径>       内嵌本机 Node 可执行文件（本地测试秒出包）',
  '  --node-version <版本>   未传 --node-bin 时下载官方 Node 并校验 SHASUMS256.txt，默认 ' + DEFAULT_NODE_VERSION,
  '  --out-dir <目录>        产物目录，默认 release',
  '  --platform <平台>       覆盖目标平台：linux / win32 / darwin',
  '  --arch <架构>           覆盖目标架构：x64 / arm64',
  '  --no-self-check         跳过「脱离原仓库独立运行」自检',
  '  --keep-work             保留中间目录（release/.work）便于排查',
  '  --help                  显示本帮助',
  '',
  '示例：',
  '  node scripts/build-installer.mjs --target=portable-update',
  '  node scripts/build-installer.mjs --target=linux-deb,linux-tar,portable-update',
  '  node scripts/build-installer.mjs --target=win-iss,win-zip --node-version=22.14.0',
  '',
].join('\n');

// ---------------------------------------------------------------------------
// 前置校验
// ---------------------------------------------------------------------------

function assertBuildOutputs() {
  const missing = [];
  for (const relative of REQUIRED_BUILD_OUTPUTS) {
    const absolute = path.join(ROOT, relative);
    if (!exists(absolute) || fs.readdirSync(absolute).length === 0) missing.push(relative);
  }
  if (missing.length > 0) {
    fail('缺少构建产物：' + missing.join('、') + '\n  请先执行 pnpm install && pnpm build 再打包。');
  }
}

function readVersion() {
  const manifest = readJson(path.join(ROOT, 'package.json'));
  const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!version) fail('根 package.json 缺少 version 字段');
  return version;
}

// ---------------------------------------------------------------------------
// 生产依赖：解析 + 扁平实体拷贝（不留悬空软链）
// ---------------------------------------------------------------------------

function resolvePackageDir(fromDir, name) {
  let current = path.resolve(fromDir);
  for (let depth = 0; depth < 16; depth += 1) {
    const candidate = path.join(current, 'node_modules', name);
    if (exists(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * 收集运行期真正需要的生产依赖。
 *
 * 从桌面端与工作区包出发逐层读取 dependencies，解析成实体目录；
 * optional / peer 依赖解析不到只告警，不阻断打包。
 */
function collectRuntimeDependencies() {
  const collected = new Map();
  const pending = [];
  const entryManifests = RUNTIME_ENTRY_PACKAGES.concat(WORKSPACE_PACKAGES.map((name) => 'packages/' + name));
  for (const relative of entryManifests) {
    const baseDir = path.join(ROOT, relative);
    const manifest = readJson(path.join(baseDir, 'package.json'));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      pending.push({ name, baseDir, optional: false });
    }
  }

  while (pending.length > 0) {
    const item = pending.shift();
    if (collected.has(item.name)) continue;
    if (item.name.startsWith('@cardradar/')) continue;
    const resolved = resolvePackageDir(item.baseDir, item.name);
    if (resolved === null) {
      if (item.optional) {
        warn('跳过解析不到的依赖：' + item.name);
        continue;
      }
      fail('无法解析生产依赖 ' + item.name + '，请先执行 pnpm install');
    }
    const manifest = readJson(path.join(resolved, 'package.json'));
    collected.set(item.name, { name: item.name, dir: resolved, version: manifest.version ?? '0.0.0' });
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (!collected.has(name)) pending.push({ name, baseDir: resolved, optional: false });
    }
    for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
      if (!collected.has(name)) pending.push({ name, baseDir: resolved, optional: true });
    }
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      if (!collected.has(name)) pending.push({ name, baseDir: resolved, optional: true });
    }
  }

  return Array.from(collected.values()).sort((left, right) => left.name.localeCompare(right.name));
}

/** 只保留运行期需要的字段，避免把 workspace 协议与开发脚本带进发行包。 */
function trimManifest(manifest, extra) {
  const kept = {};
  for (const key of ['name', 'version', 'type', 'description', 'license', 'main', 'types', 'exports', 'engines']) {
    if (manifest[key] !== undefined) kept[key] = manifest[key];
  }
  return Object.assign(kept, extra ?? {});
}

// ---------------------------------------------------------------------------
// app/ 暂存目录
// ---------------------------------------------------------------------------

/**
 * 把运行必需的东西整理成一个自包含的 app/ 目录。
 *
 * 目录结构与仓库一致（app/packages/local-db/dist 等），因为本地价格库用
 * path.resolve(import.meta.dirname, 上三级) 推导仓库根，再据此定位 client-web 静态产物；
 * 结构一旦偏移，工作台静态页就会 404。@cardradar/* 只放极小的入口桩指回 packages/，
 * 既保证上面的根目录推导正确，又不用复制两份实现。
 */
function stageApp(appDir, version) {
  removeDir(appDir);

  for (const name of WORKSPACE_PACKAGES) {
    const source = path.join(ROOT, 'packages', name);
    copyTree(path.join(source, 'dist'), path.join(appDir, 'packages', name, 'dist'));
    writeJson(
      path.join(appDir, 'packages', name, 'package.json'),
      trimManifest(readJson(path.join(source, 'package.json'))),
    );
  }

  copyTree(path.join(ROOT, 'apps', 'desktop', 'dist'), path.join(appDir, 'apps', 'desktop', 'dist'));
  writeJson(path.join(appDir, 'apps', 'desktop', 'package.json'), {
    name: '@cardradar/desktop',
    version,
    private: true,
    type: 'module',
    description: 'CardRadar 本地桌面端：仅监听 127.0.0.1 的本地服务与工作台入口',
    main: './dist/sidecar.js',
    types: './dist/sidecar.d.ts',
    bin: { cardradar: './dist/cli.js' },
  });

  copyTree(path.join(ROOT, 'apps', 'client-web', 'dist'), path.join(appDir, 'apps', 'client-web', 'dist'));

  const dependencies = collectRuntimeDependencies();
  for (const dependency of dependencies) {
    copyTree(dependency.dir, path.join(appDir, 'node_modules', dependency.name));
  }
  log('已整理生产依赖 ' + dependencies.length + ' 个（扁平实体拷贝，无软链）');

  for (const name of WORKSPACE_PACKAGES) {
    const stubDir = path.join(appDir, 'node_modules', '@cardradar', name);
    const packageJson = readJson(path.join(ROOT, 'packages', name, 'package.json'));
    writeJson(path.join(stubDir, 'package.json'), {
      name: '@cardradar/' + name,
      version: String(packageJson.version ?? version),
      type: 'module',
      private: true,
      main: './index.js',
      exports: { '.': './index.js' },
    });
    writeText(
      path.join(stubDir, 'index.js'),
      '// 转出口：真实实现位于 app/packages/' + name + '/dist，根目录推导依赖这个位置。\n' +
        "export * from '../../../packages/" + name + "/dist/index.js';\n",
    );
  }

  return appDir;
}

function buildPortableMarker(version, layout) {
  const portableUpdate = layout === 'portable-update';
  return {
    product: PRODUCT,
    packageName: PACKAGE_ID,
    version,
    channel: 'stable',
    entry: portableUpdate ? 'apps/desktop/dist/cli.js' : 'app/apps/desktop/dist/cli.js',
    runtime: portableUpdate ? 'process.execPath' : 'runtime/node',
    appDir: portableUpdate ? '.' : 'app',
    layout,
    builtAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 内嵌 Node.js 运行时
// ---------------------------------------------------------------------------

function nodeDistPlatform(platform) {
  if (platform === 'win32') return 'win';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

function resolveNodeBinary(nodeBin, binaryName) {
  if (!exists(nodeBin)) fail('--node-bin 指向的文件不存在：' + nodeBin);
  const stats = fs.statSync(nodeBin);
  if (stats.isFile()) return nodeBin;
  if (stats.isDirectory()) {
    for (const candidate of [binaryName, path.join('bin', binaryName)]) {
      const absolute = path.join(nodeBin, candidate);
      if (exists(absolute)) return absolute;
    }
  }
  fail('--node-bin 既不是可执行文件也不是含 ' + binaryName + ' 的目录：' + nodeBin);
  return '';
}

function parseShasum(text, fileName) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(trimmed);
    if (match && match[2].trim() === fileName) return match[1].toLowerCase();
  }
  return null;
}

/** 带重试的 GET：nodejs.org 偶尔抽风，CI 上重试三次比整体失败划算。 */
async function fetchWithRetry(url, attempts) {
  const limit = attempts ?? 3;
  let lastError = null;
  for (let index = 0; index < limit; index += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (response.ok) return response;
      lastError = new Error('HTTP ' + response.status);
    } catch (error) {
      lastError = error;
    }
    if (index + 1 < limit) await new Promise((resolve) => setTimeout(resolve, 1000 * (index + 1)));
  }
  fail('下载失败（已重试 ' + limit + ' 次）：' + url + ' → ' + (lastError ? lastError.message : '未知错误'));
  return null;
}

async function fetchText(url) {
  const response = await fetchWithRetry(url);
  return response.text();
}

async function downloadFile(url, target) {
  const response = await fetchWithRetry(url);
  const buffer = Buffer.from(await response.arrayBuffer());
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, buffer);
  return buffer.length;
}

function extractArchive(archive, targetDir) {
  ensureDir(targetDir);
  const tarResult = run('tar', ['-xf', archive, '-C', targetDir], { allowFail: true });
  if (tarResult.status === 0) return;
  // bsdtar 在 Windows / macOS 上能直接读 zip；Linux 上退回 unzip。
  if (archive.endsWith('.zip')) {
    const unzipResult = run('unzip', ['-q', '-o', archive, '-d', targetDir], { allowFail: true });
    if (unzipResult.status === 0) return;
  }
  if (isWindows()) {
    const psResult = run(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath "' + archive + '" -DestinationPath "' + targetDir + '" -Force',
      ],
      { allowFail: true },
    );
    if (psResult.status === 0) return;
  }
  fail('解压失败：' + path.basename(archive));
}

/**
 * 准备内嵌 Node 运行时。
 *
 * --node-bin 直接复刻本机二进制；否则按官方 dist 目录下载对应平台的压缩包，
 * 先核对 SHASUMS256.txt 里的官方摘要再解压，摘要对不上绝不解压。
 */
async function prepareNodeRuntime(options, workDir) {
  const binaryName = options.platform === 'win32' ? 'node.exe' : 'node';
  const runtimeDir = path.join(workDir, 'runtime');
  ensureDir(runtimeDir);
  const target = path.join(runtimeDir, binaryName);

  if (options.nodeBin) {
    const source = resolveNodeBinary(options.nodeBin, binaryName);
    copyFile(source, target, true);
    log('已内嵌本地 Node 运行时：' + source);
    return target;
  }

  const version = options.nodeVersion;
  const distPlatform = nodeDistPlatform(options.platform);
  const suffix = options.platform === 'win32' ? 'zip' : 'tar.gz';
  const fileName = 'node-v' + version + '-' + distPlatform + '-' + options.arch + '.' + suffix;
  const baseUrl = NODE_DIST_BASE + '/v' + version + '/';

  log('下载官方 Node 运行时：' + baseUrl + fileName);
  const shasums = await fetchText(baseUrl + 'SHASUMS256.txt');
  const expected = parseShasum(shasums, fileName);
  if (expected === null) fail('SHASUMS256.txt 里没有 ' + fileName + ' 的官方摘要');

  const downloadsDir = path.join(workDir, 'downloads');
  const archivePath = path.join(downloadsDir, fileName);
  const size = await downloadFile(baseUrl + fileName, archivePath);
  const actual = sha256File(archivePath);
  if (actual !== expected) {
    fail('Node 压缩包 SHA-256 校验失败：期望 ' + expected + '，实际 ' + actual);
  }
  log('已下载 ' + humanSize(size) + '，SHA-256 校验通过');

  const extractDir = path.join(downloadsDir, 'extract');
  removeDir(extractDir);
  extractArchive(archivePath, extractDir);
  // 官方 tar.gz 里二进制在 bin/node，Windows zip 里是根目录的 node.exe，两处都要兼容。
  const nested = path.join(extractDir, 'node-v' + version + '-' + distPlatform + '-' + options.arch);
  let unpacked = null;
  for (const candidate of [path.join(nested, binaryName), path.join(nested, 'bin', binaryName)]) {
    if (exists(candidate)) {
      unpacked = candidate;
      break;
    }
  }
  if (unpacked === null) fail('压缩包里找不到 ' + binaryName + '：' + fileName);
  copyFile(unpacked, target, true);
  log('已内嵌 Node ' + version + '（' + distPlatform + '-' + options.arch + '）');
  return target;
}

// ---------------------------------------------------------------------------
// 自检：产物必须能脱离原仓库独立运行
// ---------------------------------------------------------------------------

function selfCheck(nodeBinary, appDir, version, workDir) {
  const entry = path.join(appDir, 'apps', 'desktop', 'dist', 'cli.js');
  if (!exists(entry)) fail('缺省入口缺失：' + entry);
  const sandbox = path.join(workDir, 'self-check');
  ensureDir(sandbox);
  const result = run(nodeBinary, [entry, '--version'], { cwd: sandbox, allowFail: true });
  const printed = String(result.stdout).trim().split('\n').pop().trim();
  if (result.status !== 0 || printed !== version) {
    const detail = String(result.stderr || result.stdout).trim();
    fail(
      '自检失败：app/apps/desktop/dist/cli.js --version 输出「' +
        printed +
        '」，期望「' +
        version +
        '」' +
        (detail ? '\n' + detail : ''),
    );
  }
  log('自检通过：app/apps/desktop/dist/cli.js --version → ' + printed + '（工作目录在仓库外）');
}

// ---------------------------------------------------------------------------
// 压缩
// ---------------------------------------------------------------------------

/** 打包成 <目录名>/... 的 tar.gz（用户解压后得到干净的一层目录）。 */
function createTarGz(sourceDir, outFile) {
  ensureDir(path.dirname(outFile));
  run('tar', ['-czf', outFile, '-C', path.dirname(sourceDir), path.basename(sourceDir)]);
  return outFile;
}

/** 打包成归档根目录下直接是文件内容的 tar.gz（一键更新解压后要能直接找到入口）。 */
function createFlatTarGz(sourceDir, outFile) {
  ensureDir(path.dirname(outFile));
  const entries = fs.readdirSync(sourceDir);
  if (entries.length === 0) fail('待打包目录为空：' + sourceDir);
  run('tar', ['-czf', outFile, '-C', sourceDir].concat(entries));
  return outFile;
}

function createZip(sourceDir, outFile) {
  ensureDir(path.dirname(outFile));
  const zipResult = run('zip', ['-r', '-q', outFile, path.basename(sourceDir)], {
    cwd: path.dirname(sourceDir),
    allowFail: true,
  });
  if (zipResult.status === 0) return outFile;
  if (isWindows()) {
    const psResult = run(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // 传目录本身（而不是目录下所有文件），保证 zip 里同样是 CardRadar/... 这一层。
        'Compress-Archive -Path "' + sourceDir + '" -DestinationPath "' + outFile + '" -Force',
      ],
      { allowFail: true },
    );
    if (psResult.status === 0) return outFile;
  }
  fail('压缩失败（本机缺少 zip / PowerShell）：' + path.basename(outFile));
  return outFile;
}

/** 把 app/、runtime/ 与启动脚本装进一个可分发的目录。 */
function stageDistribution(dir, options, layout, extraFiles) {
  removeDir(dir);
  ensureDir(dir);
  copyTree(path.join(options.workDir, 'app'), path.join(dir, 'app'));
  copyTree(path.join(options.workDir, 'runtime'), path.join(dir, 'runtime'));
  writeJson(path.join(dir, PORTABLE_MARKER), buildPortableMarker(options.version, layout));
  for (const file of extraFiles) {
    const absolute = path.join(dir, file.name);
    writeText(absolute, file.content);
    if (file.executable === true) chmodExecutable(absolute);
  }
  return dir;
}

// ---------------------------------------------------------------------------
// 启动脚本与图标
// ---------------------------------------------------------------------------

const LINUX_LAUNCHER = [
  '#!/bin/sh',
  '# CardRadar 卡带雷达启动脚本：用包内自带 Node 运行时拉起本地工作台（不用另装 Node.js）。',
  'set -eu',
  'HERE=$(cd -- "$(dirname -- "$0")" && pwd)',
  'export NODE_USE_ENV_PROXY="' + '$' + '{NODE_USE_ENV_PROXY:-1}"',
  'exec "$HERE/runtime/node" "$HERE/app/apps/desktop/dist/cli.js" --open "$@"',
  '',
].join('\n');

const LINUX_DESKTOP_ENTRY_INSTALLER = [
  '#!/bin/sh',
  '# 把 CardRadar 注册进当前用户的应用程序菜单（不需要 root）。',
  'set -eu',
  'HERE=$(cd -- "$(dirname -- "$0")" && pwd)',
  'APPS_DIR="$HOME/.local/share/applications"',
  'ICON_DIR="$HOME/.local/share/icons/hicolor/512x512/apps"',
  'mkdir -p "$APPS_DIR" "$ICON_DIR"',
  'if [ -f "$HERE/cardradar.png" ]; then cp -f "$HERE/cardradar.png" "$ICON_DIR/cardradar.png"; fi',
  'cat > "$APPS_DIR/cardradar.desktop" <<DESKTOP',
  '[Desktop Entry]',
  'Type=Application',
  'Name=CardRadar 卡带雷达',
  'Comment=Switch/Switch 2 卡带比价与拼多多自动领券工作台',
  'Exec="$HERE/CardRadar"',
  'Icon=cardradar',
  'Terminal=false',
  'Categories=Utility;Network;',
  'DESKTOP',
  'chmod +x "$APPS_DIR/cardradar.desktop" 2>/dev/null || true',
  'echo "已注册应用菜单快捷方式：$APPS_DIR/cardradar.desktop"',
  '',
].join('\n');

const WINDOWS_CMD_LAUNCHER = [
  '@echo off',
  'rem CardRadar 卡带雷达：用包内自带 Node 运行时拉起本地工作台（不用另装 Node.js）。',
  'setlocal',
  'set "HERE=%~dp0"',
  'if not defined NODE_USE_ENV_PROXY set "NODE_USE_ENV_PROXY=1"',
  'start "" "%HERE%runtime\\node.exe" "%HERE%app\\apps\\desktop\\dist\\cli.js" --open %*',
  '',
].join('\r\n');

const WINDOWS_VBS_LAUNCHER = [
  "' CardRadar 卡带雷达：无命令行黑框启动（WScript 直接拉起包内 Node 运行时）。",
  'Option Explicit',
  'Dim shell, fso, here, nodeExe, entry',
  'Set shell = CreateObject("WScript.Shell")',
  'Set fso = CreateObject("Scripting.FileSystemObject")',
  'here = fso.GetParentFolderName(WScript.ScriptFullName)',
  'nodeExe = here & "\\runtime\\node.exe"',
  'entry = here & "\\app\\apps\\desktop\\dist\\cli.js"',
  'shell.CurrentDirectory = here',
  'shell.Run """" & nodeExe & """ """ & entry & """ --open", 0, False',
  '',
].join('\r\n');

const PORTABLE_LAUNCHER_JS = [
  '#!/usr/bin/env node',
  '/**',
  ' * CardRadar 便携更新包入口。',
  ' *',
  ' * 一键更新会把便携包解压到 ~/.cardradar/updates/releases/<版本>/ 并重启到这个文件；',
  ' * 这里只做一件事：用当前 Node 进程（安装包内嵌的运行时）拉起真正的 CLI。',
  ' */',
  "import { spawn } from 'node:child_process';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  'const here = path.dirname(fileURLToPath(import.meta.url));',
  "const entry = path.join(here, 'apps', 'desktop', 'dist', 'cli.js');",
  "const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit' });",
  "child.on('error', (error) => {",
  "  console.error('[cardradar] 启动失败：' + error.message);",
  '  process.exit(1);',
  '});',
  "child.on('exit', (code) => process.exit(code === null ? 0 : code));",
  '',
].join('\n');

const MACOS_LAUNCHER = [
  '#!/bin/sh',
  '# CardRadar 卡带雷达：从 .app 包内拉起本地工作台。',
  'set -eu',
  'HERE=$(cd -- "$(dirname -- "$0")/../Resources" && pwd)',
  'export NODE_USE_ENV_PROXY="' + '$' + '{NODE_USE_ENV_PROXY:-1}"',
  'exec "$HERE/runtime/node" "$HERE/app/apps/desktop/dist/cli.js" --open "$@"',
  '',
].join('\n');

const DEB_CONTROL_EXTRA = [
  'Section: utils',
  'Priority: optional',
  'Homepage: https://cardradar.cc',
  'Description: Switch/Switch 2 卡带比价与拼多多自动领券工作台',
  ' 本地只读价格库、券包试算、心愿单提醒与卡带收藏回血账本，全部在本机完成；',
  ' 只监听 127.0.0.1，不下单、不支付、不兑积分。安装包已内嵌 Node 22 运行时，',
  ' 不需要另外安装 Node.js。',
];

function readIconPng() {
  const file = path.join(ROOT, ICON_PNG);
  if (!exists(file)) fail('缺少应用图标：' + ICON_PNG);
  const buffer = fs.readFileSync(file);
  if (buffer.length < 8 || buffer[0] !== 0x89 || buffer.toString('ascii', 1, 4) !== 'PNG') {
    fail('应用图标不是合法的 PNG：' + ICON_PNG);
  }
  return buffer;
}

/**
 * 用纯 Node 写出标准 Windows .ico（PNG-in-ICO）。
 *
 * 文件头 6 字节 + 目录项 16 字节 + 原始 PNG 数据。目录项里宽高写 0 表示 256x256，
 * Windows Vista 之后与 Inno Setup 6 都原生支持这种 PNG 压缩图标，系统会按需缩放，
 * 因此直接复用仓库里的 512x512 原图，不引入任何图像处理依赖。
 */
function buildIco(pngBuffer) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry[0] = 0;
  entry[1] = 0;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(header.length + entry.length, 12);

  return Buffer.concat([header, entry, pngBuffer]);
}

/** 极简 .icns：ic09 条目就是 512x512 PNG，macOS 10.7+ 原生支持。 */
function buildIcns(pngBuffer) {
  const entryHeader = Buffer.alloc(8);
  entryHeader.write('ic09', 0, 4, 'ascii');
  entryHeader.writeUInt32BE(entryHeader.length + pngBuffer.length, 4);
  const body = Buffer.concat([entryHeader, pngBuffer]);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(header.length + body.length, 4);
  return Buffer.concat([header, body]);
}

// ---------------------------------------------------------------------------
// 目标：轻量便携更新包
// ---------------------------------------------------------------------------

function buildPortableUpdate(options) {
  const staging = path.join(options.workDir, PACKAGE_ID + '-' + options.version + '-portable');
  removeDir(staging);
  ensureDir(staging);

  // 摊平到归档根目录：更新引擎解压后要能直接在根上找到 cardradar.js。
  copyChildren(path.join(options.workDir, 'app'), staging);
  writeText(path.join(staging, 'cardradar.js'), PORTABLE_LAUNCHER_JS);
  chmodExecutable(path.join(staging, 'cardradar.js'));
  writeJson(path.join(staging, 'package.json'), {
    name: PACKAGE_ID,
    version: options.version,
    private: true,
    type: 'module',
    description: 'CardRadar 便携更新包（工作台一键更新用，不含 Node 运行时）',
    license: 'MIT',
    main: './cardradar.js',
    bin: { cardradar: './cardradar.js' },
  });
  writeJson(path.join(staging, PORTABLE_MARKER), buildPortableMarker(options.version, 'portable-update'));

  const outFile = path.join(options.outDir, PACKAGE_ID + '-' + options.version + '-portable.tar.gz');
  createFlatTarGz(staging, outFile);
  const size = fs.statSync(outFile).size;
  if (size > PORTABLE_LIMIT_BYTES) {
    fail(
      '便携更新包 ' +
        humanSize(size) +
        ' 超过国内镜像 50MB 上限，请检查是否误把运行时或开发依赖打了进去',
    );
  }
  return { file: outFile, size };
}

// ---------------------------------------------------------------------------
// 目标：Linux（tar.gz 便携包 + deb 安装包）
// ---------------------------------------------------------------------------

/** Debian 架构名映射：Node 的 x64 → amd64，arm64 → arm64。 */
function debArchitecture(arch) {
  return arch === 'arm64' ? 'arm64' : 'amd64';
}

function debFileName(options) {
  return PACKAGE_ID + '_' + options.version + '_' + debArchitecture(options.arch) + '.deb';
}

function linuxReadme(options) {
  const version = options.version;
  const debFile = debFileName(options);
  return [
    'CardRadar 卡带雷达 ' + version + '（Linux x64 便携版）',
    '',
    '这个包已经自带 Node.js 22 运行时，不需要另外安装 Node.js，也不需要联网装依赖。',
    '',
    '1. 终端里直接运行：./CardRadar',
    '2. 想进应用菜单：./install-desktop-entry.sh（只写当前用户目录，不需要 root）',
    '3. 数据目录：~/.cardradar，不再用了直接删掉这个包即可',
    '',
    '也可以安装 ' + debFile + ' 走系统安装：',
    '  sudo dpkg -i ' + debFile,
    '  cardradar',
    '',
    '本机只跑价格库与工作台，服务固定监听 127.0.0.1，不下单、不支付、不兑积分。',
    '',
  ].join('\n');
}

function buildLinuxTree(options) {
  const staging = path.join(options.workDir, 'linux', PRODUCT);
  const files = [
    { name: 'CardRadar', content: LINUX_LAUNCHER, executable: true },
    { name: 'install-desktop-entry.sh', content: LINUX_DESKTOP_ENTRY_INSTALLER, executable: true },
    { name: 'README.txt', content: linuxReadme(options) },
  ];
  stageDistribution(staging, options, 'linux-tar', files);
  fs.writeFileSync(path.join(staging, 'cardradar.png'), readIconPng());
  return staging;
}

function buildLinuxTar(options) {
  const staging = buildLinuxTree(options);
  const outFile = path.join(options.outDir, PACKAGE_ID + '-' + options.version + '-linux-x64.tar.gz');
  createTarGz(staging, outFile);
  return { file: outFile, size: fs.statSync(outFile).size };
}

function debControlText(options, installRoot) {
  return [
    'Package: ' + PACKAGE_ID,
    'Version: ' + options.version,
    'Architecture: ' + debArchitecture(options.arch),
    'Maintainer: CardRadar <opensource@cardradar.cc>',
    'Installed-Size: ' + Math.ceil(dirSize(installRoot) / 1024),
  ]
    .concat(DEB_CONTROL_EXTRA)
    .join('\n')
    .concat('\n');
}

function debBinLauncher() {
  return [
    '#!/bin/sh',
    '# CardRadar 卡带雷达：安装到 /opt/cardradar-client，用包内自带 Node 运行时启动。',
    'set -eu',
    'exec /opt/cardradar-client/runtime/node /opt/cardradar-client/app/apps/desktop/dist/cli.js --open "$@"',
    '',
  ].join('\n');
}

function debDesktopEntry() {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=CardRadar 卡带雷达',
    'Comment=Switch/Switch 2 卡带比价与拼多多自动领券工作台',
    'Exec=/usr/bin/cardradar',
    'Icon=cardradar',
    'Terminal=false',
    'Categories=Utility;Network;',
    'StartupWMClass=CardRadar',
    '',
  ].join('\n');
}

/**
 * .deb 安装布局：
 *   /opt/cardradar-client/{app,runtime,cardradar-portable.json}
 *   /usr/bin/cardradar
 *   /usr/share/applications/cardradar.desktop
 *   /usr/share/icons/hicolor/512x512/apps/cardradar.png
 */
function buildLinuxDeb(options) {
  if (!commandExists('dpkg-deb')) {
    fail('本机没有 dpkg-deb，无法生成 .deb（Debian/Ubuntu 请先 sudo apt install dpkg）');
  }
  const debRoot = path.join(options.workDir, 'deb-root');
  removeDir(debRoot);
  const installRoot = path.join(debRoot, 'opt', PACKAGE_ID);

  copyTree(path.join(options.workDir, 'app'), path.join(installRoot, 'app'));
  copyTree(path.join(options.workDir, 'runtime'), path.join(installRoot, 'runtime'));
  writeJson(path.join(installRoot, PORTABLE_MARKER), buildPortableMarker(options.version, 'linux-deb'));

  const binFile = path.join(debRoot, 'usr', 'bin', 'cardradar');
  writeText(binFile, debBinLauncher());
  chmodExecutable(binFile);

  const desktopFile = path.join(debRoot, 'usr', 'share', 'applications', 'cardradar.desktop');
  writeText(desktopFile, debDesktopEntry());

  const iconDir = path.join(debRoot, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  ensureDir(iconDir);
  fs.writeFileSync(path.join(iconDir, 'cardradar.png'), readIconPng());

  writeText(path.join(debRoot, 'DEBIAN', 'control'), debControlText(options, installRoot));

  const outFile = path.join(options.outDir, debFileName(options));
  ensureDir(path.dirname(outFile));
  const build = run('dpkg-deb', ['--build', '--root-owner-group', debRoot, outFile], { allowFail: true });
  if (build.status !== 0) {
    const retry = run('dpkg-deb', ['--build', debRoot, outFile], { allowFail: true });
    if (retry.status !== 0) {
      fail('dpkg-deb 打包失败：' + String(build.stderr || build.stdout).trim());
    }
  }
  return { file: outFile, size: fs.statSync(outFile).size };
}

// ---------------------------------------------------------------------------
// 目标：Windows（便携 zip + Inno Setup 安装程序）
// ---------------------------------------------------------------------------

function windowsReadme(version) {
  return [
    'CardRadar 卡带雷达 ' + version + '（Windows x64 便携版）',
    '',
    '这个包已经自带 Node.js 22 运行时，不需要另外安装 Node.js。',
    '',
    '· 双击 CardRadar.vbs 启动（不会弹出命令行黑框）',
    '· 想固定到开始菜单/任务栏：右键 CardRadar.vbs -> 发送到 -> 桌面快捷方式',
    '· 数据目录：%USERPROFILE%\\.cardradar',
    '',
    '也可以运行 CardRadar-Setup-' + version + '-win-x64.exe 走安装向导，安装完自动创建',
    '桌面与开始菜单快捷方式、写入卸载注册表，并可以在最后一页直接启动。',
    '',
    '本机只跑价格库与工作台，服务固定监听 127.0.0.1，不下单、不支付、不兑积分。',
    '',
  ].join('\r\n');
}

function innoSetupScript(options) {
  const outputBase = PRODUCT + '-Setup-' + options.version + '-win-x64';
  return [
    '; CardRadar 卡带雷达 Windows 安装程序（Inno Setup 6）。',
    '; 由 scripts/build-installer.mjs 生成，直接 iscc CardRadar.iss 即可编译。',
    '',
    '#define MyAppName "CardRadar 卡带雷达"',
    '#define MyAppVersion "' + options.version + '"',
    '#define MyAppPublisher "CardRadar"',
    '#define MyAppURL "https://cardradar.cc"',
    '#define MyAppExeName "CardRadar.vbs"',
    '#define MyAppId "{{8D3B6C42-9F2A-4C1B-9E4C-2B7E5A1D4F67}"',
    '',
    '[Setup]',
    'AppId={#MyAppId}',
    'AppName={#MyAppName}',
    'AppVersion={#MyAppVersion}',
    'AppVerName={#MyAppName} {#MyAppVersion}',
    'AppPublisher={#MyAppPublisher}',
    'AppPublisherURL={#MyAppURL}',
    'AppSupportURL={#MyAppURL}',
    'AppUpdatesURL={#MyAppURL}',
    'DefaultDirName={autopf}\\CardRadar',
    'DefaultGroupName=CardRadar',
    'DisableProgramGroupPage=yes',
    'OutputDir=.',
    'OutputBaseFilename=' + outputBase,
    'SetupIconFile=CardRadar.ico',
    'UninstallDisplayIcon={app}\\CardRadar.ico',
    'Compression=lzma2/max',
    'SolidCompression=yes',
    'WizardStyle=modern',
    'ArchitecturesAllowed=x64compatible',
    'ArchitecturesInstallIn64BitMode=x64compatible',
    'PrivilegesRequired=lowest',
    'MinVersion=10.0',
    '',
    '; 优先中文向导；编译机没有中文语言文件时自动退回英文，保证 iscc 一定能过。',
    '#define ChineseIsl AddBackslash(CompilerPath) + "Languages\\ChineseSimplified.isl"',
    '[Languages]',
    '#if FileExists(ChineseIsl)',
    'Name: "chinesesimp"; MessagesFile: "compiler:Languages\\ChineseSimplified.isl"',
    '#endif',
    'Name: "english"; MessagesFile: "compiler:Default.isl"',
    '',
    '[Tasks]',
    'Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"',
    '',
    '[Files]',
    'Source: "app\\*"; DestDir: "{app}\\app"; Flags: ignoreversion recursesubdirs createallsubdirs',
    'Source: "runtime\\node.exe"; DestDir: "{app}\\runtime"; Flags: ignoreversion',
    'Source: "CardRadar.vbs"; DestDir: "{app}"; Flags: ignoreversion',
    'Source: "CardRadar.cmd"; DestDir: "{app}"; Flags: ignoreversion',
    'Source: "CardRadar.ico"; DestDir: "{app}"; Flags: ignoreversion',
    'Source: "' + PORTABLE_MARKER + '"; DestDir: "{app}"; Flags: ignoreversion',
    'Source: "README.txt"; DestDir: "{app}"; Flags: ignoreversion isreadme',
    '',
    '[Icons]',
    'Name: "{group}\\CardRadar 卡带雷达"; Filename: "{app}\\{#MyAppExeName}"; IconFilename: "{app}\\CardRadar.ico"',
    'Name: "{group}\\卸载 CardRadar"; Filename: "{uninstallexe}"',
    'Name: "{autodesktop}\\CardRadar 卡带雷达"; Filename: "{app}\\{#MyAppExeName}"; IconFilename: "{app}\\CardRadar.ico"; Tasks: desktopicon',
    '',
    '[Registry]',
    'Root: HKCU; Subkey: "Software\\CardRadar"; ValueType: string; ValueName: "InstallPath"; ValueData: "{app}"; Flags: uninsdeletekey',
    'Root: HKCU; Subkey: "Software\\CardRadar"; ValueType: string; ValueName: "Version"; ValueData: "{#MyAppVersion}"',
    '',
    '[Run]',
    'Filename: "{app}\\{#MyAppExeName}"; Description: "立即启动 CardRadar 卡带雷达"; Flags: nowait postinstall skipifsilent',
    '',
  ].join('\r\n');
}

function buildWindowsTree(options, withInstallerScript) {
  const staging = path.join(options.workDir, 'windows', PRODUCT);
  const files = [
    { name: 'CardRadar.vbs', content: WINDOWS_VBS_LAUNCHER },
    { name: 'CardRadar.cmd', content: WINDOWS_CMD_LAUNCHER },
    { name: 'README.txt', content: windowsReadme(options.version) },
  ];
  stageDistribution(staging, options, 'win-portable', files);
  fs.writeFileSync(path.join(staging, 'CardRadar.ico'), buildIco(readIconPng()));
  // Inno Setup 6 只有在 .iss 带 UTF-8 BOM 时才按 UTF-8 解析；没有 BOM 会把中文
  // 向导文案读成 ANSI 乱码，所以这里显式写 U+FEFF。
  if (withInstallerScript) {
    writeText(path.join(staging, 'CardRadar.iss'), '\uFEFF' + innoSetupScript(options));
  }
  return staging;
}

function buildWindowsZip(options, withInstallerScript) {
  const staging = buildWindowsTree(options, withInstallerScript === true);
  const outFile = path.join(options.outDir, PRODUCT + '-' + options.version + '-win-x64-portable.zip');
  createZip(staging, outFile);
  return { file: outFile, size: fs.statSync(outFile).size };
}

function findIscc() {
  const named = ['iscc', 'ISCC.exe'];
  for (const candidate of named) {
    const probe = spawnSync(candidate, ['/?'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (!probe.error) return candidate;
  }
  const absolute = [
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
    '/usr/local/bin/iscc',
    '/usr/bin/iscc',
  ];
  for (const candidate of absolute) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function buildWindowsInnoSetup(options) {
  const staging = buildWindowsTree(options, true);
  const scriptFile = path.join(staging, 'CardRadar.iss');
  const compiledName = PRODUCT + '-Setup-' + options.version + '-win-x64.exe';
  const iscc = findIscc();
  const results = [];

  if (iscc === null) {
    warn('本机没有 iscc（Inno Setup 6）：已生成完整脚本但未编译安装程序。');
    warn('  编译方式：把 CardRadar.iss 放到解压后的便携包根目录，在 Windows 上执行 iscc CardRadar.iss');
    const scriptCopy = path.join(options.outDir, 'CardRadar.iss');
    copyFile(scriptFile, scriptCopy);
    results.push({ file: scriptCopy, size: fs.statSync(scriptCopy).size, compiled: false });
  } else {
    run(iscc, [scriptFile]);
    const built = path.join(staging, compiledName);
    if (!exists(built)) fail('iscc 执行成功但没有找到产物：' + compiledName);
    const outFile = path.join(options.outDir, compiledName);
    copyFile(built, outFile);
    results.push({ file: outFile, size: fs.statSync(outFile).size, compiled: true });
  }

  // 同一轮里显式要求了 win-zip 时不再重复出包，避免同一个 zip 打两遍。
  if (!options.targets.includes('win-zip')) results.push(buildWindowsZip(options, false));
  return results;
}

// ---------------------------------------------------------------------------
// 目标：macOS（CardRadar.app + dmg）
// ---------------------------------------------------------------------------

function macInfoPlist(options) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key>',
    '  <string>CardRadar</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>' + PRODUCT_DISPLAY_NAME + '</string>',
    '  <key>CFBundleIdentifier</key>',
    '  <string>' + BUNDLE_ID + '</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>' + options.version + '</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>' + options.version + '</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>CardRadar</string>',
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>11.0</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '  <key>LSApplicationCategoryType</key>',
    '  <string>public.app-category.utilities</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function macReadme(version) {
  return [
    'CardRadar 卡带雷达 ' + version + '（macOS 免装 Node.js 版）',
    '',
    '把 CardRadar.app 拖进「应用程序」文件夹即可；首次打开如被系统拦下，右键 -> 打开。',
    '应用已内嵌 Node.js 22 运行时，不需要另外安装 Node.js。',
    '数据目录：~/.cardradar',
    '',
  ].join('\n');
}

function buildMacosApp(options) {
  const appBundle = path.join(options.workDir, PRODUCT + '.app');
  removeDir(appBundle);
  const contents = path.join(appBundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  ensureDir(resources);

  writeText(path.join(contents, 'Info.plist'), macInfoPlist(options));

  const executable = path.join(contents, 'MacOS', 'CardRadar');
  writeText(executable, MACOS_LAUNCHER);
  chmodExecutable(executable);

  copyTree(path.join(options.workDir, 'app'), path.join(resources, 'app'));
  copyTree(path.join(options.workDir, 'runtime'), path.join(resources, 'runtime'));
  fs.writeFileSync(path.join(resources, 'AppIcon.icns'), buildIcns(readIconPng()));
  writeJson(path.join(resources, PORTABLE_MARKER), buildPortableMarker(options.version, 'macos-dmg'));
  return appBundle;
}

function buildMacosDmg(options) {
  // hdiutil 不认 --version（会以非 0 退出），用 info 探测，避免在 macOS CI 上误判。
  if (!commandExists('hdiutil', ['info'])) {
    fail('本机没有 hdiutil，无法生成 .dmg（请在 macOS 上执行，或改用 --target=portable-update）');
  }
  const appBundle = buildMacosApp(options);
  const staging = path.join(options.workDir, 'dmg');
  removeDir(staging);
  ensureDir(staging);
  fs.cpSync(appBundle, path.join(staging, PRODUCT + '.app'), { recursive: true, dereference: true });
  writeText(path.join(staging, '安装说明.txt'), macReadme(options.version));

  const outFile = path.join(options.outDir, PRODUCT + '-' + options.version + '-macos-' + options.arch + '.dmg');
  ensureDir(path.dirname(outFile));
  run('hdiutil', ['create', '-volname', PRODUCT, '-srcfolder', staging, '-ov', '-format', 'UDZO', outFile]);
  return { file: outFile, size: fs.statSync(outFile).size };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }

  const targets = resolveTargets(args);
  assertBuildOutputs();

  const version = readVersion();
  const platform = resolvePlatform(targets, args);
  const options = {
    version,
    targets,
    platform,
    arch: resolveArch(platform, args),
    nodeBin: typeof args['node-bin'] === 'string' ? path.resolve(args['node-bin']) : null,
    nodeVersion: resolveNodeVersion(args),
    outDir: path.resolve(ROOT, typeof args['out-dir'] === 'string' ? args['out-dir'] : 'release'),
    selfCheck: args['no-self-check'] !== true,
    keepWork: args['keep-work'] === true,
  };
  options.workDir = path.join(options.outDir, '.work');

  log('版本 ' + version + '，目标 ' + targets.join(' / ') + '，平台 ' + platform + '-' + options.arch);
  ensureDir(options.outDir);
  removeDir(options.workDir);
  ensureDir(options.workDir);

  const appDir = path.join(options.workDir, 'app');
  stageApp(appDir, version);

  const needsRuntime = targets.some((target) => target !== 'portable-update');
  let runtimeBinary = process.execPath;
  if (needsRuntime) runtimeBinary = await prepareNodeRuntime(options, options.workDir);

  if (options.selfCheck) {
    if (needsRuntime && platform !== process.platform) {
      warn('目标平台 ' + platform + ' 与当前宿主平台不同，跳过独立运行自检（请在目标系统上验收）');
    } else {
      selfCheck(runtimeBinary, appDir, version, options.workDir);
    }
  }

  const results = [];
  for (const target of targets) {
    if (target === 'portable-update') {
      results.push(Object.assign({ target }, buildPortableUpdate(options)));
    } else if (target === 'linux-tar') {
      results.push(Object.assign({ target }, buildLinuxTar(options)));
    } else if (target === 'linux-deb') {
      results.push(Object.assign({ target }, buildLinuxDeb(options)));
    } else if (target === 'win-zip') {
      results.push(Object.assign({ target }, buildWindowsZip(options, false)));
    } else if (target === 'win-iss') {
      for (const item of buildWindowsInnoSetup(options)) results.push(Object.assign({ target }, item));
    } else if (target === 'macos-dmg') {
      results.push(Object.assign({ target }, buildMacosDmg(options)));
    } else {
      fail('未实现的目标：' + target);
    }
  }

  if (!options.keepWork) removeDir(options.workDir);

  console.log('');
  log('产物清单（目标平台 ' + options.platform + '-' + options.arch + '）：');
  for (const result of results) {
    const digest = result.compiled === false ? '（未编译，等待 iscc）' : 'sha256=' + sha256File(result.file);
    console.log('  ' + path.relative(ROOT, result.file) + '  ' + humanSize(result.size) + '  ' + digest);
  }
  console.log('');
}

main().catch((error) => {
  console.error('[package] 打包失败：' + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
