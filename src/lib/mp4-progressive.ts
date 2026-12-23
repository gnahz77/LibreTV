/**
 * 把 mux.js 产出的 fMP4 重新整理成普通（非分片）MP4。
 *
 * 为什么要多做这一步：mux.js 的 Transmuxer 只会输出 fragmented MP4（moof + mdat）。
 * 浏览器 MSE 和桌面播放器能顺着 moof 播、也能自己扫碎片快进，但不少手机自带播放器
 * 只会按普通 MP4 的 stbl 采样表寻址——文件能顺序播放、能倍速，拖动进度条却没有任何反应。
 * 手机相册里的离线视频尤其明显。
 *
 * 这里仍然保持流式：每收到一个 mdat 就原样写入输出文件，不把整集聚合在内存里；
 * 只在内存中累计很小的采样表（stsz/stts/ctts/stsc/stco/stss），最后补写一个普通 moov。
 * 输出的 moov 带完整的采样表与关键帧表，手机播放器可以直接按时间/字节定位。
 */

export interface ProgressiveMp4AssemblerOptions {
  /** 某些异常源没有任何采样时，用清单总时长兜底写 moov 时长 */
  fallbackDurationSeconds?: number;
  /** 攒到多少字节的媒体数据再落一个 mdat；测试里会调小 */
  mdatFlushThreshold?: number;
}

interface BoxInfo {
  type: string;
  start: number;
  end: number;
  /** 第一个字节的 payload 偏移（跳过 size/type/largesize） */
  payload: number;
}

interface TrackSample {
  duration: number;
  size: number;
  flags: number;
  cto: number;
}

interface ParsedTrun {
  hasDataOffset: boolean;
  dataOffset: number;
  samples: TrackSample[];
}

interface ParsedTraf {
  trackId: number;
  defaultBaseIsMoof: boolean;
  tfdt?: number;
  truns: ParsedTrun[];
}

interface ParsedMoof {
  start: number;
  trafs: ParsedTraf[];
}

interface PendingChunk {
  trackId: number;
  /** 相对当前待写 mdat payload 起点的偏移 */
  relOffset: number;
  /** 该 trun 第一个样本的源 DTS；用于保留音视频相对起点 */
  firstSourceDts: number;
  samples: TrackSample[];
}

interface ChunkMeta {
  /** 输出文件里的绝对字节偏移 */
  offset: number;
  sampleCount: number;
}

interface DurationRun {
  count: number;
  delta: number;
}

interface TrackState {
  trackId: number;
  handler: string;
  timescale: number;
  isVideo: boolean;
  sizes: number[];
  stts: DurationRun[];
  ctts: number[];
  syncSamples: number[];
  chunks: ChunkMeta[];
  sampleCount: number;
  totalDecode: number;
  /** 从 0 开始的累计解码时长，用来计算 ctts / 首帧展示时间 */
  decodeCursor: number;
  /** 相对于本轨首个 DTS 的最早展示时间（通常是 B 帧延迟） */
  minPtsOffset: number;
  /** 相对于本轨首个 DTS 的最晚展示结束时间 */
  maxPresentationEnd: number;
  /** 首个样本的源时间轴 DTS（tfdt），用于对齐音视频起点 */
  firstSourceDts?: number;
}

const UNKNOWN_DURATION = 0xffffffff;
const MAX_U32 = 0xffffffff;
const DEFAULT_MDAT_FLUSH_BYTES = 8 * 1024 * 1024;

function readU32(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0
  );
}

function readI32(buf: Uint8Array, off: number): number {
  return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
}

function readU64(buf: Uint8Array, off: number): number {
  return readU32(buf, off) * 0x1_0000_0000 + readU32(buf, off + 4);
}

function writeU32(buf: Uint8Array, off: number, value: number): void {
  buf[off] = (value >>> 24) & 0xff;
  buf[off + 1] = (value >>> 16) & 0xff;
  buf[off + 2] = (value >>> 8) & 0xff;
  buf[off + 3] = value & 0xff;
}

function writeU64(buf: Uint8Array, off: number, value: number): void {
  writeU32(buf, off, Math.floor(value / 0x1_0000_0000) >>> 0);
  writeU32(buf, off + 4, value >>> 0);
}

function typeAt(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

function* walkBoxes(buf: Uint8Array, start = 0, end = buf.length): Generator<BoxInfo> {
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(buf, off);
    const type = typeAt(buf, off + 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      size = readU64(buf, off + 8);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) return;
    yield { type, start: off, end: off + size, payload: off + header };
    off += size;
  }
}

function firstBox(buf: Uint8Array, type?: string): BoxInfo | undefined {
  for (const boxInfo of walkBoxes(buf)) {
    if (!type || boxInfo.type === type) return boxInfo;
  }
  return undefined;
}

function childBox(buf: Uint8Array, parent: BoxInfo, type: string): BoxInfo | undefined {
  for (const boxInfo of walkBoxes(buf, parent.payload, parent.end)) {
    if (boxInfo.type === type) return boxInfo;
  }
  return undefined;
}

function rawBox(buf: Uint8Array, boxInfo: BoxInfo): Uint8Array {
  return buf.slice(boxInfo.start, boxInfo.end);
}

function concatParts(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  return boxWithPayload(type, concatParts(parts));
}

function boxWithPayload(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function header(type: string, size: number): Uint8Array {
  const out = new Uint8Array(8);
  writeU32(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  return out;
}

function makeU32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  writeU32(out, 0, value);
  return out;
}


/** 解析 init segment 里的轨道模板；只取后面重建 moov 必需的信息 */
function readTrackTimescale(moov: Uint8Array, trak: BoxInfo): number | undefined {
  const mdia = childBox(moov, trak, 'mdia');
  if (!mdia) return undefined;
  const mdhd = childBox(moov, mdia, 'mdhd');
  if (!mdhd) return undefined;
  const p = mdhd.payload;
  return moov[p] === 1 ? readU32(moov, p + 20) : readU32(moov, p + 12);
}

function readTrackHandler(moov: Uint8Array, trak: BoxInfo): string {
  const mdia = childBox(moov, trak, 'mdia');
  if (!mdia) return '';
  const hdlr = childBox(moov, mdia, 'hdlr');
  if (!hdlr) return '';
  return typeAt(moov, hdlr.payload + 8);
}

function readTrackId(moov: Uint8Array, trak: BoxInfo): number {
  const tkhd = childBox(moov, trak, 'tkhd');
  if (!tkhd) return 0;
  const p = tkhd.payload;
  return moov[p] === 1 ? readU32(moov, p + 20) : readU32(moov, p + 12);
}

function readMovieTimescale(moov: Uint8Array): number {
  const mvhd = Array.from(walkBoxes(moov, 8, moov.length)).find((b) => b.type === 'mvhd');
  if (!mvhd) return 90_000;
  const p = mvhd.payload;
  const ts = moov[p] === 1 ? readU32(moov, p + 20) : readU32(moov, p + 12);
  return ts || 90_000;
}

function parseMoof(buf: Uint8Array, moofBox: BoxInfo): ParsedMoof {
  const trafs: ParsedTraf[] = [];
  for (const moofChild of walkBoxes(buf, moofBox.payload, moofBox.end)) {
    if (moofChild.type !== 'traf') continue;
    let trackId = 0;
    let defaultDuration = 0;
    let defaultSize = 0;
    let defaultFlags = 0;
    let defaultBaseIsMoof = false;
    let tfdt: number | undefined;
    const truns: ParsedTrun[] = [];

    for (const trafChild of walkBoxes(buf, moofChild.payload, moofChild.end)) {
      const p = trafChild.payload;
      if (trafChild.type === 'tfhd') {
        const flags = readU32(buf, p) & 0x00ff_ffff;
        trackId = readU32(buf, p + 4);
        let q = p + 8;
        if (flags & 0x000001) q += 8; // base-data-offset（mux.js 不写；写的是 moof 相对偏移）
        if (flags & 0x000002) q += 4; // sample-description-index
        if (flags & 0x000008) {
          defaultDuration = readU32(buf, q);
          q += 4;
        }
        if (flags & 0x000010) {
          defaultSize = readU32(buf, q);
          q += 4;
        }
        if (flags & 0x000020) {
          defaultFlags = readU32(buf, q);
          q += 4;
        }
        defaultBaseIsMoof = (flags & 0x020000) !== 0;
      } else if (trafChild.type === 'tfdt') {
        const version = buf[p];
        tfdt = version === 1 ? readU64(buf, p + 4) : readU32(buf, p + 4);
      } else if (trafChild.type === 'trun') {
        const flags = readU32(buf, p) & 0x00ff_ffff;
        const version = buf[p];
        const count = readU32(buf, p + 4);
        let q = p + 8;
        let hasDataOffset = false;
        let dataOffset = 0;
        let firstFlags: number | undefined;
        if (flags & 0x000001) {
          hasDataOffset = true;
          dataOffset = readI32(buf, q);
          q += 4;
        }
        if (flags & 0x000004) {
          firstFlags = readU32(buf, q);
          q += 4;
        }
        const samples: TrackSample[] = [];
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration;
          let size = defaultSize;
          let sampleFlags = defaultFlags;
          let cto = 0;
          if (flags & 0x000100) {
            duration = readU32(buf, q);
            q += 4;
          }
          if (flags & 0x000200) {
            size = readU32(buf, q);
            q += 4;
          }
          if (flags & 0x000400) {
            sampleFlags = readU32(buf, q);
            q += 4;
          }
          if (flags & 0x000800) {
            cto = version === 1 ? readI32(buf, q) : readU32(buf, q);
            q += 4;
          }
          if (i === 0 && firstFlags !== undefined) sampleFlags = firstFlags;
          samples.push({ duration, size, flags: sampleFlags, cto });
        }
        truns.push({ hasDataOffset, dataOffset, samples });
      }
    }

    if (trackId) trafs.push({ trackId, defaultBaseIsMoof, tfdt, truns });
  }
  return { start: moofBox.start, trafs };
}

function isSyncSample(flags: number): boolean {
  // ISO BMFF sample_flags 的 bit 16 是 sample_is_non_sync_sample。
  // mux.js 的关键帧 flags=0x02000000，非关键帧带 0x00010000。
  return (flags & 0x0001_0000) === 0;
}

function durationRuns(values: number[]): DurationRun[] {
  const runs: DurationRun[] = [];
  for (const value of values) {
    const last = runs[runs.length - 1];
    if (last && last.delta === value) last.count++;
    else runs.push({ count: 1, delta: value });
  }
  return runs;
}

function makeStts(runs: DurationRun[]): Uint8Array {
  const out = new Uint8Array(16 + runs.length * 8);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'stts'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, runs.length);
  let off = 16;
  for (const run of runs) {
    writeU32(out, off, run.count);
    writeU32(out, off + 4, run.delta);
    off += 8;
  }
  return out;
}

function makeCtts(runs: DurationRun[]): Uint8Array {
  const out = new Uint8Array(16 + runs.length * 8);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'ctts'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, runs.length);
  let off = 16;
  for (const run of runs) {
    writeU32(out, off, run.count);
    writeU32(out, off + 4, run.delta);
    off += 8;
  }
  return out;
}

function makeStsc(chunks: ChunkMeta[]): Uint8Array {
  const entries: Array<{ firstChunk: number; count: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const count = chunks[i].sampleCount;
    if (i === 0 || count !== chunks[i - 1].sampleCount) {
      entries.push({ firstChunk: i + 1, count });
    }
  }
  const out = new Uint8Array(16 + entries.length * 12);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'stsc'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, entries.length);
  let off = 16;
  for (const entry of entries) {
    writeU32(out, off, entry.firstChunk);
    writeU32(out, off + 4, entry.count);
    writeU32(out, off + 8, 1); // 只有一个 stsd 条目
    off += 12;
  }
  return out;
}

function makeStsz(sizes: number[]): Uint8Array {
  const out = new Uint8Array(20 + sizes.length * 4);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'stsz'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, 0); // 每帧大小不同
  writeU32(out, 16, sizes.length);
  let off = 20;
  for (const size of sizes) {
    writeU32(out, off, size);
    off += 4;
  }
  return out;
}

function makeChunkOffsets(chunks: ChunkMeta[]): Uint8Array {
  const use64 = chunks.some((c) => c.offset > MAX_U32);
  const entrySize = use64 ? 8 : 4;
  const out = new Uint8Array(16 + chunks.length * entrySize);
  writeU32(out, 0, out.length);
  const type = use64 ? 'co64' : 'stco';
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, chunks.length);
  let off = 16;
  for (const chunk of chunks) {
    if (use64) writeU64(out, off, chunk.offset);
    else writeU32(out, off, chunk.offset);
    off += entrySize;
  }
  return out;
}

function makeStss(syncSamples: number[]): Uint8Array {
  const out = new Uint8Array(16 + syncSamples.length * 4);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'stss'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, syncSamples.length);
  let off = 16;
  for (const sample of syncSamples) {
    writeU32(out, off, sample);
    off += 4;
  }
  return out;
}

function makeElst(leadInTicks: number, mediaTime: number, mediaDurationTicks: number): Uint8Array {
  const entries = leadInTicks > 0 ? 2 : 1;
  const out = new Uint8Array(16 + entries * 12);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = 'elst'.charCodeAt(i);
  writeU32(out, 8, 0);
  writeU32(out, 12, entries);
  let off = 16;
  if (leadInTicks > 0) {
    // 空编辑：提前开始多少 movie timescale；media_time=-1 表示无媒体
    writeU32(out, off, leadInTicks);
    writeU32(out, off + 4, 0xffff_ffff);
    writeU32(out, off + 8, 0x0001_0000);
    off += 12;
  }
  writeU32(out, off, mediaDurationTicks);
  writeU32(out, off + 4, mediaTime);
  writeU32(out, off + 8, 0x0001_0000);
  return out;
}

function patchRawBoxDuration(raw: Uint8Array, kind: 'mvhd' | 'tkhd' | 'mdhd', duration: number): Uint8Array {
  const out = raw.slice();
  const boxInfo = firstBox(out);
  if (!boxInfo) return out;
  const p = boxInfo.payload;
  const version = out[p];
  const offset =
    kind === 'mvhd' ? (version === 1 ? 24 : 16) : kind === 'tkhd' ? (version === 1 ? 28 : 20) : version === 1 ? 24 : 16;
  if (version === 1) {
    writeU64(out, p + offset, Math.max(0, Math.round(duration)));
  } else {
    writeU32(out, p + offset, Math.min(Math.max(0, Math.round(duration)), UNKNOWN_DURATION - 1));
  }
  return out;
}

function makeEdts(leadInTicks: number, mediaTime: number, mediaDurationTicks: number): Uint8Array {
  return box('edts', makeElst(leadInTicks, mediaTime, mediaDurationTicks));
}

export class ProgressiveMp4Assembler {
  private readonly fallbackDurationSeconds: number;
  private readonly mdatFlushThreshold: number;
  private ftyp?: Uint8Array;
  private sourceMoov?: Uint8Array;
  private movieTimescale = 90_000;
  private tracks = new Map<number, TrackState>();
  private trackOrder: number[] = [];
  private outputPosition = 0;
  private pendingPayloads: Uint8Array[] = [];
  private pendingChunks: PendingChunk[] = [];
  private pendingBytes = 0;
  private initialized = false;
  private finished = false;

  constructor(options: ProgressiveMp4AssemblerOptions = {}) {
    this.fallbackDurationSeconds = options.fallbackDurationSeconds ?? 0;
    this.mdatFlushThreshold = Math.max(1, options.mdatFlushThreshold ?? DEFAULT_MDAT_FLUSH_BYTES);
  }

  /** 输入 mux.js 的 initSegment，返回应立即写出的字节（ftyp） */
  init(initSegment: Uint8Array): Uint8Array[] {
    if (this.initialized) return [];
    const boxes = Array.from(walkBoxes(initSegment));
    const ftypBox = boxes.find((b) => b.type === 'ftyp');
    const moovBox = boxes.find((b) => b.type === 'moov');
    if (!moovBox) throw new Error('MP4 初始化段缺少 moov');
    this.ftyp = ftypBox ? rawBox(initSegment, ftypBox) : box('ftyp', makeU32(0x69736f6d), makeU32(1));
    this.sourceMoov = rawBox(initSegment, moovBox);
    this.movieTimescale = readMovieTimescale(this.sourceMoov);

    for (const trak of walkBoxes(this.sourceMoov, 8, this.sourceMoov.length)) {
      if (trak.type !== 'trak') continue;
      const trackId = readTrackId(this.sourceMoov, trak);
      if (!trackId || this.tracks.has(trackId)) continue;
      const timescale = readTrackTimescale(this.sourceMoov, trak) || 90_000;
      const handler = readTrackHandler(this.sourceMoov, trak);
      this.trackOrder.push(trackId);
      this.tracks.set(trackId, {
        trackId,
        handler,
        timescale,
        isVideo: handler === 'vide',
        sizes: [],
        stts: [],
        ctts: [],
        syncSamples: [],
        chunks: [],
        sampleCount: 0,
        totalDecode: 0,
        decodeCursor: 0,
        minPtsOffset: Number.POSITIVE_INFINITY,
        maxPresentationEnd: 0,
      });
    }
    this.initialized = true;
    this.outputPosition += this.ftyp.length;
    return [this.ftyp];
  }

  /** 输入一次 mux.js 产出的 fMP4 数据（可含多个 moof/mdat），返回可写出的完整 box */
  push(data: Uint8Array): Uint8Array[] {
    if (!this.initialized) throw new Error('MP4 尚未初始化');
    if (this.finished) throw new Error('MP4 已结束，不能再写入片段');
    const emitted: Uint8Array[] = [];
    let pendingMoof: ParsedMoof | undefined;

    for (const boxInfo of walkBoxes(data)) {
      if (boxInfo.type === 'moof') {
        pendingMoof = parseMoof(data, boxInfo);
        continue;
      }
      if (boxInfo.type !== 'mdat' || !pendingMoof) continue;
      const chunks = this.collectMdatChunks(data, pendingMoof, boxInfo);
      if (!chunks.length) {
        pendingMoof = undefined;
        continue;
      }
      const payloadBase = this.pendingBytes;
      const payload = data.subarray(boxInfo.payload, boxInfo.end);
      this.pendingPayloads.push(payload);
      this.pendingBytes += payload.length;
      for (const chunk of chunks) {
        this.pendingChunks.push({
          trackId: chunk.trackId,
          relOffset: payloadBase + chunk.relOffset,
          firstSourceDts: chunk.firstSourceDts,
          samples: chunk.samples,
        });
      }
      pendingMoof = undefined;
      if (this.pendingBytes >= this.mdatFlushThreshold) {
        emitted.push(...this.flushMdat());
      }
    }
    return emitted;
  }

  /** 结束：写出剩余 mdat 和最终普通 moov */
  finish(): Uint8Array[] {
    if (!this.initialized || this.finished) return [];
    this.finished = true;
    const emitted = this.flushMdat();
    const moov = this.buildMoov();
    this.outputPosition += moov.length;
    emitted.push(moov);
    return emitted;
  }

  private collectMdatChunks(
    data: Uint8Array,
    moof: ParsedMoof,
    mdat: BoxInfo
  ): Array<{ trackId: number; relOffset: number; firstSourceDts: number; samples: TrackSample[] }> {
    const payloadStart = mdat.payload;
    const payloadLength = mdat.end - mdat.payload;
    const result: Array<{ trackId: number; relOffset: number; firstSourceDts: number; samples: TrackSample[] }> = [];
    let previousTrafEnd = moof.start;

    for (let i = 0; i < moof.trafs.length; i++) {
      const traf = moof.trafs[i];
      const base = traf.defaultBaseIsMoof || i === 0 ? moof.start : previousTrafEnd;
      let trunCursor = base;
      let decodedCursor = 0;
      const baseDts = traf.tfdt ?? 0;
      for (const trun of traf.truns) {
        const start = trun.hasDataOffset ? base + trun.dataOffset : trunCursor;
        let bytes = 0;
        let duration = 0;
        for (const sample of trun.samples) {
          bytes += sample.size;
          duration += sample.duration;
        }
        const relOffset = start - payloadStart;
        if (relOffset < 0 || relOffset + bytes > payloadLength) {
          throw new Error('MP4 分片数据偏移越界，无法生成普通 MP4');
        }
        if (trun.samples.length && this.tracks.has(traf.trackId)) {
          result.push({
            trackId: traf.trackId,
            relOffset,
            firstSourceDts: baseDts + decodedCursor,
            samples: trun.samples,
          });
        }
        trunCursor = start + bytes;
        decodedCursor += duration;
        previousTrafEnd = Math.max(previousTrafEnd, trunCursor);
      }
    }
    return result;
  }

  private flushMdat(): Uint8Array[] {
    if (!this.pendingBytes) return [];
    const payloadStart = this.outputPosition + 8;
    for (const chunk of this.pendingChunks) {
      const state = this.tracks.get(chunk.trackId);
      if (!state) continue;
      state.chunks.push({ offset: payloadStart + chunk.relOffset, sampleCount: chunk.samples.length });
      for (const sample of chunk.samples) this.appendSample(state, sample, chunk.firstSourceDts);
    }
    const mdatHeader = header('mdat', 8 + this.pendingBytes);
    const parts = [mdatHeader, ...this.pendingPayloads];
    this.outputPosition += 8 + this.pendingBytes;
    this.pendingPayloads = [];
    this.pendingChunks = [];
    this.pendingBytes = 0;
    return parts;
  }

  private appendSample(state: TrackState, sample: TrackSample, chunkFirstSourceDts: number): void {
    if (state.firstSourceDts === undefined) {
      state.firstSourceDts = chunkFirstSourceDts;
    }
    const duration = Math.max(0, sample.duration);
    const cto = state.isVideo ? sample.cto : 0;
    const pts = state.decodeCursor + cto;
    const end = state.decodeCursor + duration + cto;
    if (pts < state.minPtsOffset) state.minPtsOffset = pts;
    if (end > state.maxPresentationEnd) state.maxPresentationEnd = end;
    state.decodeCursor += duration;
    state.totalDecode += duration;
    state.sampleCount++;
    state.sizes.push(sample.size);

    const lastRun = state.stts[state.stts.length - 1];
    if (lastRun && lastRun.delta === duration) lastRun.count++;
    else state.stts.push({ count: 1, delta: duration });

    if (state.isVideo) {
      state.ctts.push(cto);
      if (isSyncSample(sample.flags)) state.syncSamples.push(state.sampleCount);
    }
  }

  private normalizeNegativeCtts(state: TrackState): void {
    if (!state.ctts.some((v) => v < 0)) return;
    const shift = -Math.min(...state.ctts);
    for (let i = 0; i < state.ctts.length; i++) state.ctts[i] += shift;
    if (Number.isFinite(state.minPtsOffset)) state.minPtsOffset += shift;
    state.maxPresentationEnd += shift;
  }

  private trackTiming(state: TrackState): {
    presentationTicks: number;
    mediaTime: number;
    movieDuration: number;
  } {
    const fallback = this.fallbackDurationSeconds > 0 ? Math.round(this.fallbackDurationSeconds * state.timescale) : 0;
    const minPts = state.sampleCount && Number.isFinite(state.minPtsOffset) ? state.minPtsOffset : 0;
    const maxEnd = state.sampleCount ? state.maxPresentationEnd : fallback;
    const presentationTicks = Math.max(0, maxEnd - minPts);
    const movieDuration = Math.max(
      0,
      Math.round((presentationTicks * this.movieTimescale) / (state.timescale || 90_000))
    );
    return { presentationTicks, mediaTime: Math.max(0, minPts), movieDuration };
  }

  private buildMoov(): Uint8Array {
    if (!this.sourceMoov) throw new Error('MP4 缺少 moov');
    const moov = this.sourceMoov;
    for (const id of this.trackOrder) this.normalizeNegativeCtts(this.tracks.get(id)!);

    const timing = new Map<number, { presentationTicks: number; mediaTime: number; movieDuration: number; leadIn: number }>();
    for (const id of this.trackOrder) {
      const state = this.tracks.get(id)!;
      timing.set(id, { ...this.trackTiming(state), leadIn: 0 });
    }

    // 保留不同轨道的相对起点：以最早开始的那条轨为零点，其余轨道用 edts 空编辑补齐。
    let earliestStart = Number.POSITIVE_INFINITY;
    for (const id of this.trackOrder) {
      const state = this.tracks.get(id)!;
      if (!state.sampleCount || state.firstSourceDts === undefined) continue;
      const t = timing.get(id)!;
      const startSeconds = (state.firstSourceDts + t.mediaTime) / (state.timescale || 90_000);
      if (startSeconds < earliestStart) earliestStart = startSeconds;
    }
    if (Number.isFinite(earliestStart)) {
      for (const id of this.trackOrder) {
        const state = this.tracks.get(id)!;
        const t = timing.get(id)!;
        if (!state.sampleCount || state.firstSourceDts === undefined) continue;
        const startSeconds = (state.firstSourceDts + t.mediaTime) / (state.timescale || 90_000);
        t.leadIn = Math.max(0, Math.round((startSeconds - earliestStart) * this.movieTimescale));
      }
    }

    let movieDuration = 0;
    for (const t of timing.values()) {
      movieDuration = Math.max(movieDuration, t.leadIn + t.movieDuration);
    }

    const parts: Uint8Array[] = [];
    for (const child of walkBoxes(moov, 8, moov.length)) {
      if (child.type === 'mvhd') {
        parts.push(patchRawBoxDuration(rawBox(moov, child), 'mvhd', movieDuration));
      } else if (child.type === 'mvex') {
        // 普通 MP4 不能残留 mvex：部分手机播放器看到 mvex 会继续按分片 MP4 处理，导致无法拖动。
      } else if (child.type === 'trak') {
        const trackId = readTrackId(moov, child);
        const state = this.tracks.get(trackId);
        const t = timing.get(trackId);
        if (state && t) {
          parts.push(this.rebuildTrak(rawBox(moov, child), state, t));
        } else {
          parts.push(rawBox(moov, child));
        }
      } else {
        parts.push(rawBox(moov, child));
      }
    }
    return box('moov', ...parts);
  }

  private rebuildTrak(
    rawTrak: Uint8Array,
    state: TrackState,
    timing: { presentationTicks: number; mediaTime: number; movieDuration: number; leadIn: number }
  ): Uint8Array {
    const parts: Uint8Array[] = [];
    let insertedEdts = false;
    for (const child of walkBoxes(rawTrak, 8, rawTrak.length)) {
      if (child.type === 'tkhd') {
        parts.push(patchRawBoxDuration(rawBox(rawTrak, child), 'tkhd', timing.leadIn + timing.movieDuration));
      } else if (child.type === 'edts') {
        // 丢弃 mux.js 原本可能带的空 edts，由下面按真实采样时间重建
      } else if (child.type === 'mdia') {
        if (!insertedEdts) {
          parts.push(makeEdts(timing.leadIn, timing.mediaTime, timing.movieDuration));
          insertedEdts = true;
        }
        parts.push(this.rebuildMdia(rawTrak.slice(child.start, child.end), state, timing));
      } else {
        parts.push(rawTrak.slice(child.start, child.end));
      }
    }
    if (!insertedEdts) {
      // 极端情况下没有 mdia，也补一个 edts 保持结构完整
      parts.push(makeEdts(timing.leadIn, timing.mediaTime, timing.movieDuration));
    }
    return box('trak', ...parts);
  }

  private rebuildMdia(
    rawMdia: Uint8Array,
    state: TrackState,
    timing: { presentationTicks: number; mediaTime: number; movieDuration: number; leadIn: number }
  ): Uint8Array {
    const parts: Uint8Array[] = [];
    for (const child of walkBoxes(rawMdia, 8, rawMdia.length)) {
      if (child.type === 'mdhd') {
        parts.push(patchRawBoxDuration(rawMdia.slice(child.start, child.end), 'mdhd', timing.presentationTicks));
      } else if (child.type === 'minf') {
        parts.push(this.rebuildMinf(rawMdia.slice(child.start, child.end), state));
      } else {
        parts.push(rawMdia.slice(child.start, child.end));
      }
    }
    return box('mdia', ...parts);
  }

  private rebuildMinf(rawMinf: Uint8Array, state: TrackState): Uint8Array {
    const parts: Uint8Array[] = [];
    for (const child of walkBoxes(rawMinf, 8, rawMinf.length)) {
      if (child.type === 'stbl') {
        parts.push(this.rebuildStbl(rawMinf.slice(child.start, child.end), state));
      } else {
        parts.push(rawMinf.slice(child.start, child.end));
      }
    }
    return box('minf', ...parts);
  }

  private rebuildStbl(rawStbl: Uint8Array, state: TrackState): Uint8Array {
    const parts: Uint8Array[] = [];
    let foundStsd = false;
    for (const child of walkBoxes(rawStbl, 8, rawStbl.length)) {
      if (child.type === 'stsd') {
        parts.push(rawStbl.slice(child.start, child.end));
        foundStsd = true;
        break;
      }
    }
    if (!foundStsd) {
      // 没有 stsd 的轨道无法可靠描述编码参数，原样保留避免丢信息
      return rawStbl;
    }

    parts.push(makeStts(state.stts));
    if (state.ctts.some((v) => v !== 0)) {
      parts.push(makeCtts(durationRuns(state.ctts)));
    }
    parts.push(makeStsc(state.chunks));
    parts.push(makeStsz(state.sizes));
    parts.push(makeChunkOffsets(state.chunks));
    if (state.isVideo && state.sampleCount > 0 && state.syncSamples.length < state.sampleCount) {
      parts.push(makeStss(state.syncSamples));
    }
    return box('stbl', ...parts);
  }
}
