import { describe, expect, it } from 'vitest';
import { ProgressiveMp4Assembler } from './mp4-progressive';

function u32(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
function i32(v: number): Uint8Array {
  return u32(v >>> 0);
}
function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(parts);
  const out = new Uint8Array(8 + body.length);
  out.set(u32(out.length), 0);
  out.set(ascii(type), 4);
  out.set(body, 8);
  return out;
}
function fullBox(type: string, version: number, flags: number, ...parts: Uint8Array[]): Uint8Array {
  return box(type, new Uint8Array([version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]), ...parts);
}
function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}
function writeU32(buf: Uint8Array, off: number, value: number): void {
  buf.set(u32(value), off);
}

interface Box {
  type: string;
  start: number;
  end: number;
  payload: number;
}
function boxes(buf: Uint8Array, start = 0, end = buf.length): Box[] {
  const out: Box[] = [];
  let off = start;
  while (off + 8 <= end) {
    const size = readU32(buf, off);
    if (size < 8 || off + size > end) break;
    out.push({ type: String.fromCharCode(...buf.subarray(off + 4, off + 8)), start: off, end: off + size, payload: off + 8 });
    off += size;
  }
  return out;
}
function child(buf: Uint8Array, parent: Box, type: string): Box | undefined {
  return boxes(buf, parent.payload, parent.end).find((b) => b.type === type);
}
function findDeep(buf: Uint8Array, parent: Box, path: string[]): Box | undefined {
  let cur: Box | undefined = parent;
  for (const type of path) {
    if (!cur) return undefined;
    if (cur.type === type) continue;
    cur = child(buf, cur, type);
  }
  return cur;
}

function sampleFlags(key: boolean): number {
  return key ? 0x02000000 : 0x01010000;
}

function buildInit(movieTimescale = 90_000): Uint8Array {
  const ftyp = box('ftyp', ascii('isom'), u32(1), ascii('isomavc1'));
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(movieTimescale), u32(0xffffffff));
  const makeTrak = (id: number, handler: string, timescale: number) => {
    const tkhd = fullBox('tkhd', 0, 0, u32(0), u32(0), u32(id), u32(0), u32(0xffffffff));
    const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0xffffffff));
    const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii(handler));
    const stsd = fullBox('stsd', 0, 0, u32(1), box('avc1', new Uint8Array(8)));
    const stbl = box('stbl', stsd);
    const minf = box('minf', box('vmhd', new Uint8Array(8)), stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    return box('trak', tkhd, mdia);
  };
  const mvex = box('mvex', fullBox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
  const moov = box('moov', mvhd, makeTrak(1, 'vide', 90_000), makeTrak(2, 'soun', 44_100), mvex);
  return concat([ftyp, moov]);
}

interface FragSample {
  duration: number;
  size: number;
  flags: number;
  cto: number;
}

function makeFragment(opts: {
  trackId: number;
  tfdt: number;
  samples: FragSample[];
  payload: Uint8Array;
  video: boolean;
  version?: number;
}): Uint8Array {
  const { trackId, tfdt, samples, payload, video } = opts;
  const version = opts.version ?? 0;
  const tfhd = fullBox('tfhd', 0, 0x3a, u32(trackId), u32(1), u32(0), u32(0), u32(0));
  const tfdtBox = fullBox('tfdt', 0, 0, u32(tfdt));
  const sampleFields: Uint8Array[] = [];
  for (const s of samples) {
    sampleFields.push(u32(s.duration), u32(s.size));
    if (video) sampleFields.push(u32(s.flags), version === 1 ? i32(s.cto) : u32(s.cto));
  }
  const flags = video ? 0x000f01 : 0x000301;
  const trun = fullBox('trun', version, flags, u32(samples.length), u32(0), ...sampleFields);
  const moof = box('moof', fullBox('mfhd', 0, 0, u32(1)), box('traf', tfhd, tfdtBox, trun));
  // trun data_offset 位于 moof 内 trun box：trun 起点 + box 头(8) + version/flags(4) + count(4) + data_offset(4)
  const trunTypeAt = moof.findIndex((v, i) => v === 0x74 && moof[i + 1] === 0x72 && moof[i + 2] === 0x75 && moof[i + 3] === 0x6e);
  writeU32(moof, trunTypeAt - 4 + 16, moof.length + 8);
  return concat([moof, box('mdat', payload)]);
}

function allOutput(assembler: ProgressiveMp4Assembler, init: Uint8Array, fragments: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [];
  parts.push(...assembler.init(init));
  for (const frag of fragments) parts.push(...assembler.push(frag));
  parts.push(...assembler.finish());
  return concat(parts);
}

const VIDEO_PAYLOAD = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
const AUDIO_PAYLOAD = new Uint8Array([9, 8, 7, 6]);

function makeVideoFrag(): Uint8Array {
  return makeFragment({
    trackId: 1,
    tfdt: 0,
    video: true,
    payload: VIDEO_PAYLOAD,
    samples: [
      { duration: 3600, size: 4, flags: sampleFlags(true), cto: 1800 },
      { duration: 3600, size: 3, flags: sampleFlags(false), cto: 0 },
    ],
  });
}
function makeAudioFrag(): Uint8Array {
  return makeFragment({
    trackId: 2,
    tfdt: 0,
    video: false,
    payload: AUDIO_PAYLOAD,
    samples: [
      { duration: 1024, size: 2, flags: 0, cto: 0 },
      { duration: 1024, size: 2, flags: 0, cto: 0 },
    ],
  });
}

describe('ProgressiveMp4Assembler', () => {
  it('把 fMP4 的 moof/mdat 重排成带完整 stbl 的普通 MP4', () => {
    const out = allOutput(new ProgressiveMp4Assembler(), buildInit(), [concat([makeAudioFrag(), makeVideoFrag()])]);
    const top = boxes(out);
    expect(top.map((b) => b.type)).toEqual(['ftyp', 'mdat', 'moov']);
    expect(top.some((b) => b.type === 'moof')).toBe(false);

    const moov = top.find((b) => b.type === 'moov')!;
    expect(child(out, moov, 'mvex')).toBeUndefined();
    const mvhd = child(out, moov, 'mvhd')!;
    // video 起点比 audio 晚 0.02s（1800/90000），视频展示时长 5400 ticks；空编辑 + 媒体编辑共 7200 movie ticks
    expect(readU32(out, mvhd.payload + 16)).toBe(7200);

    const traks = boxes(out, moov.payload, moov.end).filter((b) => b.type === 'trak');
    expect(traks).toHaveLength(2);
    const byId = new Map<number, { trak: Box; mdhd: Box; stbl: Box; tkhd: Box; elst?: Box }>();
    for (const trak of traks) {
      const tkhd = child(out, trak, 'tkhd')!;
      const id = readU32(out, tkhd.payload + 12);
      const mdia = child(out, trak, 'mdia')!;
      const mdhd = child(out, mdia, 'mdhd')!;
      const minf = child(out, mdia, 'minf')!;
      const stbl = child(out, minf, 'stbl')!;
      const edts = child(out, trak, 'edts');
      const elst = edts ? child(out, edts, 'elst') : undefined;
      byId.set(id, { trak, mdhd, stbl, tkhd, elst });
    }

    const video = byId.get(1)!;
    expect(readU32(out, video.mdhd.payload + 16)).toBe(5400);
    expect(readU32(out, video.tkhd.payload + 20)).toBe(7200);
    expect(video.elst).toBeDefined();
    expect(readU32(out, video.elst!.payload + 4)).toBe(2);
    expect(readU32(out, video.elst!.payload + 8)).toBe(1800);
    expect(readU32(out, video.elst!.payload + 12)).toBe(0xffffffff);
    expect(readU32(out, video.elst!.payload + 20)).toBe(5400);
    expect(readU32(out, video.elst!.payload + 24)).toBe(1800);

    const videoStbl = boxes(out, video.stbl.payload, video.stbl.end);
    expect(videoStbl.map((b) => b.type)).toEqual(['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stco', 'stss']);
    const stts = videoStbl.find((b) => b.type === 'stts')!;
    expect(readU32(out, stts.payload + 4)).toBe(1);
    expect(readU32(out, stts.payload + 8)).toBe(2);
    expect(readU32(out, stts.payload + 12)).toBe(3600);
    const ctts = videoStbl.find((b) => b.type === 'ctts')!;
    expect(readU32(out, ctts.payload + 4)).toBe(2);
    expect(readU32(out, ctts.payload + 8)).toBe(1);
    expect(readU32(out, ctts.payload + 12)).toBe(1800);
    const stss = videoStbl.find((b) => b.type === 'stss')!;
    expect(readU32(out, stss.payload + 4)).toBe(1);
    expect(readU32(out, stss.payload + 8)).toBe(1);
    const stco = videoStbl.find((b) => b.type === 'stco')!;
    const videoOffset = readU32(out, stco.payload + 8);
    expect(Array.from(out.subarray(videoOffset, videoOffset + 7))).toEqual(Array.from(VIDEO_PAYLOAD));

    const audio = byId.get(2)!;
    expect(readU32(out, audio.mdhd.payload + 16)).toBe(2048);
    // 音频 2048/44100 秒换算到 movie timescale
    expect(readU32(out, audio.tkhd.payload + 20)).toBe(Math.round((2048 * 90_000) / 44_100));
    const audioStbl = boxes(out, audio.stbl.payload, audio.stbl.end);
    expect(audioStbl.map((b) => b.type)).toEqual(['stsd', 'stts', 'stsc', 'stsz', 'stco']);
    const audioStco = audioStbl.find((b) => b.type === 'stco')!;
    const audioOffset = readU32(out, audioStco.payload + 8);
    expect(Array.from(out.subarray(audioOffset, audioOffset + 4))).toEqual(Array.from(AUDIO_PAYLOAD));
  });

  it('按阈值拆成多个 mdat 时，所有 stco 偏移仍指向正确的媒体字节', () => {
    const out = allOutput(new ProgressiveMp4Assembler({ mdatFlushThreshold: 4 }), buildInit(), [
      makeAudioFrag(),
      makeVideoFrag(),
    ]);
    const top = boxes(out);
    expect(top.filter((b) => b.type === 'mdat')).toHaveLength(2);
    const moov = top.find((b) => b.type === 'moov')!;
    for (const trak of boxes(out, moov.payload, moov.end).filter((b) => b.type === 'trak')) {
      const tkhd = child(out, trak, 'tkhd')!;
      const id = readU32(out, tkhd.payload + 12);
      const stbl = findDeep(out, trak, ['mdia', 'minf', 'stbl'])!;
      const stco = child(out, stbl, 'stco')!;
      const offset = readU32(out, stco.payload + 8);
      const expected = id === 1 ? VIDEO_PAYLOAD : AUDIO_PAYLOAD;
      expect(Array.from(out.subarray(offset, offset + expected.length))).toEqual(Array.from(expected));
    }
  });

  it('按源 mvhd 的 movie timescale 换算 tkhd/elst 时长', () => {
    const out = allOutput(new ProgressiveMp4Assembler(), buildInit(1000), [concat([makeAudioFrag(), makeVideoFrag()])]);
    const moov = boxes(out).find((b) => b.type === 'moov')!;
    const mvhd = child(out, moov, 'mvhd')!;
    expect(readU32(out, mvhd.payload + 16)).toBe(80);
    const traks = boxes(out, moov.payload, moov.end).filter((b) => b.type === 'trak');
    const videoTrak = traks.find((t) => readU32(out, child(out, t, 'tkhd')!.payload + 12) === 1)!;
    const videoTkhd = child(out, videoTrak, 'tkhd')!;
    const videoElst = child(out, child(out, videoTrak, 'edts')!, 'elst')!;
    expect(readU32(out, videoTkhd.payload + 20)).toBe(80);
    expect(readU32(out, videoElst.payload + 8)).toBe(20);
    expect(readU32(out, videoElst.payload + 20)).toBe(60);
  });

  it('trun version 1 的负 composition offset 会被平移为非负 ctts', () => {
    const frag = makeFragment({
      trackId: 1,
      tfdt: 0,
      video: true,
      version: 1,
      payload: VIDEO_PAYLOAD.subarray(0, 7),
      samples: [
        { duration: 3600, size: 4, flags: sampleFlags(true), cto: -600 },
        { duration: 3600, size: 3, flags: sampleFlags(false), cto: 600 },
      ],
    });
    const out = allOutput(new ProgressiveMp4Assembler(), buildInit(), [frag]);
    const moov = boxes(out).find((b) => b.type === 'moov')!;
    const trak = boxes(out, moov.payload, moov.end).find((b) => {
      if (b.type !== 'trak') return false;
      return readU32(out, child(out, b, 'tkhd')!.payload + 12) === 1;
    })!;
    const stbl = findDeep(out, trak, ['mdia', 'minf', 'stbl'])!;
    const ctts = child(out, stbl, 'ctts')!;
    expect(readU32(out, ctts.payload + 4)).toBe(2);
    expect(readU32(out, ctts.payload + 8)).toBe(1);
    expect(readU32(out, ctts.payload + 12)).toBe(0);
    expect(readU32(out, ctts.payload + 16)).toBe(1);
    expect(readU32(out, ctts.payload + 20)).toBe(1200);
  });
});
