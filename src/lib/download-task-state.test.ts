import { describe, expect, it } from 'vitest';
import type { DownloadTaskEntry } from './db';
import { findUnfinishedDownloadTask, hasActiveDownloadTasks } from './download-task-state';

const task = (id: string, url: string, status: DownloadTaskEntry['status']) => ({ id, url, status });

describe('download task state', () => {
  it('重复点击下载时命中同一地址未结束的任务，避免重复创建', () => {
    const tasks = [
      task('done', 'https://cdn.example/done.m3u8', 'completed'),
      task('paused', 'https://cdn.example/a.m3u8', 'paused'),
      task('error', 'https://cdn.example/a.m3u8', 'error'),
      task('downloading', 'https://cdn.example/a.m3u8', 'downloading'),
    ];

    expect(findUnfinishedDownloadTask(tasks, 'https://cdn.example/a.m3u8')?.id).toBe('paused');
    expect(findUnfinishedDownloadTask(tasks, 'https://cdn.example/other.m3u8')).toBeUndefined();
  });

  it('已完成任务不阻止重新下载，排队中/下载中才算需要保持页面开启', () => {
    expect(findUnfinishedDownloadTask([task('done', 'u', 'completed')], 'u')).toBeUndefined();
    expect(hasActiveDownloadTasks([task('waiting', 'a', 'waiting')])).toBe(true);
    expect(hasActiveDownloadTasks([task('running', 'a', 'downloading')])).toBe(true);
    expect(hasActiveDownloadTasks([task('paused', 'a', 'paused'), task('done', 'b', 'completed')])).toBe(false);
  });
});
