import type { DownloadStatus, DownloadTaskEntry } from './db';

/**
 * 下载任务是否仍未结束、需要保留断点缓存。
 * `error` 也包括在内：失败任务已有分片缓存，继续即可续传，不能让下载按钮再建一条
 * 同地址任务把缓存状态搅乱。
 */
const UNFINISHED_DOWNLOAD_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  'waiting',
  'downloading',
  'paused',
  'error',
]);

/** 真正需要防刷新/关闭页面的状态：排队中和下载中 */
const ACTIVE_DOWNLOAD_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  'waiting',
  'downloading',
]);

/** 播放页再次点「下载本集」时，查找同一地址尚未结束的任务（含可续传的暂停/失败任务） */
export function findUnfinishedDownloadTask<T extends Pick<DownloadTaskEntry, 'url' | 'status'>>(
  tasks: ReadonlyArray<T>,
  url: string
): T | undefined {
  return tasks.find((task) => task.url === url && UNFINISHED_DOWNLOAD_STATUSES.has(task.status));
}

/** 是否有任务正在下载/排队；用于页面退出前提醒与下载管理里的常驻提示 */
export function hasActiveDownloadTasks(
  tasks: ReadonlyArray<Pick<DownloadTaskEntry, 'status'>>
): boolean {
  return tasks.some((task) => ACTIVE_DOWNLOAD_STATUSES.has(task.status));
}
