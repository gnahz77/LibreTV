/* eslint-disable @typescript-eslint/no-explicit-any -- mux.js 无完整类型定义 */
// @ts-expect-error - mux.js 没有完整的 TypeScript 类型定义
import muxjs from 'mux.js';
import { ProgressiveMp4Assembler } from './mp4-progressive';

/**
 * MP4 转封装（基于 mux.js + 普通 MP4 整理）。
 *
 * HLS 的 TS 分片对浏览器不可直接播放，下载产物要做 TS→MP4 转封装：
 * mux.js 的 Transmuxer 每次 flush 产出一段 fMP4（首次含 initSegment），
 * 再交给 ProgressiveMp4Assembler 把 moof/mdat 流式整理成带完整 stbl 采样表的普通 MP4。
 * 这样仍然可以边下载边写文件、不需要聚合整集，同时手机自带播放器也能正常拖动进度条。
 */

/** mux.js 写 mvhd 时用的 movie timescale（90kHz） */
const MOVIE_TIMESCALE = 90_000;
/** ISO BMFF 的「时长未知」哨兵值 */
const UNKNOWN_DURATION = 0xffffffff;

function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeU32(buf: Uint8Array, off: number, value: number): void {
  buf[off] = (value >>> 24) & 0xff;
  buf[off + 1] = (value >>> 16) & 0xff;
  buf[off + 2] = (value >>> 8) & 0xff;
  buf[off + 3] = value & 0xff;
}

function boxType(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

/** 遍历 [start, end) 内的同级 box；遇到 size===1（64 位 largesize）或越界即放弃，避免误改 */
function walkBoxes(
  buf: Uint8Array,
  start: number,
  end: number,
  visit: (type: string, payload: number, boxEnd: number) => void
): void {
  let off = start;
  while (off + 8 <= end) {
    const size = readU32(buf, off);
    if (size < 8 || off + size > end) return;
    visit(boxType(buf, off + 4), off + 8, off + size);
    off += size;
  }
}

/**
 * 把 mux.js 初始化段里的「未知时长」哨兵值替换成真实时长。
 *
 * mux.js 的 `moov` 恒为 `mvhd(0xffffffff)`、`tkhd(0xffffffff)` 和 `mdhd(0xffffffff)`；
 * mvhd/tkhd 用 movie timescale 90000，mdhd 用各轨自己的 timescale（视频 90000 / 音频 44100）。
 * 如果不回填，按 mvhd 读时长会得到 0xFFFFFFFF / 90000 ≈ 47721.86s ≈ 13:15:21；
 * 按 mdhd 读时长则视频/音频各显示 13h/27h，部分手机播放器还会因此把轨道当成无效时长，
 * 出现能顺序播放、但拖动进度条失败的问题。
 *
 * 只处理 version 0（mux.js 实际产物）；version 1 的 8 字节 duration 不改写。
 */
export function patchInitSegmentDuration(init: Uint8Array, seconds: number): Uint8Array {
  if (!Number.isFinite(seconds) || seconds <= 0) return init;
  const ticks = Math.min(Math.round(seconds * MOVIE_TIMESCALE), UNKNOWN_DURATION - 1);
  // 复制一份：initSegment 由 mux.js 内部生成，直接改可能污染其复用缓冲
  const out = init.slice();
  walkBoxes(out, 0, out.length, (type, payload, boxEnd) => {
    if (type !== 'moov') return;
    walkBoxes(out, payload, boxEnd, (childType, childPayload, childEnd) => {
      if (childType === 'mvhd') {
        // payload: version(1) flags(3) creation(4) modification(4) timescale(4) duration(4)
        if (out[childPayload] === 0 && childPayload + 20 <= childEnd) {
          writeU32(out, childPayload + 16, ticks);
        }
        return;
      }
      if (childType !== 'trak') return;
      walkBoxes(out, childPayload, childEnd, (leafType, leafPayload, leafEnd) => {
        if (leafType === 'tkhd') {
          // payload: version(1) flags(3) creation(4) modification(4) track_ID(4) reserved(4) duration(4)
          if (out[leafPayload] === 0 && leafPayload + 24 <= leafEnd) {
            writeU32(out, leafPayload + 20, ticks);
          }
          return;
        }
        if (leafType !== 'mdia') return;
        walkBoxes(out, leafPayload, leafEnd, (mediaType, mediaPayload, mediaEnd) => {
          if (mediaType !== 'mdhd' || out[mediaPayload] !== 0 || mediaPayload + 20 > mediaEnd) return;
          // payload: version(1) flags(3) creation(4) modification(4) timescale(4) duration(4)
          const timescale = readU32(out, mediaPayload + 12) || MOVIE_TIMESCALE;
          const mediaTicks = Math.min(Math.round(seconds * timescale), UNKNOWN_DURATION - 1);
          writeU32(out, mediaPayload + 16, mediaTicks);
        });
      });
    });
  });
  return out;
}

export interface StreamingTransmuxerOptions {
  /** 整集真实时长（秒）；异常空源时作为 moov 时长兜底 */
  durationSeconds?: number;
}

interface TransmuxWriter {
  write(data: Uint8Array): Promise<void>;
  close?(): Promise<void>;
  abort?(): Promise<void>;
}

export class StreamingTransmuxer {
  private transmuxer: any;
  private writer?: TransmuxWriter;
  private assembler?: ProgressiveMp4Assembler;
  private initWritten = false;
  private segmentCount = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private writeError: Error | undefined;
  private durationSeconds: number | undefined;

  constructor(writer?: TransmuxWriter, options?: StreamingTransmuxerOptions) {
    this.writer = writer;
    this.durationSeconds = options?.durationSeconds;
    this.transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
    this.transmuxer.on('data', (segment: any) => {
      try {
        const emitted: Uint8Array[] = [];
        if (!this.initWritten) {
          this.assembler = new ProgressiveMp4Assembler({
            fallbackDurationSeconds: this.durationSeconds,
          });
          emitted.push(...this.assembler.init(new Uint8Array(segment.initSegment)));
          this.initWritten = true;
        }
        emitted.push(...this.assembler!.push(new Uint8Array(segment.data)));
        this.segmentCount += 1;
        this.enqueue(emitted);
      } catch (err) {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      }
    });
  }

  setWriter(writer: TransmuxWriter): void {
    this.writer = writer;
  }

  getSegmentCount(): number {
    return this.segmentCount;
  }

  /** push 一个 TS 分片并立刻 flush 出可写出的 MP4 box */
  async pushAndTransmux(tsData: Uint8Array): Promise<void> {
    this.transmuxer.push(tsData);
    this.transmuxer.flush();
    await this.writeChain;
    this.throwIfWriteError();
  }

  /** 收尾：最后一次 flush，把剩余 mdat 和普通 moov 写出，并关闭写入流 */
  async finish(): Promise<void> {
    this.transmuxer.flush();
    if (this.assembler) {
      try {
        this.enqueue(this.assembler.finish());
      } catch (err) {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      }
    }
    await this.writeChain;
    this.throwIfWriteError();
    await this.writer?.close?.();
  }

  async abort(): Promise<void> {
    try {
      await this.writer?.abort?.();
    } catch { /* 忽略 */ }
  }

  private enqueue(parts: Uint8Array[]): void {
    if (!parts.length) return;
    this.writeChain = this.writeChain
      .then(async () => {
        for (const part of parts) await this.writer?.write(part);
      })
      .catch((err) => {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      });
  }

  private throwIfWriteError(): void {
    if (!this.writeError) return;
    const err = this.writeError;
    this.writeError = undefined;
    throw err;
  }
}

/** 批量转封装：push 全部分片后一次 flush，聚合为普通 MP4 Blob（内存型，适合小体量） */
export function transmuxTSToMP4(tsSegments: Uint8Array[], duration?: number): Blob {
  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
  const assembler = new ProgressiveMp4Assembler({ fallbackDurationSeconds: duration });
  const chunks: Uint8Array[] = [];
  let initialized = false;
  transmuxer.on('data', (segment: any) => {
    if (!initialized) {
      chunks.push(...assembler.init(new Uint8Array(segment.initSegment)));
      initialized = true;
    }
    chunks.push(...assembler.push(new Uint8Array(segment.data)));
  });
  for (const ts of tsSegments) transmuxer.push(ts);
  transmuxer.flush();
  if (initialized) chunks.push(...assembler.finish());
  const parts = chunks.map((c) => c.slice().buffer as ArrayBuffer);
  return new Blob(parts, { type: 'video/mp4' });
}
