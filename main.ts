// make.fun competition entry: news-image-20261204
// Copies entry.png to MAKEFUN_OUTPUT_DIR (default /output) deterministically
// using Node 22 standard library only, and validates image structure locally.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE_CAP_BYTES = 1024 * 1024;
const PIXEL_CAP = 1024;
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRC_LOOKUP = (() => {
  const tbl = new Uint32Array(256);
  for (let byte = 0; byte < 256; byte += 1) {
    let acc = byte;
    for (let bit = 0; bit < 8; bit += 1) {
      acc = acc & 1 ? 0xedb88320 ^ (acc >>> 1) : acc >>> 1;
    }
    tbl[byte] = acc >>> 0;
  }
  return tbl;
})();

function pngChunkCrc(buf: Uint8Array, from: number, to: number): number {
  let state = 0xffffffff;
  for (let idx = from; idx < to; idx += 1) {
    state = CRC_LOOKUP[(state ^ buf[idx]!) & 0xff]! ^ (state >>> 8);
  }
  return (state ^ 0xffffffff) >>> 0;
}

type ValidationReport = {
  ok: boolean;
  kind: 'png' | 'jpeg' | 'unknown';
  bytes: number;
  width: number;
  height: number;
  errors: string[];
};

function u32be(view: DataView, pos: number): number {
  return view.getUint32(pos, false);
}

function u16be(view: DataView, pos: number): number {
  return view.getUint16(pos, false);
}

function isPngSignature(buf: Uint8Array): boolean {
  if (buf.length < PNG_HEADER.length) return false;
  for (let idx = 0; idx < PNG_HEADER.length; idx += 1) {
    if (buf[idx] !== PNG_HEADER[idx]) return false;
  }
  return true;
}

function parsePngDimensions(
  buf: Uint8Array,
): { width: number; height: number; complete: boolean; checksumOk: boolean } | null {
  if (!isPngSignature(buf) || buf.length < 33) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let pos = 8;
  let width = 0;
  let height = 0;
  let hasIhdr = false;
  let hasIdat = false;
  let hasIend = false;
  let checksumOk = true;

  while (pos + 12 <= buf.length) {
    const chunkLen = u32be(view, pos);
    const crcOffset = pos + 8 + chunkLen;
    const chunkEnd = crcOffset + 4;
    if (chunkEnd > buf.length) return null;

    const storedCrc = u32be(view, crcOffset);
    const calcCrc = pngChunkCrc(buf, pos + 4, crcOffset);
    if (storedCrc !== calcCrc) checksumOk = false;

    const tag = String.fromCharCode(
      buf[pos + 4]!,
      buf[pos + 5]!,
      buf[pos + 6]!,
      buf[pos + 7]!,
    );

    if (!hasIhdr) {
      if (tag !== 'IHDR' || chunkLen !== 13) return null;
      width = u32be(view, pos + 8);
      height = u32be(view, pos + 12);
      hasIhdr = true;
    } else if (tag === 'IDAT') {
      hasIdat = true;
    }

    pos = chunkEnd;
    if (tag === 'IEND') {
      hasIend = chunkLen === 0;
      break;
    }
  }

  return {
    width,
    height,
    complete: hasIhdr && hasIdat && hasIend && pos === buf.length,
    checksumOk,
  };
}

function parseJpegDimensions(buf: Uint8Array): { width: number; height: number; complete: boolean } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 2;
  let width = 0;
  let height = 0;
  let foundSof = false;

  while (pos + 2 <= buf.length && buf[pos] === 0xff) {
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const code = buf[pos]!;
    pos += 1;

    if (code === 0xd9) return { width, height, complete: foundSof };
    if (code === 0xda) {
      const endsWithEoi = buf.length >= 2 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
      return { width, height, complete: foundSof && endsWithEoi };
    }
    if (code === 0x01 || (code >= 0xd0 && code <= 0xd8)) continue;
    if (pos + 2 > buf.length) return null;

    const len = u16be(view, pos);
    if (len < 2 || pos + len > buf.length) return null;

    if (
      !foundSof &&
      code >= 0xc0 &&
      code <= 0xcf &&
      code !== 0xc4 &&
      code !== 0xc8 &&
      code !== 0xcc &&
      len >= 7
    ) {
      height = u16be(view, pos + 3);
      width = u16be(view, pos + 5);
      foundSof = true;
    }
    pos += len;
  }

  return null;
}

function auditEntryImage(raw: Uint8Array): ValidationReport {
  const errors: string[] = [];
  if (raw.byteLength === 0) {
    return { ok: false, kind: 'unknown', bytes: 0, width: 0, height: 0, errors: ['Empty image file'] };
  }
  if (raw.byteLength > SIZE_CAP_BYTES) {
    errors.push(`File size ${raw.byteLength} exceeds ${SIZE_CAP_BYTES} bytes`);
  }

  const png = parsePngDimensions(raw);
  if (png) {
    if (!png.complete) errors.push('PNG chunk stream is truncated or missing IEND/IDAT');
    if (!png.checksumOk) errors.push('PNG chunk failed CRC-32 checksum check');
    if (png.width < 1 || png.height < 1 || png.width > PIXEL_CAP || png.height > PIXEL_CAP) {
      errors.push(`PNG size ${png.width}x${png.height} outside 1..${PIXEL_CAP}`);
    }
    return { ok: errors.length === 0, kind: 'png', bytes: raw.byteLength, width: png.width, height: png.height, errors };
  }

  const jpg = parseJpegDimensions(raw);
  if (jpg) {
    if (!jpg.complete) errors.push('JPEG stream missing SOF or EOI marker');
    if (jpg.width < 1 || jpg.height < 1 || jpg.width > PIXEL_CAP || jpg.height > PIXEL_CAP) {
      errors.push(`JPEG size ${jpg.width}x${jpg.height} outside 1..${PIXEL_CAP}`);
    }
    return { ok: errors.length === 0, kind: 'jpeg', bytes: raw.byteLength, width: jpg.width, height: jpg.height, errors };
  }

  errors.push('Unrecognized image format (expected whole PNG or JPEG)');
  return { ok: false, kind: 'unknown', bytes: raw.byteLength, width: 0, height: 0, errors };
}

function run(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const inputFile = resolve(here, 'entry.png');
  const destDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const destFile = resolve(destDir, 'entry.png');

  const payload = readFileSync(inputFile);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(destFile, payload);

  const report = auditEntryImage(payload);
  if (!report.ok) {
    for (const err of report.errors) {
      console.error(`news-image-20261204 validation error: ${err}`);
    }
  }
}

run();
