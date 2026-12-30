/**
 * Rasterises the Benefits Scanner icon (extension/assets/icons/icon.svg) to PNGs with pure Node.
 * Geometry mirrors the SVG master: rounded square, white price tag, check mark cut out of the tag.
 * Run: node scripts/icons.ts  (outputs are committed)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

type Vec = readonly [number, number];
type Rgb = readonly [number, number, number];

const PRIMARY: Rgb = [0x0e, 0x6a, 0x64];
const WHITE: Rgb = [0xff, 0xff, 0xff];
const SIZES = [16, 32, 48, 128] as const;
const OUT_DIR = new URL('../extension/assets/icons/', import.meta.url);

// Shared geometry, in the 128×128 icon space.
const BG = { x: 4, y: 4, w: 120, h: 120, r: 28 };
const MARK_SCALE = 4.2;
const MARK_OFFSET: Vec = [64 - 12.4 * MARK_SCALE, 64 - 12.4 * MARK_SCALE];
/** Tag outline in the 24-unit mark space (sharp corners; rounded by TAG_RADIUS). */
const TAG: readonly Vec[] = [
  [3, 3],
  [12.64, 3],
  [22.54, 12.9],
  [12.9, 22.54],
  [3, 12.64],
];
const TAG_RADIUS = 2.5;
const CHECK: readonly Vec[] = [
  [8.4, 12.5],
  [11.1, 15.2],
  [16, 9.9],
];
const CHECK_WIDTH = 3;
/** Tag hole (mark space); omitted at 16 px where it would only add noise. */
const HOLE = { c: [7.3, 7.3] as Vec, r: 1.4 };

const toIcon = ([x, y]: Vec): Vec => [MARK_OFFSET[0] + x * MARK_SCALE, MARK_OFFSET[1] + y * MARK_SCALE];

function sdRoundedRect([px, py]: Vec, box: typeof BG): number {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const qx = Math.abs(px - cx) - box.w / 2 + box.r;
  const qy = Math.abs(py - cy) - box.h / 2 + box.r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - box.r;
}

function sdSegment([px, py]: Vec, [ax, ay]: Vec, [bx, by]: Vec): number {
  const dx = bx - ax;
  const dy = by - ay;
  const h = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - dx * h, py - ay - dy * h);
}

/** Signed distance to a polygon (negative inside). */
function sdPolygon(p: Vec, poly: readonly Vec[]): number {
  let d = Number.POSITIVE_INFINITY;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const a = poly[j] as Vec;
    const b = poly[i] as Vec;
    d = Math.min(d, sdSegment(p, a, b));
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0])
      inside = !inside;
  }
  return inside ? -d : d;
}

/** Offset a convex, clockwise-in-screen-space polygon inwards by r (for rounded corners: sd(inner) - r). */
function inset(poly: readonly Vec[], r: number): Vec[] {
  const n = poly.length;
  const normals = poly.map((a, i) => {
    const b = poly[(i + 1) % n] as Vec;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Inward normal for clockwise order in y-down space.
    return [-(b[1] - a[1]) / len, (b[0] - a[0]) / len] as Vec;
  });
  return poly.map((v, i) => {
    const n1 = normals[(i - 1 + n) % n] as Vec;
    const n2 = normals[i] as Vec;
    const k = r / (1 + n1[0] * n2[0] + n1[1] * n2[1]);
    return [v[0] + (n1[0] + n2[0]) * k, v[1] + (n1[1] + n2[1]) * k] as Vec;
  });
}

const TAG_INNER = inset(TAG.map(toIcon), TAG_RADIUS * MARK_SCALE);
const CHECK_ICON = CHECK.map(toIcon);
const HOLE_ICON = toIcon(HOLE.c);

function coverage(
  size: number,
  px: number,
  py: number,
  inside: (p: Vec) => boolean,
  samples: number,
): number {
  let hit = 0;
  for (let sy = 0; sy < samples; sy += 1) {
    for (let sx = 0; sx < samples; sx += 1) {
      const x = ((px + (sx + 0.5) / samples) / size) * 128;
      const y = ((py + (sy + 0.5) / samples) / size) * 128;
      if (inside([x, y])) hit += 1;
    }
  }
  return hit / (samples * samples);
}

export function renderIcon(size: number): Uint8Array {
  const samples = 6;
  // Keep the check legible at toolbar sizes: at least ~1.8 px wide.
  const checkHalf = Math.max(CHECK_WIDTH * MARK_SCALE, (1.8 * 128) / size) / 2;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const bg = coverage(size, x, y, (p) => sdRoundedRect(p, BG) <= 0, samples);
      const tag = coverage(
        size,
        x,
        y,
        (p) => sdPolygon(p, TAG_INNER) - TAG_RADIUS * MARK_SCALE <= 0,
        samples,
      );
      const check = coverage(
        size,
        x,
        y,
        (p) =>
          Math.min(
            sdSegment(p, CHECK_ICON[0] as Vec, CHECK_ICON[1] as Vec),
            sdSegment(p, CHECK_ICON[1] as Vec, CHECK_ICON[2] as Vec),
          ) <= checkHalf,
        samples,
      );
      const hole =
        size >= 32
          ? coverage(
              size,
              x,
              y,
              (p) => Math.hypot(p[0] - HOLE_ICON[0], p[1] - HOLE_ICON[1]) <= HOLE.r * MARK_SCALE,
              samples,
            )
          : 0;
      // Tag, check and hole sit fully inside the background: blend colours, alpha from the background.
      const white = Math.max(0, tag - Math.min(tag, check + hole));
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const value =
          bg > 0
            ? (PRIMARY[c] as number) * (1 - white / Math.max(bg, 1e-6)) +
              (WHITE[c] as number) * (white / Math.max(bg, 1e-6))
            : 0;
        pixels[i + c] = Math.round(Math.max(0, Math.min(255, value)));
      }
      pixels[i + 3] = Math.round(bg * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export function encodePng(size: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

if (import.meta.main) {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const size of SIZES) {
    const file = new URL(`icon-${size}.png`, OUT_DIR);
    writeFileSync(file, encodePng(size, renderIcon(size)));
    console.log(`wrote ${file.pathname}`);
  }
}
