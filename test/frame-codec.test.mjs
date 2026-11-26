import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameDecoder, encodeFrame } from '../src/frame-codec.mjs';

test('encodeFrame + FrameDecoder roundtrip handles UTF-8 payloads', () => {
  const decoder = new FrameDecoder();
  const payload = { jsonrpc: '2.0', id: 1, method: 'browser/access', params: { note: '中文测试🚀' } };
  const frame = encodeFrame(payload);
  assert.equal(frame.readUInt32LE(0), Buffer.byteLength(JSON.stringify(payload), 'utf8'));
  const decoded = decoder.push(frame);
  assert.deepEqual(decoded, [payload]);
  assert.equal(decoder.bufferedBytes, 0);
});

test('FrameDecoder handles arbitrary byte-by-byte chunk splits (帧拆分)', () => {
  const decoder = new FrameDecoder();
  const message = { jsonrpc: '2.0', id: 42, result: { ok: true, nonce: 'abcdef0123456789' } };
  const frame = encodeFrame(message);
  const received = [];
  for (let i = 0; i < frame.length; i += 1) {
    received.push(...decoder.push(frame.subarray(i, i + 1)));
  }
  assert.deepEqual(received, [message]);
  assert.equal(decoder.bufferedBytes, 0);
});

test('FrameDecoder handles multiple coalesced frames in one chunk (粘包)', () => {
  const decoder = new FrameDecoder();
  const m1 = { jsonrpc: '2.0', id: 1, method: 'browser/access', params: { step: 1 } };
  const m2 = { jsonrpc: '2.0', id: 2, method: 'browser/access', params: { step: 2 } };
  const m3 = { jsonrpc: '2.0', id: 3, method: 'browser/access', params: { step: 3 } };
  const combined = Buffer.concat([encodeFrame(m1), encodeFrame(m2), encodeFrame(m3)]);

  // Split unevenly right in the middle of frame 2.
  const cut = encodeFrame(m1).length + 7;
  const part1 = decoder.push(combined.subarray(0, cut));
  assert.deepEqual(part1, [m1]);
  assert.ok(decoder.bufferedBytes > 0);

  const part2 = decoder.push(combined.subarray(cut));
  assert.deepEqual(part2, [m2, m3]);
  assert.equal(decoder.bufferedBytes, 0);
});

test('FrameDecoder rejects zero-length, oversized, malformed JSON, and non-object frames', () => {
  const decoder = new FrameDecoder(64);
  const zeroHeader = Buffer.alloc(4);
  zeroHeader.writeUInt32LE(0, 0);
  assert.throws(() => decoder.push(zeroHeader), /Invalid frame payload length/);

  const hugeHeader = Buffer.alloc(4);
  hugeHeader.writeUInt32LE(128, 0);
  assert.throws(() => decoder.push(hugeHeader), /Invalid frame payload length/);

  const badBody = Buffer.from('{not-json', 'utf8');
  const badFrame = Buffer.alloc(4 + badBody.length);
  badFrame.writeUInt32LE(badBody.length, 0);
  badBody.copy(badFrame, 4);
  assert.throws(() => decoder.push(badFrame), /Invalid JSON/);

  const arrayBody = Buffer.from('[1,2,3]', 'utf8');
  const arrayFrame = Buffer.alloc(4 + arrayBody.length);
  arrayFrame.writeUInt32LE(arrayBody.length, 0);
  arrayBody.copy(arrayFrame, 4);
  assert.throws(() => decoder.push(arrayFrame), /must be a JSON object/);
});
