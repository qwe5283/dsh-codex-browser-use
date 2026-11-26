export const DEFAULT_MAX_IMAGE_BYTES = 24 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES_PER_CALL = 8;

const SUPPORTED_MEDIA_TYPES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);

export function detectImageMediaType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF87a / GIF89a
  if (
    buffer.length >= 6
    && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
    && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function isBinaryData(value) {
  return Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

export function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  return null;
}

/**
 * Normalize image bytes or data URLs into a validated { buffer, mediaType, ext, bytes }.
 */
export function normalizeImageInput(input, { maxImageBytes = DEFAULT_MAX_IMAGE_BYTES } = {}) {
  let buffer = null;
  let declaredType = null;

  if (typeof input === 'string') {
    const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(input.trim());
    if (!match) {
      throw new Error('不支持的图片字符串格式，需要 data:image/(jpeg|png|webp|gif);base64,...');
    }
    declaredType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    buffer = Buffer.from(match[2], 'base64');
  } else if (isBinaryData(input)) {
    buffer = toBuffer(input);
  } else if (input && typeof input === 'object') {
    const raw = input.data ?? input.bytes ?? input.buffer;
    if (typeof raw === 'string') {
      if (raw.startsWith('data:')) {
        return normalizeImageInput(raw, { maxImageBytes });
      }
      buffer = Buffer.from(raw, 'base64');
    } else if (isBinaryData(raw)) {
      buffer = toBuffer(raw);
    }
    const hint = input.mediaType ?? input.mimeType ?? input.type;
    if (typeof hint === 'string' && SUPPORTED_MEDIA_TYPES.has(hint.toLowerCase())) {
      declaredType = hint.toLowerCase() === 'image/jpg' ? 'image/jpeg' : hint.toLowerCase();
    }
  }

  if (!buffer || buffer.length === 0) {
    throw new Error('图片数据为空或不是受支持的二进制格式。');
  }
  if (buffer.length > maxImageBytes) {
    throw new Error(`单张截图体积（${buffer.length} bytes）超过上限（${maxImageBytes} bytes）。`);
  }

  const detectedType = detectImageMediaType(buffer);
  const mediaType = detectedType || declaredType;
  if (!mediaType || !SUPPORTED_MEDIA_TYPES.has(mediaType)) {
    throw new Error('无法识别截图的图片格式（仅支持 JPEG、PNG、WebP、GIF）。');
  }

  return {
    buffer,
    mediaType,
    ext: SUPPORTED_MEDIA_TYPES.get(mediaType),
    bytes: buffer.length,
  };
}
