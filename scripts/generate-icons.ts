// Generates Windows `.ico` and macOS/Linux `.png` assets from the pure-code SVG sources in `apps/desktop/build/`:
// - `icon.ico`          (16, 24, 32, 48, 64, 128, 256 px — frameless porcelain-white squircle + obsidian `>_<`)
// - `icon.png`          (512×512 px RGBA PNG — Linux AppImage/DEB & macOS `.icns` auto-conversion source)
// - `tray-on-dark.ico`  (16, 20, 24, 32, 40, 48, 64 px   — boxless white `>_<` for dark Windows taskbar)
// - `tray-on-light.ico` (16, 20, 24, 32, 40, 48, 64 px   — boxless obsidian `>_<` for light Windows taskbar)
// - `tray-on-dark.png`  (32×32 px RGBA PNG — macOS/Linux dark tray)
// - `tray-on-light.png` (32×32 px RGBA PNG — macOS/Linux light tray)
//
// Frames smaller than 256px are stored as 32-bit BGRA DIB + 1bpp AND mask (full 8-bit alpha, strict NSIS &
// Win32 Shell compatibility); 256px is stored as compressed RGBA PNG.
// Usage: node scripts/generate-icons.ts

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface IcoFrameInput {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  /** Encode frame as PNG instead of 32-bit BGRA DIB (standard for 256×256 icons). */
  readonly asPng?: boolean;
}

function superellipsePath(x: number, y: number, size: number, radiusRatio: number): string {
  const r = size * radiusRatio;
  const c = r * 0.14;
  const x0 = x;
  const x1 = x + size;
  const y0 = y;
  const y1 = y + size;
  return [
    `M ${x0 + r} ${y0}`,
    `L ${x1 - r} ${y0}`,
    `C ${x1 - c} ${y0} ${x1} ${y0 + c} ${x1} ${y0 + r}`,
    `L ${x1} ${y1 - r}`,
    `C ${x1} ${y1 - c} ${x1 - c} ${y1} ${x1 - r} ${y1}`,
    `L ${x0 + r} ${y1}`,
    `C ${x0 + c} ${y1} ${x0} ${y1 - c} ${x0} ${y1 - r}`,
    `L ${x0} ${y0 + r}`,
    `C ${x0} ${y0 + c} ${x0 + c} ${y0} ${x0 + r} ${y0}`,
    "Z",
  ].join(" ");
}

/** Frameless optical small variant for 24/32px frames (zero border, zero shadow). */
function buildSmallAppSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <linearGradient id="bg-sm" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FCFCFD"/>
      <stop offset="60%" stop-color="#F2F2F5"/>
      <stop offset="100%" stop-color="#E5E5EC"/>
    </linearGradient>
  </defs>
  <path d="${superellipsePath(28, 28, 968, 0.245)}" fill="url(#bg-sm)"/>
  <path d="M 190 374 L 388 472 L 190 570" fill="none" stroke="#111114" stroke-width="92" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M 834 374 L 636 472 L 834 570" fill="none" stroke="#111114" stroke-width="92" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="418" y="604" width="188" height="80" rx="40" fill="#111114"/>
</svg>`;
}

/** Frameless optical micro variant for 16px frame inside `icon.ico` (zero border, zero shadow). */
function buildMicroAppSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <linearGradient id="bg-xs" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#EAEAEF"/>
    </linearGradient>
  </defs>
  <path d="${superellipsePath(24, 24, 976, 0.27)}" fill="url(#bg-xs)"/>
  <path d="M 164 358 L 382 466 L 164 574" fill="none" stroke="#0D0D10" stroke-width="106" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M 860 358 L 642 466 L 860 574" fill="none" stroke="#0D0D10" stroke-width="106" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="408" y="610" width="208" height="90" rx="45" fill="#0D0D10"/>
</svg>`;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes a non-interlaced 8-bit RGB or RGBA PNG buffer into packed RGBA pixels. */
export function decodePngRgba(png: Uint8Array): RgbaImage {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature.");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= buf.byteLength) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.byteLength) throw new Error(`Truncated PNG chunk "${type}".`);
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8] ?? 0;
      colorType = chunk[9] ?? 0;
      interlace = chunk[12] ?? 0;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0) throw new Error("Missing or empty PNG IHDR.");
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); expected 8-bit RGB/RGBA.`,
    );
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expected = height * (stride + 1);
  if (raw.byteLength < expected) {
    throw new Error(`Unexpected inflated PNG size: got ${raw.byteLength}, expected ${expected}.`);
  }
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[srcRow + x] ?? 0;
      const left = x >= bpp ? (recon[dstRow + x - bpp] ?? 0) : 0;
      const up = y > 0 ? (recon[dstRow - stride + x] ?? 0) : 0;
      const upLeft = x >= bpp && y > 0 ? (recon[dstRow - stride + x - bpp] ?? 0) : 0;
      let decoded: number;
      if (filter === 0) decoded = value;
      else if (filter === 1) decoded = value + left;
      else if (filter === 2) decoded = value + up;
      else if (filter === 3) decoded = value + Math.floor((left + up) / 2);
      else if (filter === 4) decoded = value + paethPredictor(left, up, upLeft);
      else throw new Error(`Unsupported PNG scanline filter ${filter} at row ${y}.`);
      recon[dstRow + x] = decoded & 0xff;
    }
  }
  if (colorType === 6) {
    return { width, height, data: recon };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.byteLength; i += 3, j += 4) {
    rgba[j] = recon[i] ?? 0;
    rgba[j + 1] = recon[i + 1] ?? 0;
    rgba[j + 2] = recon[i + 2] ?? 0;
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i++) {
    c = (CRC32_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.byteLength);
  out.writeUInt32BE(data.byteLength, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.byteLength)), 8 + data.byteLength);
  return out;
}

/** Encodes packed 8-bit RGBA pixels as a valid compressed PNG buffer. */
export function encodePngRgba(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const stride = width * 4;
  if (data.byteLength !== height * stride) {
    throw new Error(`RGBA buffer size mismatch for ${width}×${height}.`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter None
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, dst + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Crops a rectangular sub-image from an RGBA sprite sheet. */
export function cropRgba(sheet: RgbaImage, x: number, y: number, width: number, height: number): RgbaImage {
  if (x < 0 || y < 0 || x + width > sheet.width || y + height > sheet.height) {
    throw new Error(`Crop (${x},${y},${width}×${height}) out of sheet bounds (${sheet.width}×${sheet.height}).`);
  }
  const out = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const srcStart = ((y + row) * sheet.width + x) * 4;
    out.set(sheet.data.subarray(srcStart, srcStart + width * 4), row * width * 4);
  }
  return { width, height, data: out };
}

/** Encodes one RGBA frame as a 32-bit BGRA ICO DIB (BITMAPINFOHEADER + bottom-up XOR + 1bpp AND mask). */
function encodeIcoDib(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const headerSize = 40;
  const xorSize = width * height * 4;
  const andRowBytes = Math.ceil(width / 32) * 4;
  const andSize = andRowBytes * height;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(width, 4);
  buf.writeInt32LE(height * 2, 8); // ICO DIB doubles height to account for XOR + AND masks
  buf.writeUInt16LE(1, 12); // planes
  buf.writeUInt16LE(32, 14); // bpp (BGRA)
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20);

  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y; // bottom-up rows
    const xorRow = headerSize + y * width * 4;
    const andRow = headerSize + xorSize + y * andRowBytes;
    for (let x = 0; x < width; x++) {
      const si = (srcY * width + x) * 4;
      const di = xorRow + x * 4;
      const a = data[si + 3] ?? 0;
      buf[di] = data[si + 2] ?? 0; // B
      buf[di + 1] = data[si + 1] ?? 0; // G
      buf[di + 2] = data[si] ?? 0; // R
      buf[di + 3] = a; // A
      if (a === 0) {
        const byteIndex = andRow + (x >>> 3);
        buf[byteIndex] = (buf[byteIndex] ?? 0) | (0x80 >>> (x & 7));
      }
    }
  }
  return buf;
}

/** Packs RGBA frames into a standard Win32 `.ico` binary container. */
export function encodeIco(frames: readonly IcoFrameInput[]): Buffer {
  if (frames.length === 0) throw new Error("ICO requires at least one frame.");
  const payloads = frames.map((frame) => {
    if (frame.width <= 0 || frame.width > 256 || frame.height <= 0 || frame.height > 256) {
      throw new Error(`ICO frame size out of range: ${frame.width}×${frame.height}.`);
    }
    return frame.asPng === true ? encodePngRgba(frame) : encodeIcoDib(frame);
  });
  const headerSize = 6 + frames.length * 16;
  const totalSize = headerSize + payloads.reduce((sum, p) => sum + p.byteLength, 0);
  const out = Buffer.alloc(totalSize);
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type = icon
  out.writeUInt16LE(frames.length, 4);

  let dataOffset = headerSize;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const payload = payloads[i];
    if (frame === undefined || payload === undefined) continue;
    const entry = 6 + i * 16;
    out[entry] = frame.width === 256 ? 0 : frame.width;
    out[entry + 1] = frame.height === 256 ? 0 : frame.height;
    out[entry + 2] = 0; // color count
    out[entry + 3] = 0; // reserved
    out.writeUInt16LE(1, entry + 4); // planes
    out.writeUInt16LE(32, entry + 6); // bit count
    out.writeUInt32LE(payload.byteLength, entry + 8);
    out.writeUInt32LE(dataOffset, entry + 12);
    payload.copy(out, dataOffset);
    dataOffset += payload.byteLength;
  }
  return out;
}

function assertTransparentCorners(img: RgbaImage, label: string): void {
  const corners: readonly [number, number][] = [
    [0, 0],
    [img.width - 1, 0],
    [0, img.height - 1],
    [img.width - 1, img.height - 1],
  ];
  for (const [cx, cy] of corners) {
    const alpha = img.data[(cy * img.width + cx) * 4 + 3] ?? 255;
    if (alpha !== 0) {
      throw new Error(`Expected transparent corner (${cx},${cy}) in "${label}", got alpha=${alpha}.`);
    }
  }
}

function findHeadlessBrowser(): string {
  const envOverride = process.env.SOKAMI_BROWSER_PATH?.trim();
  if (envOverride !== undefined && envOverride !== "" && existsSync(envOverride)) {
    return envOverride;
  }
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (found === undefined) {
    throw new Error("Could not find Microsoft Edge or Google Chrome. Set SOKAMI_BROWSER_PATH to a Chromium binary.");
  }
  return found;
}

interface Placement {
  readonly id: string;
  readonly svg: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

function renderSpriteSheet(placements: readonly Placement[], width: number, height: number): RgbaImage {
  const browser = findHeadlessBrowser();
  const workDir = mkdtempSync(join(tmpdir(), "sokami-icons-"));
  const profileDir = join(workDir, "edge-profile");
  const htmlPath = join(workDir, "sheet.html");
  const pngPath = join(workDir, "sheet.png");
  mkdirSync(profileDir, { recursive: true });
  try {
    const items = placements
      .map((p) => {
        const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(p.svg)}`;
        return `<img src="${uri}" style="position:absolute;left:${p.x}px;top:${p.y}px;width:${p.size}px;height:${p.size}px;display:block;"/>`;
      })
      .join("\n");
    const html = `<!doctype html>
<html>
<head><meta charset="utf-8"/>
<style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: transparent; overflow: hidden; }
</style>
</head>
<body>
${items}
</body>
</html>`;
    writeFileSync(htmlPath, html, "utf8");
    const res = spawnSync(
      browser,
      [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--default-background-color=00000000",
        "--force-device-scale-factor=1",
        "--hide-scrollbars",
        `--user-data-dir=${profileDir}`,
        `--window-size=${width},${height}`,
        `--screenshot=${pngPath}`,
        pathToFileURL(htmlPath).href,
      ],
      { stdio: "pipe", timeout: 30_000 },
    );
    if (res.error !== undefined) throw res.error;
    if (res.status !== 0 || !existsSync(pngPath)) {
      const stderr = res.stderr?.toString("utf8").trim() ?? "";
      throw new Error(`Headless browser screenshot failed (code=${res.status ?? "null"}): ${stderr}`);
    }
    return decodePngRgba(readFileSync(pngPath));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function generateDesktopIcons(buildDir: string): void {
  const masterSvg = readFileSync(join(buildDir, "icon.svg"), "utf8");
  const smallAppSvg = buildSmallAppSvg();
  const microAppSvg = buildMicroAppSvg();
  const trayDarkSvg = readFileSync(join(buildDir, "tray-on-dark.svg"), "utf8");
  const trayLightSvg = readFileSync(join(buildDir, "tray-on-light.svg"), "utf8");

  const appSizes = [16, 24, 32, 48, 64, 128, 256] as const;
  const traySizes = [16, 20, 24, 32, 40, 48, 64] as const;
  const gap = 16;

  const placements: Placement[] = [];
  let cursorX = gap;
  for (const size of appSizes) {
    const svg = size >= 48 ? masterSvg : size >= 24 ? smallAppSvg : microAppSvg;
    placements.push({ id: `app-${size}`, svg, x: cursorX, y: gap, size });
    cursorX += size + gap;
  }
  const row2Y = gap + 256 + gap;
  cursorX = gap;
  for (const size of traySizes) {
    placements.push({ id: `tray-dark-${size}`, svg: trayDarkSvg, x: cursorX, y: row2Y, size });
    cursorX += size + gap;
  }
  const row3Y = row2Y + 64 + gap;
  cursorX = gap;
  for (const size of traySizes) {
    placements.push({ id: `tray-light-${size}`, svg: trayLightSvg, x: cursorX, y: row3Y, size });
    cursorX += size + gap;
  }
  const row4Y = row3Y + 64 + gap;
  placements.push({ id: "app-512", svg: masterSvg, x: gap, y: row4Y, size: 512 });

  const sheetWidth = 800;
  const sheetHeight = row4Y + 512 + gap;
  const sheet = renderSpriteSheet(placements, sheetWidth, sheetHeight);

  const byId = new Map<string, RgbaImage>();
  for (const p of placements) {
    const cropped = cropRgba(sheet, p.x, p.y, p.size, p.size);
    assertTransparentCorners(cropped, p.id);
    byId.set(p.id, cropped);
  }

  const getImg = (id: string): RgbaImage => {
    const img = byId.get(id);
    if (img === undefined) throw new Error(`Missing rendered frame "${id}".`);
    return img;
  };
  const getFrame = (id: string, asPng = false): IcoFrameInput => {
    const img = getImg(id);
    return { width: img.width, height: img.height, data: img.data, asPng };
  };

  const iconIco = encodeIco(appSizes.map((s) => getFrame(`app-${s}`, s === 256)));
  const trayDarkIco = encodeIco(traySizes.map((s) => getFrame(`tray-dark-${s}`)));
  const trayLightIco = encodeIco(traySizes.map((s) => getFrame(`tray-light-${s}`)));
  const iconPng = encodePngRgba(getImg("app-512"));
  const trayDarkPng = encodePngRgba(getImg("tray-dark-32"));
  const trayLightPng = encodePngRgba(getImg("tray-light-32"));

  writeFileSync(join(buildDir, "icon.ico"), iconIco);
  writeFileSync(join(buildDir, "icon.png"), iconPng);
  writeFileSync(join(buildDir, "tray-on-dark.ico"), trayDarkIco);
  writeFileSync(join(buildDir, "tray-on-light.ico"), trayLightIco);
  writeFileSync(join(buildDir, "tray-on-dark.png"), trayDarkPng);
  writeFileSync(join(buildDir, "tray-on-light.png"), trayLightPng);

  console.log(
    `Generated icon.ico (${iconIco.byteLength} B, ${appSizes.length} frames), icon.png (${iconPng.byteLength} B, 512px), tray-on-dark.ico/.png (${trayDarkIco.byteLength}/${trayDarkPng.byteLength} B), tray-on-light.ico/.png (${trayLightIco.byteLength}/${trayLightPng.byteLength} B)`,
  );
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  const buildDir = resolve(import.meta.dirname, "..", "apps", "desktop", "build");
  generateDesktopIcons(buildDir);
}
