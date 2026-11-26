// Zero-dependency binary image header sniffing for PNG, JPEG, GIF and WebP.

export interface SniffedImage {
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width: number;
  height: number;
}

function readU16BE(data: Uint8Array, offset: number): number {
  return ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0);
}

function readU16LE(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8);
}

function readU24LE(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8) | ((data[offset + 2] ?? 0) << 16);
}

function readU32BE(data: Uint8Array, offset: number): number {
  return (
    (((data[offset] ?? 0) << 24) >>> 0) +
    ((data[offset + 1] ?? 0) << 16) +
    ((data[offset + 2] ?? 0) << 8) +
    (data[offset + 3] ?? 0)
  );
}

function asciiAt(data: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(data[offset + i] ?? 0);
  }
  return out;
}

export const MAX_IMAGE_EDGE = 32_768;
export const MAX_IMAGE_PIXELS = 100_000_000;

function validDimensions(width: number, height: number): boolean {
  return (
    width > 0 && height > 0 && width <= MAX_IMAGE_EDGE && height <= MAX_IMAGE_EDGE && width * height <= MAX_IMAGE_PIXELS
  );
}

function sniffPng(data: Uint8Array): SniffedImage | null {
  if (data.length < 24) return null;
  if (
    data[0] !== 0x89 ||
    data[1] !== 0x50 ||
    data[2] !== 0x4e ||
    data[3] !== 0x47 ||
    data[4] !== 0x0d ||
    data[5] !== 0x0a ||
    data[6] !== 0x1a ||
    data[7] !== 0x0a
  ) {
    return null;
  }
  if (asciiAt(data, 12, 4) !== "IHDR") return null;
  const width = readU32BE(data, 16);
  const height = readU32BE(data, 20);
  if (!validDimensions(width, height)) return null;
  return { mimeType: "image/png", width, height };
}

function sniffGif(data: Uint8Array): SniffedImage | null {
  if (data.length < 10) return null;
  const header = asciiAt(data, 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  const width = readU16LE(data, 6);
  const height = readU16LE(data, 8);
  if (!validDimensions(width, height)) return null;
  return { mimeType: "image/gif", width, height };
}

function sniffJpeg(data: Uint8Array): SniffedImage | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < data.length && data[offset] === 0xff) offset += 1;
    if (offset >= data.length) break;
    const marker = data[offset] ?? 0;
    offset += 1;
    // Standalone markers without length field (TEM, RST0-RST7, SOI, EOI).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if (offset + 1 >= data.length) break;
    const segmentLength = readU16BE(data, offset);
    if (segmentLength < 2 || offset + segmentLength > data.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 (skip DHT=C4, JPG=C8, DAC=CC).
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7 || offset + 7 > data.length) return null;
      const height = readU16BE(data, offset + 3);
      const width = readU16BE(data, offset + 5);
      if (!validDimensions(width, height)) return null;
      return { mimeType: "image/jpeg", width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function sniffWebp(data: Uint8Array): SniffedImage | null {
  if (data.length < 25) return null;
  if (asciiAt(data, 0, 4) !== "RIFF" || asciiAt(data, 8, 4) !== "WEBP") return null;
  const chunk = asciiAt(data, 12, 4);
  if (chunk === "VP8X") {
    if (data.length < 30) return null;
    const width = readU24LE(data, 24) + 1;
    const height = readU24LE(data, 27) + 1;
    return validDimensions(width, height) ? { mimeType: "image/webp", width, height } : null;
  }
  if (chunk === "VP8L") {
    if (data[20] !== 0x2f) return null;
    const b0 = data[21] ?? 0;
    const b1 = data[22] ?? 0;
    const b2 = data[23] ?? 0;
    const b3 = data[24] ?? 0;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return validDimensions(width, height) ? { mimeType: "image/webp", width, height } : null;
  }
  if (chunk === "VP8 ") {
    if (data.length < 30) return null;
    if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) return null;
    const width = readU16LE(data, 26) & 0x3fff;
    const height = readU16LE(data, 28) & 0x3fff;
    return validDimensions(width, height) ? { mimeType: "image/webp", width, height } : null;
  }
  return null;
}

/** Validates image magic bytes and extracts pixel dimensions for PNG, JPEG, GIF and WebP. */
export function sniffImage(data: Uint8Array): SniffedImage | null {
  return sniffPng(data) ?? sniffJpeg(data) ?? sniffGif(data) ?? sniffWebp(data);
}

/** Best-effort MIME type from a file extension for non-image files. */
export function guessMimeType(filename: string | null): string {
  if (filename === null) return "application/octet-stream";
  const lower = filename.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  const table: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".ts": "text/typescript; charset=utf-8",
    ".tsx": "text/typescript; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".jsx": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
  };
  return table[ext] ?? "application/octet-stream";
}
