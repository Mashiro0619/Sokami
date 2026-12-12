import assert from "node:assert/strict";
import { test } from "node:test";
import { type ReadTextPage, readTextPages } from "./text-pages.ts";

test("preview and copy honor Unicode boundaries, BOM and all continuation offsets", async () => {
  const text = `\uFEFF${"a".repeat(512 * 1024 - 4)}🌱${"批注\r\n".repeat(100000)}`;
  const data = Buffer.from(text);
  const source = { resourceId: "paste", sizeBytes: data.length };
  const offsets: number[] = [];
  const read: ReadTextPage<string> = async (_, offset, max) => {
    offsets.push(offset);
    const chunk = data.subarray(offset, offset + max);
    return {
      text: new TextDecoder("utf8", { ignoreBOM: true }).decode(chunk, { stream: true }),
      totalBytes: data.length,
      truncated: offset + chunk.length < data.length,
    };
  };
  const preview = await readTextPages(source, read, 512 * 1024);
  assert.equal(preview?.shownBytes, 512 * 1024 - 1);
  assert.equal(preview?.totalBytes, data.length);
  assert.deepEqual(offsets, [0]);
  assert.equal((await readTextPages(source, read))?.text, text);
  assert.equal(offsets[2], 512 * 1024 - 1);
  assert.equal((await readTextPages({ ...source, inlineText: text }, read, 512 * 1024))?.text, preview?.text);
});
test("an incomplete or stale resource is never passed off as complete text", async () => {
  const source = { resourceId: "paste", sizeBytes: 5, inlineText: "part" };
  const read: ReadTextPage<string> = async (_, offset) =>
    offset ? null : { text: "part", totalBytes: 5, truncated: true };
  assert.equal(await readTextPages(source, read), null);
  for (const page of [
    { text: "part", totalBytes: 4, truncated: false },
    { text: "part", totalBytes: 5, truncated: false },
    { text: "", totalBytes: 5, truncated: true },
  ]) {
    assert.equal(await readTextPages(source, async () => page), null);
  }
});
