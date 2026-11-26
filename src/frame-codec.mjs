export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 4;

/**
 * Encode a JSON-RPC message into a UInt32LE length-prefixed UTF-8 frame.
 */
export function encodeFrame(message, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new RangeError(`Invalid maxFrameBytes: ${maxFrameBytes}`);
  }
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length === 0 || body.length > maxFrameBytes) {
    throw new RangeError(`Frame size ${body.length} exceeds allowed range (1..${maxFrameBytes})`);
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, HEADER_BYTES);
  return frame;
}

/**
 * Streaming decoder for UInt32LE length-prefixed JSON frames.
 * Handles arbitrary chunk splits and multiple coalesced frames in a single chunk.
 */
export class FrameDecoder {
  constructor(maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      throw new RangeError(`Invalid maxFrameBytes: ${maxFrameBytes}`);
    }
    this.maxFrameBytes = maxFrameBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (incoming.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    const messages = [];

    while (this.buffer.length >= HEADER_BYTES) {
      const payloadLength = this.buffer.readUInt32LE(0);
      if (payloadLength === 0 || payloadLength > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new RangeError(`Invalid frame payload length: ${payloadLength} (limit ${this.maxFrameBytes})`);
      }
      const totalLength = HEADER_BYTES + payloadLength;
      if (this.buffer.length < totalLength) break;

      const payloadText = this.buffer.subarray(HEADER_BYTES, totalLength).toString('utf8');
      this.buffer = this.buffer.subarray(totalLength);

      let parsed;
      try {
        parsed = JSON.parse(payloadText);
      } catch (error) {
        throw new SyntaxError(`Invalid JSON in framed message: ${error.message}`);
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('Framed JSON-RPC payload must be a JSON object');
      }
      messages.push(parsed);
    }

    return messages;
  }

  get bufferedBytes() {
    return this.buffer.length;
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }
}
