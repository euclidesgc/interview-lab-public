// Regenerates every brand raster (PNG, WebP, JPEG, ICO) from the SVG sources in assets/brand, plus the
// site icons in src/web/public. Run it again whenever an SVG changes:
//
//   npm run brand:build
//
// Rasterization happens in headless Chrome (src/server/dev/cdp.mjs): each SVG is loaded into an <img>
// and drawn straight onto a canvas of the target size, so small sizes (16, 32, 48) are rendered from the
// vector at that size instead of downscaling a big bitmap. No extra dependencies.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../src/server/dev/cdp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brandDir = path.join(root, 'assets/brand');
const publicDir = path.join(root, 'src/web/public');

const svg = (name) => readFileSync(path.join(brandDir, `${name}.svg`), 'utf8');
const SOURCES = {
  symbol: svg('symbol'),
  maskable: svg('symbol-maskable'),
  transparent: svg('symbol-transparent'),
};

/**
 * Raster jobs. `out` is relative to the repo root. `quality` applies to WebP/JPEG; `background` paints
 * the canvas before drawing (JPEG has no alpha).
 *
 * Lossless WebP: `cwebp` is not assumed to be installed, so it comes from Chrome's encoder with
 * quality 1, which Chrome encodes as lossless WebP (VP8L bitstream; verified in the output files).
 */
const PNG_SIZES = [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024];
const JOBS = [
  ...PNG_SIZES.map((size) => ({ src: 'symbol', size, type: 'image/png', out: `assets/brand/png/symbol-${size}.png` })),
  { src: 'maskable', size: 512, type: 'image/png', out: 'assets/brand/png/symbol-maskable-512.png' },
  { src: 'transparent', size: 512, type: 'image/png', out: 'assets/brand/png/symbol-transparent-512.png' },
  ...[512, 1024].flatMap((size) => [
    { src: 'symbol', size, type: 'image/webp', quality: 0.9, out: `assets/brand/webp/symbol-${size}-q90.webp` },
    { src: 'symbol', size, type: 'image/webp', quality: 0.75, out: `assets/brand/webp/symbol-${size}-q75.webp` },
    { src: 'symbol', size, type: 'image/webp', quality: 1, out: `assets/brand/webp/symbol-${size}-lossless.webp` },
  ]),
  ...[
    [0.9, 'q90'],
    [0.75, 'q75'],
  ].map(([quality, tag]) => ({
    src: 'symbol',
    size: 1024,
    type: 'image/jpeg',
    quality,
    background: '#ffffff',
    out: `assets/brand/jpg/symbol-1024-${tag}.jpg`,
  })),
  // Site icons. apple-touch-icon is full-bleed and opaque: iOS applies its own rounding.
  { src: 'maskable', size: 180, type: 'image/png', out: 'src/web/public/apple-touch-icon.png' },
  { src: 'symbol', size: 192, type: 'image/png', out: 'src/web/public/icon-192.png' },
  { src: 'symbol', size: 512, type: 'image/png', out: 'src/web/public/icon-512.png' },
  { src: 'maskable', size: 512, type: 'image/png', out: 'src/web/public/icon-maskable-512.png' },
];

/** Runs in the page: draws the SVG at `size` x `size` and returns the encoded image as base64. */
const RENDER_FN = `async (svgText, size, type, quality, background) => {
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, size, size);
  }
  ctx.drawImage(img, 0, 0, size, size);
  const url = quality == null ? canvas.toDataURL(type) : canvas.toDataURL(type, quality);
  if (!url.startsWith('data:' + type + ';')) throw new Error('encoder unavailable for ' + type);
  return url.slice(url.indexOf(',') + 1);
}`;

/** ICO container with PNG payloads: ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per image. */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 means 256)
    e.writeUInt8(size >= 256 ? 0 : size, 1); // height
    e.writeUInt8(0, 2); // palette colors
    e.writeUInt8(0, 3); // reserved
    e.writeUInt16LE(1, 4); // color planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

const has = (bin) => {
  try {
    execFileSync('/bin/sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const written = [];
const write = (rel, data) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  written.push(rel);
};

const browser = await launchChrome({ args: ['--force-device-scale-factor=1'] });
const pngBySize = new Map();
try {
  const page = await browser.newPage();
  for (const job of JOBS) {
    const args = [SOURCES[job.src], job.size, job.type, job.quality ?? null, job.background ?? null].map((a) => JSON.stringify(a));
    const b64 = await page.evaluate(`(${RENDER_FN})(${args.join(', ')})`);
    const data = Buffer.from(b64, 'base64');
    write(job.out, data);
    if (job.src === 'symbol' && job.type === 'image/png') pngBySize.set(job.size, data);
  }
  await page.close();
} finally {
  await browser.close();
}

const ico = buildIco([16, 32, 48].map((size) => ({ size, data: pngBySize.get(size) })));
write('assets/brand/favicon.ico', ico);
write('src/web/public/favicon.ico', ico);
mkdirSync(publicDir, { recursive: true });
copyFileSync(path.join(brandDir, 'symbol.svg'), path.join(publicDir, 'favicon.svg'));
written.push('src/web/public/favicon.svg');

// Optional lossless PNG optimization, only if a tool is already installed.
const pngs = written.filter((f) => f.endsWith('.png')).map((f) => path.join(root, f));
if (has('oxipng')) execFileSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', ...pngs]);
else if (has('optipng')) execFileSync('optipng', ['-o2', '-quiet', ...pngs]);
else console.log('No PNG optimizer found (oxipng/optipng); skipping optimization.');

for (const f of written) console.log(`${String(statSync(path.join(root, f)).size).padStart(8)}  ${f}`);
