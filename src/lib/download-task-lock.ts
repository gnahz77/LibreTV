import type { DownloadStatus } from './db';

/**
 * 下载任务跨标签页协调。
 *
 * 下载任务记录在 IndexedDB（跨标签页共享），但真正执行任务的 fetch、AbortController
 * 和文件写入流只存在于某一个标签页的内存里。页面刷新/关闭后，数据库里的状态可能还停在
 * downloading；必须区分「另一个标签页正在跑」和「原标签页已经消失」。
 *
 * 用 Web Locks 给每个任务加一把以 taskId 命名的锁：任务从入队到结束一直持有，
 * 页面刷新/关闭时浏览器会自动释放。其他标签页只要尝试获取这把锁，就能判断任务
 * 是否真的有主，不需要额外的心跳或租约时间。
 */
const LOCK_PREFIX = 'libretv-download:';

export function downloadTaskLockName(taskId: string): string {
  return `${LOCK_PREFIX}${taskId}`;
}

export interface DownloadTaskLock {
  release(): Promise<void>;
}

function getLockManager(): LockManager | undefined {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : undefined;
}

/**
 * 非阻塞占用任务锁。返回 null 表示另一个标签页正持有该任务。
 * 没有 Web Locks 的环境退化为不互斥（下载本身依赖安全上下文，正常浏览器都支持）。
 */
export async function acquireDownloadTaskLock(
  taskId: string,
  locks: LockManager | undefined = getLockManager()
): Promise<DownloadTaskLock | null> {
  if (!locks) return { release: async () => {} };

  const releaseController = new AbortController();
  let resolveAcquired!: (acquired: boolean) => void;
  const acquired = new Promise<boolean>((resolve) => {
    resolveAcquired = resolve;
  });

  const request = locks.request(
    downloadTaskLockName(taskId),
    { ifAvailable: true },
    async (lock) => {
      if (!lock) {
        resolveAcquired(false);
        return;
      }
      resolveAcquired(true);
      // 一直占着锁，直到调用方 release()（或页面销毁时浏览器自动释放）
      await new Promise<void>((resolve) => {
        if (releaseController.signal.aborted) resolve();
        else releaseController.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  );
  // 请求被浏览器策略拒绝时不能留下永远 pending 的 acquired
  void request.catch(() => resolveAcquired(false));

  if (!(await acquired)) return null;
  return {
    async release() {
      releaseController.abort();
      await request.catch(() => {});
    },
  };
}

/** 探测任务锁是否正被其他页面持有。自己持有锁时不要调用这个函数。 */
export async function isDownloadTaskLocked(
  taskId: string,
  locks: LockManager | undefined = getLockManager()
): Promise<boolean> {
  if (!locks) return false;
  let locked = false;
  try {
    await locks.request(downloadTaskLockName(taskId), { ifAvailable: true }, async (lock) => {
      if (!lock) locked = true;
    });
  } catch {
    return false;
  }
  return locked;
}

export interface DownloadTaskSnapshot {
  id: string;
  status: DownloadStatus;
}

/**
 * 找出「数据库里还写着下载中/排队中，但已经没有任何标签页持有任务锁」的孤儿任务。
 * 有主任务（另一个标签页正在跑或排队）保持原状态，不干扰它。
 */
export async function findInterruptedDownloadTaskIds(
  tasks: ReadonlyArray<DownloadTaskSnapshot>,
  options: { ownedIds?: ReadonlySet<string>; locks?: LockManager } = {}
): Promise<string[]> {
  const interrupted: string[] = [];
  for (const task of tasks) {
    if (task.status !== 'downloading' && task.status !== 'waiting') continue;
    if (options.ownedIds?.has(task.id)) continue;
    if (await isDownloadTaskLocked(task.id, options.locks)) continue;
    interrupted.push(task.id);
  }
  return interrupted;
}
