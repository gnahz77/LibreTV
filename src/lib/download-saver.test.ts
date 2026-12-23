import { describe, expect, it } from 'vitest';
import { blobFromChunks } from './download-saver';

describe('blobFromChunks', () => {
  it('按每个 Uint8Array 视图的实际范围拼 Blob，不把底层 buffer 多余字节带进去', async () => {
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6]);
    const blob = blobFromChunks([backing.subarray(1, 4), backing.subarray(5, 7)]);
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([1, 2, 3, 5, 6]);
  });
});
