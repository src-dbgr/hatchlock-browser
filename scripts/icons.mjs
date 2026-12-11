// Writes the toolbar icons (static/icons/icon-<size>.png): a rounded square with a padlock, drawn without any
// dependency. Run once with `node scripts/icons.mjs`; the PNGs are committed.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel((x + 0.5) / size, (y + 0.5) / size);
      raw.set([r, g, b, a], y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

const teal = [15, 110, 99, 255];
const white = [255, 255, 255, 255];
const clear = [0, 0, 0, 0];

function pixel(x, y) {
  if (!inRoundedRect(x, y, 0.02, 0.02, 0.98, 0.98, 0.2)) return clear;
  // shackle: a ring above the body
  const d = Math.hypot(x - 0.5, y - 0.42);
  if (y < 0.48 && d >= 0.13 && d <= 0.2) return white;
  // body
  if (inRoundedRect(x, y, 0.27, 0.44, 0.73, 0.8, 0.05)) {
    const keyhole = Math.hypot(x - 0.5, y - 0.58) <= 0.055 || (Math.abs(x - 0.5) <= 0.025 && y >= 0.58 && y <= 0.7);
    return keyhole ? teal : white;
  }
  return teal;
}

mkdirSync('static/icons', { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(`static/icons/icon-${size}.png`, png(size, pixel));
}
