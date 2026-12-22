import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadStatus } from './db';
import {
  acquireDownloadTaskLock,
  downloadTaskLockName,
  findInterruptedDownloadTaskIds,
  isDownloadTaskLocked,
} from './download-task-lock';

/**
 * 模拟 Web Locks 的最小实现：
 * - 锁被占用时 ifAvailable=true 立即回调 null；
 * - 回调 pending 期间一直占锁，回调返回后自动释放。
 */
class FakeLockManager {
  private readonly held = new Set<string>();

  async request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => T | Promise<T>
  ): Promise<T> {
    if (this.held.has(name)) {
      if (options.ifAvailable) return callback(null);
      throw new Error('FakeLockManager 只支持 ifAvailable 模式');
    }
    this.held.add(name);
    try {
      return await callback({ name });
    } finally {
      this.held.delete(name);
    }
  }
}

const asLocks = (fake: FakeLockManager): LockManager => fake as unknown as LockManager;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('download task locks', () => {
  it('任务锁名带统一前缀，避免和页面其他 Web Lock 冲突', () => {
    expect(downloadTaskLockName('dl_123')).toBe('libretv-download:dl_123');
  });

  it('同一任务同时只能被一个标签页占用，释放后其他标签页才能获取', async () => {
    const locks = asLocks(new FakeLockManager());

    const first = await acquireDownloadTaskLock('task-1', locks);
    expect(first).not.toBeNull();
    expect(await isDownloadTaskLocked('task-1', locks)).toBe(true);
    expect(await acquireDownloadTaskLock('task-1', locks)).toBeNull();

    await first!.release();

    expect(await isDownloadTaskLocked('task-1', locks)).toBe(false);
    const second = await acquireDownloadTaskLock('task-1', locks);
    expect(second).not.toBeNull();
    await second!.release();
  });

  it('不同任务互不阻塞', async () => {
    const locks = asLocks(new FakeLockManager());
    const a = await acquireDownloadTaskLock('task-a', locks);
    const b = await acquireDownloadTaskLock('task-b', locks);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    await a!.release();
    await b!.release();
  });

  it('没有 Web Locks 时退化为单标签页模式，不阻塞下载', async () => {
    vi.stubGlobal('navigator', {});
    const lock = await acquireDownloadTaskLock('task-1');
    expect(lock).not.toBeNull();
    await lock!.release();
    expect(await isDownloadTaskLocked('task-1')).toBe(false);
  });

  it('回收孤儿任务：只回收无锁的 downloading/waiting，跳过其他标签页持有锁的任务', async () => {
    const locks = asLocks(new FakeLockManager());
    // 另一个标签页正在跑/排队的任务持有锁
    const active = await acquireDownloadTaskLock('active-run', locks);
    const queued = await acquireDownloadTaskLock('active-queue', locks);

    const tasks: Array<{ id: string; status: DownloadStatus }> = [
      { id: 'active-run', status: 'downloading' },
      { id: 'active-queue', status: 'waiting' },
      { id: 'orphan-run', status: 'downloading' },
      { id: 'orphan-queue', status: 'waiting' },
      { id: 'paused', status: 'paused' },
      { id: 'done', status: 'completed' },
      { id: 'failed', status: 'error' },
      { id: 'mine', status: 'downloading' },
    ];

    const orphaned = await findInterruptedDownloadTaskIds(tasks, {
      ownedIds: new Set(['mine']),
      locks,
    });

    expect(orphaned).toEqual(['orphan-run', 'orphan-queue']);
    await active!.release();
    await queued!.release();
  });
});
