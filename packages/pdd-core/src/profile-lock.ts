/**
 * 跨端本地文件锁。
 *
 * 背景：`dsh-pdd-web-assistant`、`dsh-cardradar` 插件、桌面端 sidecar 与本地 CLI
 * 共用同一份浏览器 Profile（`~/.cardradar/profile/`）。两个进程同时驱动一个 Profile
 * 会让 Chromium 判定异常登录，甚至写坏 profile 数据库。这里用「原子创建 + 心跳」的
 * 锁文件解决：`wx` 标志保证只有一个进程能创建成功，心跳超时则允许自愈。
 *
 * 锁文件内容：
 * ```json
 * { "pid": 4242, "owner": "dsh-cardradar", "acquiredAt": "...", "heartbeatAt": "...", "token": "..." }
 * ```
 * `token` 是进程内随机串，用于确保 `renew()` / `release()` 只作用于自己持有的锁，
 * 避免 A 进程误删 B 进程刚抢到的锁。
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface ProfileLockInfo {
  pid: number;
  owner: string;
  acquiredAt: string;
  heartbeatAt: string;
  /** 持有者令牌，仅本进程内存中比对，不参与日志展示。 */
  token: string;
}

export interface ProfileLockOptions {
  /** 心跳超时阈值；超过则认为锁已陈旧。默认 90 秒。 */
  staleMs?: number;
  /** 抢锁轮询间隔，默认 200ms。 */
  pollMs?: number;
  /** 抢锁最长等待，默认 0（立即失败）。 */
  waitMs?: number;
  /** 时钟注入，便于测试。 */
  now?: () => Date;
}

export class ProfileLockHeldError extends Error {
  readonly holder: ProfileLockInfo;

  constructor(lockPath: string, holder: ProfileLockInfo) {
    super(`Profile 已被 ${holder.owner}(pid ${holder.pid}) 占用：${lockPath}`);
    this.name = 'ProfileLockHeldError';
    this.holder = holder;
  }
}

export class ProfileLockLostError extends Error {
  constructor(lockPath: string) {
    super(`Profile 锁已不属于当前进程：${lockPath}`);
    this.name = 'ProfileLockLostError';
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但无权发信号，依然算存活。
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseLock(raw: string): ProfileLockInfo | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ProfileLockInfo>;
    if (typeof parsed.pid !== 'number' || typeof parsed.owner !== 'string') return null;
    return {
      pid: parsed.pid,
      owner: parsed.owner,
      acquiredAt: parsed.acquiredAt ?? new Date(0).toISOString(),
      heartbeatAt: parsed.heartbeatAt ?? new Date(0).toISOString(),
      token: parsed.token ?? '',
    };
  } catch {
    return null;
  }
}

export class ProfileLock {
  private readonly lockPath: string;
  private readonly owner: string;
  private readonly staleMs: number;
  private readonly pollMs: number;
  private readonly defaultWaitMs: number;
  private readonly now: () => Date;
  private self: ProfileLockInfo | null = null;
  private ownedIno: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(lockPath: string, owner: string, options: ProfileLockOptions = {}) {
    this.lockPath = path.resolve(lockPath);
    this.owner = owner;
    this.staleMs = options.staleMs ?? 90_000;
    this.pollMs = options.pollMs ?? 200;
    this.defaultWaitMs = options.waitMs ?? 0;
    this.now = options.now ?? (() => new Date());
  }

  get path(): string {
    return this.lockPath;
  }

  /** 读取当前锁（不判断是否陈旧）。 */
  async read(): Promise<ProfileLockInfo | null> {
    try {
      return parseLock(await fsp.readFile(this.lockPath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** 判断锁是否已陈旧：心跳超时，或持有进程已退出。 */
  isStale(info: ProfileLockInfo, now: Date = this.now()): boolean {
    const heartbeat = Date.parse(info.heartbeatAt);
    if (!Number.isFinite(heartbeat)) return true;
    if (now.getTime() - heartbeat > this.staleMs) return true;
    // 同机进程退出后 pid 复用概率低；不同机共享目录时无法判断，交给心跳兜底。
    return !isPidAlive(info.pid);
  }

  private buildInfo(): ProfileLockInfo {
    const at = this.now().toISOString();
    return {
      pid: process.pid,
      owner: this.owner,
      acquiredAt: at,
      heartbeatAt: at,
      token: randomUUID(),
    };
  }

  /** 原子创建锁文件；成功返回锁信息，已存在返回 `null`。 */
  private async createExclusive(info: ProfileLockInfo): Promise<{ info: ProfileLockInfo; ino: number } | null> {
    await fsp.mkdir(path.dirname(this.lockPath), { recursive: true });
    try {
      const handle = await fsp.open(this.lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, 'utf8');
        const stat = await handle.stat();
        return { info, ino: stat.ino };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
  }

  /** 判断无法解析的损坏锁文件是否可以清理（避开刚写入中的空窗期）。 */
  private async isCorruptLockReclaimable(): Promise<boolean> {
    try {
      const stat = await fsp.stat(this.lockPath);
      return this.now().getTime() - stat.mtimeMs >= Math.min(this.staleMs, 1_000);
    } catch {
      return false;
    }
  }

  /** 非阻塞抢锁。 */
  async tryAcquire(): Promise<ProfileLockInfo | null> {
    const mine = this.buildInfo();
    const created = await this.createExclusive(mine);
    if (created) {
      this.self = created.info;
      this.ownedIno = created.ino;
      return created.info;
    }

    const statBefore = await fsp.stat(this.lockPath).catch(() => null);
    const current = await this.read();
    const shouldReclaim =
      (current !== null && this.isStale(current)) ||
      (current === null && statBefore !== null && (await this.isCorruptLockReclaimable()));

    if (shouldReclaim && statBefore) {
      // 再次核对 inode 未被其他进程替换，降低先读后删 TOCTOU 竞态窗口。
      const statConfirm = await fsp.stat(this.lockPath).catch(() => null);
      if (statConfirm && statConfirm.ino === statBefore.ino) {
        await fsp.rm(this.lockPath, { force: true }).catch(() => undefined);
      }
      const retried = await this.createExclusive(mine);
      if (retried) {
        this.self = retried.info;
        this.ownedIno = retried.ino;
        return retried.info;
      }
    }
    return null;
  }

  /**
   * 阻塞抢锁：在 `waitMs` 内轮询，超时抛 `ProfileLockHeldError`。
   * 未传 `options.waitMs` 时采用构造器配置的 `waitMs`（默认 0）。
   */
  async acquire(options: { waitMs?: number } = {}): Promise<ProfileLockInfo> {
    const waitMs = options.waitMs ?? this.defaultWaitMs;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const acquired = await this.tryAcquire();
      if (acquired) return acquired;
      if (Date.now() >= deadline) {
        const holder = (await this.read()) ?? {
          pid: 0,
          owner: 'unknown',
          acquiredAt: new Date(0).toISOString(),
          heartbeatAt: new Date(0).toISOString(),
          token: '',
        };
        throw new ProfileLockHeldError(this.lockPath, holder);
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
  }

  /** 刷新心跳；锁已丢失时抛 `ProfileLockLostError`。 */
  async renew(): Promise<ProfileLockInfo> {
    if (!this.self) throw new ProfileLockLostError(this.lockPath);
    const current = await this.read();
    if (!current || current.token !== this.self.token) throw new ProfileLockLostError(this.lockPath);
    const next: ProfileLockInfo = { ...current, heartbeatAt: this.now().toISOString() };
    const tmp = `${this.lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const stat = await fsp.stat(tmp);
    await fsp.rename(tmp, this.lockPath);
    this.self = next;
    this.ownedIno = stat.ino;
    return next;
  }

  /** 启动自动心跳续租；锁释放或丢失时自动停止。返回手动停止函数。 */
  startHeartbeat(intervalMs = Math.max(1_000, Math.floor(this.staleMs / 3)), onLost?: (error: Error) => void): () => void {
    this.stopHeartbeat();
    const timer = setInterval(() => {
      void this.renew().catch((error: unknown) => {
        this.stopHeartbeat();
        if (onLost && error instanceof Error) onLost(error);
      });
    }, intervalMs);
    timer.unref?.();
    this.heartbeatTimer = timer;
    return () => this.stopHeartbeat();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** 释放锁；只删除自己持有的锁。 */
  async release(): Promise<boolean> {
    this.stopHeartbeat();
    if (!this.self) return false;
    const current = await this.read();
    if (!current || current.token !== this.self.token) {
      this.self = null;
      this.ownedIno = null;
      return false;
    }
    const statNow = await fsp.stat(this.lockPath).catch(() => null);
    if (this.ownedIno != null && statNow && statNow.ino !== this.ownedIno) {
      // 文件已被替换，再次确认 token 才删除。
      const recheck = await this.read();
      if (!recheck || recheck.token !== this.self.token) {
        this.self = null;
        this.ownedIno = null;
        return false;
      }
    }
    await fsp.rm(this.lockPath, { force: true });
    this.self = null;
    this.ownedIno = null;
    return true;
  }
}

/** 便捷包装：拿到锁执行 `fn`，无论成功失败都释放。 */
export async function withProfileLock<T>(
  lockPath: string,
  owner: string,
  fn: (lock: ProfileLock) => Promise<T>,
  options: ProfileLockOptions & { waitMs?: number } = {},
): Promise<T> {
  const lock = new ProfileLock(lockPath, owner, options);
  await lock.acquire({ waitMs: options.waitMs ?? 0 });
  const stopHeartbeat = lock.startHeartbeat();
  try {
    return await fn(lock);
  } finally {
    stopHeartbeat();
    await lock.release();
  }
}

/** 把一段路径/账号信息折叠成稳定短码，便于日志里指代而不泄露原文。 */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** 同步读取锁（供 CLI 报错提示使用）。 */
export function readProfileLockSync(lockPath: string): ProfileLockInfo | null {
  try {
    return parseLock(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}
