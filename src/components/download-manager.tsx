'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { db, type DownloadTaskEntry } from '@/lib/db';
import {
  PauseResumeController,
  clearDownloadChunks,
  runDownloadJob,
  supportsChunkCache,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import { loadDownloadSettings, saveDownloadSettings } from '@/lib/download-settings';
import { detectSavingCapability, pickSaveTarget, type SaveTarget } from '@/lib/download-saver';
import {
  acquireDownloadTaskLock,
  findInterruptedDownloadTaskIds,
  isDownloadTaskLocked,
  type DownloadTaskLock,
} from '@/lib/download-task-lock';
import { findUnfinishedDownloadTask, hasActiveDownloadTasks } from '@/lib/download-task-state';
import { Switch } from './settings-shared';
import { useAppStore } from '@/lib/store';

/**
 * 全局下载管理器（UI 采用本站 Drawer 模式）：
 * - 入口：header 下载图标 + 播放页「下载本集」（均派发 window 事件）；
 * - 并发：全局最多同时进行 3 个任务，其余排队（waiting）；
 * - 断点：已下载分片写入 Cache Storage（网络层断点）；
 *   保存目标（FS Access / 内存）活不过页面刷新，恢复时由用户点击「继续」重新选择。
 */

const MAX_CONCURRENT_DOWNLOADS = 3;
/** 进度落库节流间隔：整集动辄上千分片，逐片「写库 + 全量查询 + setState」会把长任务页面拖垮 */
const PROGRESS_PERSIST_INTERVAL_MS = 1000;
const ADD_TASK_EVENT = 'libretv:add-download';
const SHOW_MANAGER_EVENT = 'libretv:show-download-manager';
export const DOWNLOADS_UPDATED_EVENT = 'libretv:downloads-updated';

export interface AddDownloadPayload {
  url: string;
  title: string;
  format?: 'TS' | 'MP4';
}

/** 运行中的任务句柄（不进持久化） */
interface RunningHandle {
  abort: AbortController;
  pause: PauseResumeController;
  target: SaveTarget;
  lock: DownloadTaskLock;
  /** 任务链结束（成功/失败/中止）后 resolve，取消时用来等在途 cache.put 收尾 */
  settled: Promise<void>;
}

export function DownloadManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [tasks, setTasks] = useState<DownloadTaskEntry[]>([]);
  const tasksRef = useRef<DownloadTaskEntry[]>([]);
  const activeDownloads = hasActiveDownloadTasks(tasks);
  const [capability, setCapability] = useState<'fs-access' | 'memory'>('memory');
  const [chunkCache, setChunkCache] = useState(true);
  const [proxy, setProxy] = useState(false);
  const serverProxyDisabled = useAppStore((s) => s.serverProxyDisabled);
  const running = useRef(new Map<string, RunningHandle>());
  const starting = useRef(new Set<string>());
  // 防止同一 URL 在保存位置选择器尚未关闭时被连点两次重复入队
  const addingUrls = useRef(new Set<string>());
  // 保存目标（文件句柄/内存目标）和任务锁都只活在当前标签页：
  // 刷新后句柄失效、锁由浏览器自动释放，因此不能放进 IndexedDB。
  const targets = useRef(new Map<string, SaveTarget>());
  const locks = useRef(new Map<string, DownloadTaskLock>());

  const refreshSeq = useRef(0);

  const publishTasks = useCallback((next: DownloadTaskEntry[]) => {
    tasksRef.current = next;
    setTasks(next);
  }, []);

  const refresh = useCallback(() => {
    const seq = ++refreshSeq.current;
    void db.downloads.orderBy('createdAt').reverse().toArray().then((next) => {
      // 多次刷新并发返回时只采用最后一次，避免旧快照把新建任务或新状态盖回去
      if (seq !== refreshSeq.current) return;
      publishTasks(next);
    });
  }, [publishTasks]);

  const updateEntry = useCallback(
    async (id: string, patch: Partial<DownloadTaskEntry>) => {
      const updatedAt = Date.now();
      // 先同步更新内存副本：下载期间关掉抽屉再点下载按钮时，要立刻识别出已有任务
      publishTasks(
        tasksRef.current.map((t) => (t.id === id ? { ...t, ...patch, updatedAt } : t))
      );
      await db.downloads.update(id, { ...patch, updatedAt });
      refresh();
    },
    [publishTasks, refresh]
  );

  /**
   * 把「状态还写着 downloading/waiting、但实际上没有任何标签页持有任务锁」的任务
   * 重置为 paused。页面刷新/关闭会销毁 JS 上下文并自动释放 Web Lock，重新打开站点时
   * 这些任务必须给用户一个明确的「继续」入口，而不是永远停在下载中。
   */
  const reconcileOrphans = useCallback(async (): Promise<number> => {
    const all = await db.downloads.orderBy('createdAt').toArray();
    const ownedIds = new Set<string>([
      ...running.current.keys(),
      ...starting.current,
      ...locks.current.keys(),
    ]);
    const interrupted = await findInterruptedDownloadTaskIds(all, { ownedIds });
    if (!interrupted.length) return 0;
    const now = Date.now();
    await Promise.all(
      interrupted.map((id) => db.downloads.update(id, { status: 'paused', updatedAt: now }))
    );
    return interrupted.length;
  }, []);

  // 页面挂载即读一次任务列表并检查孤儿任务，不用等用户打开下载抽屉
  useEffect(() => {
    refresh();
    void (async () => {
      try {
        const recovered = await reconcileOrphans();
        if (recovered > 0) {
          toast(`有 ${recovered} 个下载任务因页面刷新或关闭而暂停，可在下载管理中点「继续」续传`, 'info');
        }
      } finally {
        refresh();
      }
    })();
  }, [reconcileOrphans, refresh, toast]);

  // 下载设置在挂载时读取：抽屉关闭时 header / 播放页也会派发入队事件，
  // 若只在打开抽屉时才读，关闭状态下加入的任务会漏掉用户的中转偏好
  useEffect(() => {
    const stored = loadDownloadSettings().proxy;
    setProxy(serverProxyDisabled ? false : stored);
  }, [serverProxyDisabled]);

  // —— 任务启动：保存目标已在入队/继续时选好 → runDownloadJob ——
  const startTask = useCallback(
    async (entry: DownloadTaskEntry) => {
      if (running.current.has(entry.id) || starting.current.has(entry.id)) return;
      starting.current.add(entry.id);
      try {
        const target = targets.current.get(entry.id);
        if (!target) {
          // 刷新恢复的排队任务没有保存目标，不能自动开跑——否则会下完分片后才在写出阶段失败
          if (entry.status === 'waiting' || entry.status === 'downloading') {
            await updateEntry(entry.id, { status: 'paused' });
          }
          return;
        }

        let lock = locks.current.get(entry.id);
        if (!lock) {
          const acquired = await acquireDownloadTaskLock(entry.id);
          if (!acquired) return; // 另一个标签页持有该任务
          lock = acquired;
          locks.current.set(entry.id, lock);
        }

        if (running.current.has(entry.id)) return;
        const abort = new AbortController();
        const pause = new PauseResumeController();
        const handle: RunningHandle = {
          abort,
          pause,
          target,
          lock,
          settled: Promise.resolve(),
        };
        running.current.set(entry.id, handle);

        // 进度：UI 走本地 state 实时刷新，落库按固定间隔节流。整集动辄上千分片，
        // 逐片 updateEntry（写库 + 全量查询 + setState）会让页面越下越卡，
        // 极端情况下长任务被浏览器判定为无响应
        let lastPersistAt = 0;
        const onProgress = (p: DownloadProgress) => {
          const status = p.status === 'done' ? 'completed' : p.status === 'error' ? 'error' : 'downloading';
          // 暂停后仍可能有在途分片完成回调；不能把已暂停状态写回 downloading
          const effectiveStatus = status === 'downloading' && pause.getPaused() ? 'paused' : status;
          const now = Date.now();
          publishTasks(
            tasksRef.current.map((t) =>
              t.id === entry.id
                ? { ...t, finished: p.current, total: p.total, status: effectiveStatus, updatedAt: now }
                : t
            )
          );
          // 状态切换（完成/失败/处理中）必须立刻持久化，纯进度才节流
          if (p.status === 'downloading' && now - lastPersistAt < PROGRESS_PERSIST_INTERVAL_MS) return;
          lastPersistAt = now;
          void db.downloads.update(entry.id, { finished: p.current, total: p.total, status: effectiveStatus, updatedAt: now });
        };

        const job = runDownloadJob({
          taskId: entry.id,
          url: entry.url,
          title: entry.title,
          format: entry.format,
          signal: abort.signal,
          pause,
          // 中转开关在任务启动时取当前值：切换只影响之后开始的任务，
          // 已在跑的任务保持原有链路，不会下到一半换源
          proxy: serverProxyDisabled ? false : proxy,
          onProgress,
          target,
        });

        // 先启动任务再落库下载中，避免刚启动就被取消时留下「任务已删除但仍在跑」的窗口
        void updateEntry(entry.id, { status: 'downloading' });
        handle.settled = job
          .then(async () => {
            // 暂停由 PauseResumeController 阻塞，不会走到这里；走到这里且已 abort 说明是取消
            if (abort.signal.aborted) return;
            await updateEntry(entry.id, { status: 'completed' });
            void clearDownloadChunks(entry.id);
            toast(`《${entry.title}》下载完成`, 'success');
          })
          .catch(async (err: unknown) => {
            if (abort.signal.aborted) return; // 用户取消：状态已在取消处理里写好
            await updateEntry(entry.id, { status: 'error' });
            try {
              await target.abort(); // 释放可能已打开的文件写入流
            } catch {
              /* 已关闭或已失效 */
            }
            // DOMException（如 WebCrypto OperationError）在部分浏览器里 message 为空，
            // 必须回退 name，避免出现「下载失败：」后面什么都没有
            const e = err as { message?: string; name?: string } | null;
            const reason = e?.message || e?.name || String(err || '未知错误');
            toast(`《${entry.title}》下载失败：${reason}`, 'error');
          })
          .finally(async () => {
            // 只清理本次启动对应的句柄，避免旧任务的收尾误删新任务资源
            if (running.current.get(entry.id) === handle) running.current.delete(entry.id);
            if (targets.current.get(entry.id) === target) targets.current.delete(entry.id);
            if (locks.current.get(entry.id) === lock) {
              locks.current.delete(entry.id);
              await lock.release();
            }
            scheduleNext();
          });
      } finally {
        starting.current.delete(entry.id);
      }
    },
    // scheduleNext 刻意不进依赖：它与 startTask 相互引用，进依赖会让回调每帧重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [publishTasks, toast, updateEntry, proxy, serverProxyDisabled]
  );

  // —— 全局并发调度：只统计真正在跑的句柄（暂停的让出带宽/并发槽） ——
  const scheduleNext = useCallback(() => {
    void (async () => {
      const activeCount = Array.from(running.current.values()).filter((h) => !h.pause.getPaused()).length;
      const available = MAX_CONCURRENT_DOWNLOADS - activeCount - starting.current.size;
      if (available <= 0) return;
      const all = await db.downloads.orderBy('createdAt').toArray();
      const waiting = all.filter(
        (t) =>
          t.status === 'waiting' &&
          !running.current.has(t.id) &&
          !starting.current.has(t.id) &&
          targets.current.has(t.id)
      );
      for (const t of waiting.slice(0, available)) {
        void startTask(t);
      }
    })();
  }, [startTask]);

  // —— 事件：新增任务（用户手势内触发，可安全弹文件选择器） ——
  // 监听器必须常驻：播放页「下载本集」在抽屉关闭时也会派发事件，
  // 若仅 isOpen 时注册，事件会凭空丢失——toast 提示了入队，实际什么都没发生
  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddDownloadPayload>).detail;
      if (!detail?.url || !detail?.title) return;
      // 无 Cache Storage（HTTP 访问 / 老浏览器）时下载必然失败——分片无处暂存。
      // 在入队这一步就讲清楚，别让用户等到任务跑到一半才看到报错
      if (!supportsChunkCache()) {
        toast('当前环境不支持下载缓存（需通过 HTTPS 访问），无法下载', 'error');
        return;
      }

      // 同一集已有未结束任务时不重复创建：用户关掉下载管理后再点「下载本集」，
      // 应重新打开下载管理查看进度，而不是又弹一次保存位置、建一条重复任务。
      // 必须在任何 await 之前同步判断，否则文件选择器会先于去重弹出来。
      if (findUnfinishedDownloadTask(tasksRef.current, detail.url) || addingUrls.current.has(detail.url)) {
        requestShowDownloadManager();
        return;
      }
      addingUrls.current.add(detail.url);

      void (async () => {
        try {
          const format = detail.format ?? 'MP4';
          const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const entry: DownloadTaskEntry = {
            id,
            url: detail.url,
            title: detail.title,
            format,
            status: 'waiting',
            finished: 0,
            total: 0,
            errorNum: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          // 用户手势内预选保存目标（FS Access 弹窗必须在手势内）。
          // 每个任务单独保存目标，不能共用一个全局槽——否则队列里后加入的任务会覆盖前一个。
          let target: SaveTarget;
          try {
            target = await pickSaveTarget(`${detail.title}.${format.toLowerCase()}`);
          } catch (err) {
            if (err instanceof Error && err.message.includes('取消')) toast('已取消下载', 'info');
            else toast(`无法选择保存位置：${err instanceof Error ? err.message : String(err)}`, 'error');
            return;
          }

          // 文件选择期间其他标签页也可能刚建了同地址任务；选定后再查一次库，
          // 避免跨标签页重复下载同一集（先释放刚选的目标，不留空文件写入流）。
          const duplicate = findUnfinishedDownloadTask(await db.downloads.toArray(), detail.url);
          if (duplicate) {
            await target.abort();
            refresh();
            requestShowDownloadManager();
            toast('该视频已有未完成的下载任务，已打开下载管理', 'info');
            return;
          }

          // 入队即占锁：排队中的任务也算「有主」，避免另一个标签页把它当成刷新遗留任务回收
          const lock = await acquireDownloadTaskLock(id);
          if (!lock) {
            await target.abort();
            toast('该下载任务正在其他标签页运行', 'error');
            return;
          }
          targets.current.set(id, target);
          locks.current.set(id, lock);

          try {
            await db.downloads.put(entry);
          } catch (err) {
            targets.current.delete(id);
            locks.current.delete(id);
            await lock.release();
            await target.abort();
            toast(`创建下载任务失败：${err instanceof Error ? err.message : String(err)}`, 'error');
            return;
          }
          publishTasks([entry, ...tasksRef.current.filter((t) => t.id !== id)]);
          refresh();
          scheduleNext();
          // 入队成功后主动弹出下载管理：任务进度与「下载期间不要退出」提示都在这里
          requestShowDownloadManager();
          toast(`《${detail.title}》已加入下载队列，下载期间请勿刷新或关闭页面`, 'success', {
            duration: 5000,
          });
        } finally {
          addingUrls.current.delete(detail.url);
        }
      })();
    };

    window.addEventListener(ADD_TASK_EVENT, onAdd);
    return () => {
      window.removeEventListener(ADD_TASK_EVENT, onAdd);
    };
  }, [publishTasks, refresh, scheduleNext, toast]);

  // 下载/排队期间刷新、关页或跳外链前由浏览器确认，尽量防止误操作中断；
  // 站内 Next.js 路由切换不会卸载全局下载管理器，任务会继续，不会触发这里。
  useEffect(() => {
    if (!activeDownloads) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome 旧实现只在 returnValue 非空时弹确认框
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [activeDownloads]);

  // 抽屉打开时：刷新保存能力与任务列表，并启动排队中的任务
  useEffect(() => {
    if (!isOpen) return;
    setCapability(detectSavingCapability());
    setChunkCache(supportsChunkCache());
    // 顺带重读下载设置：多标签页下另一处改了开关也能同步过来
    setProxy(serverProxyDisabled ? false : loadDownloadSettings().proxy);
    void (async () => {
      try {
        // 另一个标签页可能在抽屉关闭期间被关闭/刷新，打开时再回收一次孤儿任务
        await reconcileOrphans();
      } finally {
        refresh();
        scheduleNext();
      }
    })();
  }, [isOpen, reconcileOrphans, refresh, scheduleNext, serverProxyDisabled]);

  const onToggleProxy = (next: boolean) => {
    // 以落库结果为准回写 state：存储不可用（隐私模式）时 UI 不能假装已保存
    setProxy(saveDownloadSettings({ proxy: next }).proxy);
    toast(
      next ? '已开启下载中转，新任务经服务器转发' : '已关闭下载中转，新任务直连源站',
      'info'
    );
  };

  const onPauseResume = async (entry: DownloadTaskEntry) => {
    const handle = running.current.get(entry.id);
    if (handle) {
      if (entry.status === 'downloading') {
        handle.pause.pause();
        await updateEntry(entry.id, { status: 'paused' });
        scheduleNext(); // 让出并发槽给排队中的任务
        return;
      }
      if (entry.status === 'paused') {
        // 同一标签页内暂停的句柄还在：直接恢复，不需要重选保存位置
        const active = Array.from(running.current.values()).filter(
          (h) => h !== handle && !h.pause.getPaused()
        ).length;
        if (active >= MAX_CONCURRENT_DOWNLOADS) {
          toast(`同时下载任务已达 ${MAX_CONCURRENT_DOWNLOADS} 个，请先暂停或等待其他任务完成`, 'error');
          return;
        }
        handle.pause.resume();
        await updateEntry(entry.id, { status: 'downloading' });
        return;
      }
    }

    if (entry.status === 'waiting' && targets.current.has(entry.id)) {
      // 本标签页的排队任务仍有保存目标：不重选位置，直接让调度器检查是否有空槽
      scheduleNext();
      const active = Array.from(running.current.values()).filter((h) => !h.pause.getPaused()).length;
      if (active >= MAX_CONCURRENT_DOWNLOADS) {
        toast(`当前已有 ${MAX_CONCURRENT_DOWNLOADS} 个下载任务在运行，该任务会继续排队`, 'info');
      }
      return;
    }

    if (entry.status === 'paused' || entry.status === 'waiting' || entry.status === 'error') {
      // 无运行句柄（刷新恢复 / 上次失败 / 另一标签页关闭后接管）：必须重新选保存位置。
      // pickSaveTarget 必须在用户点击手势内调用，所以这里前面不能有 await。
      try {
        const target = await pickSaveTarget(`${entry.title}.${entry.format.toLowerCase()}`);
        let lock = locks.current.get(entry.id);
        if (!lock) {
          const acquired = await acquireDownloadTaskLock(entry.id);
          if (!acquired) {
            await target.abort();
            toast('该任务正在其他标签页下载，请在原标签页操作', 'info');
            return;
          }
          lock = acquired;
          locks.current.set(entry.id, lock);
        }
        targets.current.set(entry.id, target);
        await updateEntry(entry.id, { status: 'waiting' });
        scheduleNext();
      } catch (err) {
        if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
      }
      return;
    }

    if (entry.status === 'downloading') {
      // downloading 但本标签页没有句柄：先看是否另一个标签页在跑，避免误改它的状态
      if (!locks.current.has(entry.id) && (await isDownloadTaskLocked(entry.id))) {
        toast('该任务正在其他标签页下载，请在原标签页操作', 'info');
      } else {
        // 兜底：没有运行句柄也没有锁，说明任务已中断，转为已暂停让用户点「继续」
        await updateEntry(entry.id, { status: 'paused' });
      }
    }
  };

  const onCancel = async (entry: DownloadTaskEntry) => {
    const handle = running.current.get(entry.id);
    // 自己持有锁的排队任务没有 handle，是正常状态，不能当成「其他标签页占用」
    if (!handle && !locks.current.has(entry.id) && (await isDownloadTaskLocked(entry.id))) {
      toast('该任务正在其他标签页运行，请在原标签页取消或等待完成', 'info');
      return;
    }
    if (handle) {
      handle.abort.abort();
      // 暂停中的任务卡在 waitIfPaused 上，必须 destroy() 唤醒它才能退出
      handle.pause.destroy();
      await handle.settled;
      try {
        await handle.target.abort();
      } catch {
        /* 已关闭或已失效 */
      }
    } else {
      // 排队中尚未启动的任务没有 handle：手动释放它的保存目标和任务锁
      const queuedTarget = targets.current.get(entry.id);
      if (queuedTarget) {
        targets.current.delete(entry.id);
        try {
          await queuedTarget.abort();
        } catch {
          /* 已关闭或已失效 */
        }
      }
      const queuedLock = locks.current.get(entry.id);
      if (queuedLock) {
        locks.current.delete(entry.id);
        await queuedLock.release();
      }
    }
    await clearDownloadChunks(entry.id);
    await db.downloads.delete(entry.id);
    publishTasks(tasksRef.current.filter((t) => t.id !== entry.id));
    refresh();
    // 终态（已完成/失败）删的是记录而非终止任务；文件已保存在用户选择的位置，不受影响
    toast(
      entry.status === 'completed' || entry.status === 'error'
        ? `《${entry.title}》已删除下载记录`
        : `《${entry.title}》已取消下载`,
      'info'
    );
  };

  const statusLabel: Record<DownloadTaskEntry['status'], string> = {
    waiting: '排队中',
    downloading: '下载中',
    paused: '已暂停',
    completed: '已完成',
    error: '失败',
  };

  const activeRunning = Array.from(running.current.values()).filter((h) => !h.pause.getPaused()).length;

  return (
    <Drawer open={isOpen} onClose={onClose} title="下载管理" width="max-w-lg">
      <div className="space-y-3">
        {activeDownloads && (
          <div
            role="status"
            className="rounded-lg border border-warning/40 bg-warning/10 p-3 flex items-start gap-2.5"
          >
            <Icon name="alert" className="w-4 h-4 text-warning shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium text-warning">下载期间请不要刷新、关闭标签页或离开本站</p>
              <p className="text-xs text-muted leading-relaxed">
                这些操作会中断当前下载；已下载分片会保留，重新打开网站后可在下载管理中点击「继续」续传。
              </p>
            </div>
          </div>
        )}
        <div className="card p-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-content">经服务器中转下载</p>
            <p className="text-xs text-faint">
              {serverProxyDisabled
                ? '管理员已禁用服务器代理，下载只能直连源站。'
                : '直连被跨域 / 防盗链 / 混合内容拦下时开启：整集流量（含分片与密钥）经服务器转发，带宽由部署者承担。仅对之后开始的任务生效。'}
            </p>
          </div>
          <Switch
            checked={proxy}
            onChange={serverProxyDisabled ? () => {} : onToggleProxy}
            label="经服务器中转下载"
            title={serverProxyDisabled ? '管理员已禁用服务器代理' : undefined}
          />
        </div>
        <p className="text-xs text-faint">
          保存能力：{capability === 'fs-access' ? '磁盘直写（边下边存）' : '内存聚合（完成后浏览器下载）'}
          {chunkCache ? ' · 支持断点续传' : ' · 当前环境无断点缓存（需 HTTPS 访问）'} ·
          同时进行 {Math.min(activeRunning, MAX_CONCURRENT_DOWNLOADS)}/{MAX_CONCURRENT_DOWNLOADS} 个任务
        </p>
        {!activeDownloads && tasks.length > 0 && (
          <p className="text-xs text-faint">
            刷新、关闭标签页或跳转站外会中断正在进行的下载；已下载分片会保留，重新打开后点「继续」可续传。
          </p>
        )}
        {tasks.length === 0 && (
          <div className="py-10 text-center text-sm text-faint">
            暂无下载任务。在播放页点击「下载本集」开始。
          </div>
        )}
        {tasks.map((t) => (
          <div key={t.id} className="card p-3 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-content truncate">{t.title}</p>
                <p className="text-xs text-faint">
                  {t.format.toUpperCase()} · {statusLabel[t.status]}
                  {t.status === 'downloading' && t.total > 0 ? ` · ${t.finished}/${t.total} 分片` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {t.status === 'downloading' && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    暂停
                  </button>
                )}
                {(t.status === 'paused' || t.status === 'waiting' || t.status === 'error') && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    继续
                  </button>
                )}
                <button
                  type="button"
                  aria-label="删除下载任务"
                  className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors"
                  onClick={() => void onCancel(t)}
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              </div>
            </div>
            {(t.status === 'downloading' || t.status === 'paused' || t.status === 'completed') && t.total > 0 && (
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className="h-full bg-accent transition-all"
                  style={{ width: `${t.total > 0 ? Math.min(100, Math.round((t.finished / t.total) * 100)) : 0}%` }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </Drawer>
  );
}

/** 播放页等处调用：把一集加入下载队列（必须在用户手势内调用） */
export function enqueueDownload(payload: AddDownloadPayload): void {
  window.dispatchEvent(new CustomEvent(ADD_TASK_EVENT, { detail: payload }));
}

/** header 等处调用：打开下载管理器 */
export function requestShowDownloadManager(): void {
  window.dispatchEvent(new CustomEvent(SHOW_MANAGER_EVENT));
}

/** 全局挂载点：根布局渲染一次，监听打开事件 */
export function GlobalDownloadManager() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onShow = () => setOpen(true);
    window.addEventListener(SHOW_MANAGER_EVENT, onShow);
    return () => window.removeEventListener(SHOW_MANAGER_EVENT, onShow);
  }, []);
  return <DownloadManager isOpen={open} onClose={() => setOpen(false)} />;
}

