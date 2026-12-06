import type { PreviewMediaContentType } from '../repositories/preview-media-metadata.ts';

type Shape = { width: number; height: number; animated?: boolean };

// Validate container framing and image headers, not decompressed pixel data.
// Never decode, crop, strip metadata, or re-encode the caller's image.
export function previewImageFormat(data: ArrayBuffer): (Shape & { contentType: PreviewMediaContentType }) | null {
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const shape = jpeg(bytes, view);
    return shape && { ...shape, contentType: 'image/jpeg' };
  }
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngSignature.every((value, i) => bytes[i] === value)) {
    const shape = png(bytes, view);
    return shape && { ...shape, contentType: 'image/png' };
  }
  if (bytes.length >= 12 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const shape = webp(bytes, view);
    return shape && { ...shape, contentType: 'image/webp' };
  }
  return null;
}

function jpeg(bytes: Uint8Array, view: DataView): Shape | null {
  let shape: Shape | undefined;
  let componentIds = new Set<number>();
  let scan = false;
  let hasScanData = false;
  let at = 2;
  while (at < bytes.length) {
    if (bytes[at++] !== 0xff) {
      if (!scan) return null;
      hasScanData = true;
      continue;
    }
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      if (marker === 0) hasScanData = true;
      continue;
    }
    if (marker === 0xd9) return at === bytes.length && hasScanData ? shape ?? null : null;
    scan = false;
    if (marker < 0xc0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || at + 2 > bytes.length) return null;
    const length = view.getUint16(at);
    if (length < 2 || at + length > bytes.length) return null;
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) { // SOF
      if (shape || length < 11) return null;
      const height = view.getUint16(at + 3);
      const width = view.getUint16(at + 5);
      const components = bytes[at + 7];
      if (!width || !height || !components || length !== 8 + 3 * components) return null;
      componentIds = new Set(Array.from({ length: components }, (_, i) => bytes[at + 8 + 3 * i]));
      if (componentIds.size !== components) return null;
      shape = { width, height };
    } else if (marker === 0xda) { // SOS
      const components = bytes[at + 2];
      if (!shape || !components || components > 4 || length !== 6 + 2 * components) return null;
      const scanIds = new Set(Array.from({ length: components }, (_, i) => bytes[at + 3 + 2 * i]));
      if (scanIds.size !== components || [...scanIds].some(id => !componentIds.has(id))) return null;
      scan = true;
    }
    at += length;
  }
  return null;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function png(bytes: Uint8Array, view: DataView): Shape | null {
  if (bytes.length < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const depth = bytes[24];
  const color = bytes[25];
  const allowedDepths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff || !allowedDepths.get(color)?.includes(depth) ||
      bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return null;

  let palette = false;
  let dataSize = 0;
  let pastData = false;
  let animated = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = view.getUint32(at);
    const kind = view.getUint32(at + 4);
    const end = at + 8 + size;
    if (end + 4 > bytes.length) return null;
    let crc = 0xffffffff;
    for (let i = at + 4; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(end)) return null;
    switch (kind) {
      case 0x49484452: // IHDR
        if (at !== 8) return null;
        break;
      case 0x504c5445: // PLTE
        if (palette || dataSize || pastData || color === 0 || color === 4 || !size || size % 3 ||
            size > 3 * (color === 3 ? 2 ** depth : 256)) return null;
        palette = true;
        break;
      case 0x49444154: // IDAT
        if (pastData || (color === 3 && !palette)) return null;
        dataSize += size;
        break;
      case 0x49454e44: // IEND
        return size === 0 && dataSize > 0 && end + 4 === bytes.length ? { width, height, animated } : null;
      case 0x6163544c: // acTL
        if (animated || dataSize || size !== 8 || !view.getUint32(at + 8)) return null;
        animated = true;
        break;
      default:
        if (bytes[at + 4] < 0x61 || bytes[at + 4] > 0x7a) return null; // Unknown critical chunk.
    }
    if (kind !== 0x49444154 && dataSize > 0) pastData = true;
    at = end + 4;
  }
  return null;
}

function webp(bytes: Uint8Array, view: DataView): Shape | null {
  const end = bytes.length;
  if (view.getUint32(4, true) !== end - 8) return null;
  const u24 = (at: number) => view.getUint16(at, true) + bytes[at + 2] * 65536;
  const vp8 = 0x56503820;
  const vp8l = 0x5650384c;
  const alpha = 0x414c5048;
  function picture(kind: number, at: number, size: number): Shape | null {
    if (kind === vp8 && size > 10 && !(bytes[at] & 1) && bytes[at + 3] === 0x9d && view.getUint16(at + 4) === 0x012a) {
      const width = view.getUint16(at + 6, true) & 0x3fff;
      const height = view.getUint16(at + 8, true) & 0x3fff;
      const partition = u24(at) >>> 5;
      return width && height && partition > 0 && partition <= size - 10 ? { width, height } : null;
    }
    if (kind === vp8l && size > 5 && bytes[at] === 0x2f) {
      const bits = view.getUint32(at + 1, true);
      return bits >>> 29 ? null : { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  function chunks(at: number, limit: number, visit: (kind: number, start: number, size: number) => boolean) {
    while (at + 8 <= limit) {
      const size = view.getUint32(at + 4, true);
      const next = at + 8 + size + (size & 1);
      if (next > limit || ((size & 1) && bytes[next - 1] !== 0) || !visit(view.getUint32(at), at + 8, size)) return false;
      at = next;
    }
    return at === limit;
  }
  const fits = (shape: Shape, width: number, height: number) => shape.width === width && shape.height === height;
  let canvas: Shape | undefined;
  let still: Shape | null = null;
  let animation = false;
  let frames = 0;
  if (!chunks(12, end, (kind, at, size) => {
    if (kind === 0x56503858) { // VP8X
      if (at !== 20 || size !== 10 || (bytes[at] & 0xc1) || u24(at + 1) !== 0) return false;
      canvas = { width: u24(at + 4) + 1, height: u24(at + 7) + 1, animated: Boolean(bytes[at] & 2) };
      return canvas.width * canvas.height <= 0xffffffff;
    }
    if (kind === vp8 || kind === vp8l) {
      if (still || canvas?.animated || (!canvas && at !== 20)) return false;
      still = picture(kind, at, size);
      return !!still && (!canvas || fits(still, canvas.width, canvas.height));
    }
    if (kind === 0x414e494d) { // ANIM
      if (!canvas?.animated || animation || size !== 6) return false;
      animation = true;
      return true;
    }
    if (kind === 0x414e4d46) { // ANMF
      if (!canvas || !animation || size < 16 || (bytes[at + 15] & 0xfc)) return false;
      const width = u24(at + 6) + 1;
      const height = u24(at + 9) + 1;
      if (u24(at) * 2 + width > canvas.width || u24(at + 3) * 2 + height > canvas.height) return false;
      let frame = false;
      if (!chunks(at + 16, at + size, (innerKind, start, length) => {
        if (innerKind !== vp8 && innerKind !== vp8l) return innerKind !== alpha || (!frame && length > 0);
        const shape = picture(innerKind, start, length);
        if (frame || !shape || !fits(shape, width, height)) return false;
        return frame = true;
      }) || !frame) return false;
      frames++;
      return true;
    }
    return !!canvas && (kind !== alpha || (!canvas.animated && !still && size > 0));
  })) return null;
  return (canvas as Shape | undefined)?.animated ? (frames ? canvas! : null) : still;
}
