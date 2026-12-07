import assert from "node:assert/strict";
import { test } from "node:test";
import { cropRgba, decodePngRgba, encodeIco, encodePngRgba } from "./generate-icons.ts";

test("PNG RGBA encode/decode round-trips exact pixels including alpha transparency", () => {
  const width = 4;
  const height = 3;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37) & 0xff;
  // Explicit fully transparent corner at (0, 0).
  data[3] = 0;

  const encoded = encodePngRgba({ width, height, data });
  const decoded = decodePngRgba(encoded);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(decoded.data, data);
});

test("cropRgba extracts exact sub-rectangle and rejects out-of-bounds coordinates", () => {
  const sheet = {
    width: 4,
    height: 4,
    data: new Uint8Array(4 * 4 * 4).map((_, i) => i & 0xff),
  };
  const tile = cropRgba(sheet, 1, 2, 2, 2);
  assert.equal(tile.width, 2);
  assert.equal(tile.height, 2);
  // First pixel (1, 2) in 4x4 sheet starts at ((2*4)+1)*4 = 36.
  assert.deepEqual([...tile.data.subarray(0, 4)], [36, 37, 38, 39]);
  assert.throws(() => cropRgba(sheet, 3, 0, 2, 1), /out of sheet bounds/);
});

test("encodeIco writes 32-bit bottom-up BGRA DIB for small frames and PNG for 256px frame", () => {
  const px16 = new Uint8Array(16 * 16 * 4);
  // Top-left (0,0) transparent; top-right (15,0) opaque red-tinted (R=0x11, G=0x22, B=0x33, A=0xFF).
  const tr = 15 * 4;
  px16[tr] = 0x11;
  px16[tr + 1] = 0x22;
  px16[tr + 2] = 0x33;
  px16[tr + 3] = 0xff;

  const px256 = new Uint8Array(256 * 256 * 4);
  const ico = encodeIco([
    { width: 16, height: 16, data: px16 },
    { width: 256, height: 256, data: px256, asPng: true },
  ]);

  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);

  // Entry 0: 16x16 DIB
  assert.equal(ico[6], 16);
  assert.equal(ico[7], 16);
  const off0 = ico.readUInt32LE(6 + 12);
  assert.equal(ico.readUInt32LE(off0), 40); // BITMAPINFOHEADER
  assert.equal(ico.readInt32LE(off0 + 4), 16);
  assert.equal(ico.readInt32LE(off0 + 8), 32); // doubled height for XOR + AND mask
  // Bottom-up: source row 0 sits at DIB row 15.
  const topRightDib = off0 + 40 + (15 * 16 + 15) * 4;
  assert.deepEqual([...ico.subarray(topRightDib, topRightDib + 4)], [0x33, 0x22, 0x11, 0xff]);
  // AND mask: pixel (0,0) transparent -> MSB set at DIB AND row 15 byte 0.
  const andRow15 = off0 + 40 + 16 * 16 * 4 + 15 * 4;
  assert.equal((ico[andRow15] ?? 0) & 0x80, 0x80);

  // Entry 1: 256x256 PNG (width/height encoded as 0 per ICO spec)
  assert.equal(ico[22], 0);
  assert.equal(ico[23], 0);
  const off1 = ico.readUInt32LE(22 + 12);
  assert.deepEqual([...ico.subarray(off1, off1 + 4)], [137, 80, 78, 71]);
});
