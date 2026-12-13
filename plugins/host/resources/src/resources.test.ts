// Tests for `@sokami/host-resources`: plugin lifecycle, RPC handlers, content-addressed storage, image sniffing,
// shared-ID session forks, path-boundary enforcement, decompression bomb guards, refcount GC and WASM downscaling.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError, newId } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";
import * as storagePlugin from "@sokami/host-storage";
import { guessMimeType, sniffImage } from "./image-meta.ts";
import * as resourcesPlugin from "./index.ts";
import { ResourceErrorCode, type ResourceMeta, type UploadLimits } from "./protocol.ts";
import { createResourceStore } from "./store.ts";

interface RpcMethodDef {
  allowRemote?: boolean;
  params: { safeParse(raw: unknown): { success: boolean; data?: unknown } };
  handler(params: unknown, call: { connection: string; signal: AbortSignal }): unknown;
}

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "credentials"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly methods = new Map<string, RpcMethodDef>();
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(name: string, definition: RpcMethodDef): () => void {
    const methods = this.methods;
    return this.ctx.effect(() => {
      methods.set(name, definition);
      return () => void methods.delete(name);
    });
  }
  notify(): void {}
}

/** Builds a valid PNG IHDR header buffer (for header sniffing and dimension tests). */
function minimalPngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

/** Real valid 1x1 red PNG (passes full decoder + photon-node). */
const REAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

async function setupEnv(options?: { resizer?: Parameters<typeof createResourceStore>[0]["resizer"] }) {
  const dir = await mkdtemp(join(tmpdir(), "sokami-resources-test-"));
  const dataDir = join(dir, "data");
  const ctx = new Context();
  let rpc: FakeRpc | undefined;
  let user: Context | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, dataDir);
      rpc = new FakeRpc(inner);
    },
  });
  await ctx.plugin(storagePlugin);
  await ctx.plugin(resourcesPlugin, {});
  await ctx.plugin({
    name: "user",
    inject: ["resources", "storage"],
    apply(inner: Context) {
      user = inner;
    },
  });
  assert.ok(user !== undefined && rpc !== undefined);
  const inner = user;
  const methods = rpc.methods;
  const store =
    options?.resizer === undefined
      ? inner.resources
      : createResourceStore({
          storage: inner.storage,
          rootDir: join(dataDir, "resources"),
          now: () => 1_763_000_000_000,
          resizer: options.resizer,
        });
  return {
    dir,
    dataDir,
    ctx: inner,
    rpc,
    store,
    async callRpc(method: string, params: unknown, connection = "test"): Promise<unknown> {
      const def = methods.get(method);
      assert.ok(def !== undefined, `RPC method ${method} not registered`);
      const parsed = def.params.safeParse(params);
      assert.ok(parsed.success, `RPC params rejected for ${method}`);
      return await def.handler(parsed.data, { connection, signal: new AbortController().signal });
    },
    async cleanup() {
      await ctx.fiber.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("remote uploads enforce the advertised byte limit, connection ownership, offsets and cleanup", async () => {
  const env = await setupEnv();
  try {
    const limits = (await env.callRpc("resource/uploadLimits", {})) as UploadLimits;
    assert.equal(limits.maxBytes, 2.5 * 1024 * 1024);
    assert.equal(limits.chunkBytes % 3, 0);
    assert.ok(!env.rpc.methods.get("resource/stageUpload")?.allowRemote);
    const meta = { filename: "log.txt", sizeBytes: limits.maxBytes, mimeType: "text/plain" };
    const begin = async () => (await env.callRpc("resource/beginUpload", meta)) as { uploadId: string };
    const start = env.rpc.methods.get("resource/beginUpload");
    assert.ok(start?.allowRemote);
    assert.equal(start.params.safeParse({ ...meta, sizeBytes: meta.sizeBytes + 1 }).success, false);
    await assert.rejects(env.callRpc("resource/beginUpload", { ...meta, mimeType: "application/zip" }));
    const { uploadId } = await begin();
    const original = Buffer.alloc(limits.maxBytes, 65);
    const first = { uploadId, offset: 0, dataBase64: original.subarray(0, limits.chunkBytes).toString("base64") };
    await assert.rejects(env.callRpc("resource/uploadChunk", first, "other"));
    await assert.rejects(env.callRpc("resource/uploadChunk", { ...first, offset: 1 }));
    await assert.rejects(env.callRpc("resource/uploadChunk", { ...first, dataBase64: "AA==" }));
    let resource: ResourceMeta | undefined;
    for (let offset = 0; offset < original.length; offset += limits.chunkBytes) {
      const data = original.subarray(offset, offset + limits.chunkBytes);
      const request = { uploadId, offset, dataBase64: data.toString("base64") };
      assert.ok(Buffer.byteLength(JSON.stringify(request)) < 140 * 1024);
      const reply = (await env.callRpc("resource/uploadChunk", request)) as {
        nextOffset: number;
        resource?: ResourceMeta;
      };
      assert.equal(reply.nextOffset, offset + data.length);
      assert.equal(reply.resource !== undefined, reply.nextOffset === original.length);
      resource = reply.resource;
    }
    assert.ok(resource);
    assert.equal(resource.sessionId, null);
    assert.deepEqual(await env.store.readBuffer(resource.id), original);
    await assert.rejects(env.callRpc("resource/uploadChunk", first));
    const pending = await begin();
    await env.callRpc("resource/cancelUpload", pending);
    await assert.rejects(env.callRpc("resource/uploadChunk", { ...first, ...pending }));
    const abandoned = await begin();
    for (let i = 0; i < 3; i++) await begin();
    await assert.rejects(begin());
    env.ctx.emit("rpc/disconnected", "test" as ConnectionId, "remote");
    await assert.rejects(env.callRpc("resource/uploadChunk", { ...first, ...abandoned }));
    await begin();
  } finally {
    await env.cleanup();
  }
});

test("sniffImage parses PNG, GIF, JPEG and WebP dimensions and rejects garbage & decompression bombs", () => {
  assert.deepEqual(sniffImage(minimalPngHeader(1920, 1080)), { mimeType: "image/png", width: 1920, height: 1080 });
  assert.deepEqual(sniffImage(REAL_1X1_PNG), { mimeType: "image/png", width: 1, height: 1 });
  // Decompression bomb (>100M pixels or >32768 edge) must be rejected before decoding!
  assert.equal(sniffImage(minimalPngHeader(50_000, 50_000)), null);
  assert.equal(sniffImage(minimalPngHeader(20_000, 20_000)), null);

  const gif = Buffer.alloc(16);
  gif.write("GIF89a", 0, "ascii");
  gif.writeUInt16LE(640, 6);
  gif.writeUInt16LE(480, 8);
  assert.deepEqual(sniffImage(gif), { mimeType: "image/gif", width: 640, height: 480 });

  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01,
    0x11, 0x00, 0xff, 0xd9,
  ]);
  assert.deepEqual(sniffImage(jpeg), { mimeType: "image/jpeg", width: 800, height: 600 });

  // Truncated JPEG SOF segment must return null instead of reading out-of-bounds.
  const badJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08, 0x00]);
  assert.equal(sniffImage(badJpeg), null);

  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "ascii");
  webp.write("WEBP", 8, "ascii");
  webp.write("VP8X", 12, "ascii");
  webp[24] = 0xff;
  webp[25] = 0x04;
  webp[26] = 0x00;
  webp[27] = 0xcf;
  webp[28] = 0x02;
  webp[29] = 0x00;
  assert.deepEqual(sniffImage(webp), { mimeType: "image/webp", width: 1280, height: 720 });

  // Truncated WebP VP8L header (<25 bytes) must return null.
  const shortWebp = Buffer.alloc(20);
  shortWebp.write("RIFF", 0, "ascii");
  shortWebp.write("WEBP", 8, "ascii");
  shortWebp.write("VP8L", 12, "ascii");
  assert.equal(sniffImage(shortWebp), null);

  assert.equal(sniffImage(Buffer.from("not an image")), null);
  assert.equal(guessMimeType("notes.md"), "text/markdown; charset=utf-8");
  assert.equal(guessMimeType("report.PDF"), "application/pdf");
  assert.equal(guessMimeType("archive.bin"), "application/octet-stream");
});

test("content-addressed dedup, shared-ID session fork refs, ownership checks and orphan blob GC", async () => {
  const env = await setupEnv();
  try {
    const s1 = newId("ses");
    const s2 = newId("ses");
    const s3 = newId("ses");
    const payload = Buffer.from("hello tool output\nline 2\n", "utf8");

    const r1 = await env.store.createFromBuffer({
      data: payload,
      kind: "tool_output",
      mimeType: "text/plain; charset=utf-8",
      filename: "out.txt",
      sessionId: s1,
    });
    const blobPath = env.store.getBlobPath(r1.id);
    assert.ok(blobPath !== undefined && existsSync(blobPath));
    assert.equal(env.store.isOwnedBySession(r1.id, s1), true);
    assert.equal(env.store.isOwnedBySession(r1.id, s2), false);
    assert.equal(env.store.isBlobOwnedBySession(blobPath, s1), true);
    assert.equal(env.store.isBlobOwnedBySession(blobPath, s2), false);

    // Fork shares the EXACT same ResourceId via resources_session_ref so copied events stay valid after s1 deletion!
    const cloned = env.store.cloneForSession([r1.id], s2);
    const r2 = cloned.get(r1.id);
    assert.ok(r2 !== undefined);
    assert.equal(r2.id, r1.id);
    assert.equal(r2.sha256, r1.sha256);
    assert.equal(env.store.isOwnedBySession(r1.id, s2), true);
    assert.equal(env.store.isOwnedBySession(r1.id, s3), false);

    // Deleting source session s1 MUST keep r1 alive for forked session s2!
    assert.equal(await env.store.deleteForSession(s1), 1);
    assert.ok(env.store.get(r1.id) !== undefined);
    assert.equal(env.store.isOwnedBySession(r1.id, s1), false);
    assert.equal(env.store.isOwnedBySession(r1.id, s2), true);
    assert.ok(existsSync(blobPath));
    assert.deepEqual(await env.store.readBuffer(r2.id), payload);

    // Deleting last referencing session s2 finally deletes metadata + blob file!
    assert.equal(await env.store.deleteForSession(s2), 1);
    assert.equal(env.store.get(r2.id), undefined);
    assert.equal(existsSync(blobPath), false);
  } finally {
    await env.cleanup();
  }
});

test("desktop output reads require a unique owned output and can retry after the original blob is restored", async () => {
  const env = await setupEnv();
  try {
    const source = newId("ses");
    const fork = newId("ses");
    const other = newId("ses");
    const save = (sessionId: typeof source, text: string, kind: "file" | "tool_output" = "tool_output") =>
      env.store.createFromBuffer({
        data: Buffer.from(text),
        kind,
        mimeType: "text/plain",
        filename: "grep-c1.txt",
        sessionId,
      });
    const output = await save(source, "OK📄!");
    const file = await save(source, "unrelated attachment", "file");
    const foreign = await save(other, "different session");
    const another = await save(source, "different call");
    const method = env.rpc.methods.get("resource/readToolOutput");
    assert.ok(method && !method.allowRemote);
    const params = { sessionId: source, resourceIds: [file.id, output.id, output.id] };
    for (const invalid of [
      { maxBytes: 524289 },
      { offsetBytes: -1 },
      { resourceIds: [] },
      { resourceIds: Array(65).fill(output.id) },
    ]) {
      assert.equal(method.params.safeParse({ ...params, ...invalid }).success, false);
    }
    const read = (resourceIds: typeof params.resourceIds, sessionId = source) =>
      env.callRpc("resource/readToolOutput", { sessionId, resourceIds });
    const missing = (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.notFound;
    await assert.rejects(read([file.id]), missing);
    await assert.rejects(read([foreign.id]), missing);
    await assert.rejects(read([output.id, another.id]), missing);
    await assert.rejects(read([output.id], fork), missing);
    assert.deepEqual(await env.callRpc("resource/readToolOutput", { ...params, maxBytes: 4 }), {
      text: "OK",
      totalBytes: 7,
      truncated: true,
    });
    assert.deepEqual(await env.callRpc("resource/readToolOutput", { ...params, offsetBytes: 2 }), {
      text: "📄!",
      totalBytes: 7,
      truncated: false,
    });
    env.store.cloneForSession([output.id], fork);
    await env.store.deleteForSession(source);
    const path = env.store.getBlobPath(output.id);
    assert.ok(path);
    await rm(path);
    await assert.rejects(
      read([output.id], fork),
      (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.readFailed,
    );
    await writeFile(path, "OK📄!");
    assert.deepEqual(await read([output.id], fork), { text: "OK📄!", totalBytes: 7, truncated: false });
    await assert.rejects(read([output.id], source), missing);
  } finally {
    await env.cleanup();
  }
});

test("readTextSlice avoids splitting UTF-8 characters and resource/* RPC validates base64 & file boundaries", async () => {
  const env = await setupEnv();
  try {
    const staged = (await env.callRpc("resource/stageUpload", {
      dataBase64: Buffer.from("0123456789abcdef", "utf8").toString("base64"),
      kind: "paste",
      mimeType: "text/plain; charset=utf-8",
      filename: "snippet.txt",
    })) as { resource: { id: string; sizeBytes: number } };
    assert.equal(staged.resource.sizeBytes, 16);

    const meta = (await env.callRpc("resource/getMeta", { resourceId: staged.resource.id })) as {
      resource: { filename: string };
    };
    assert.equal(meta.resource.filename, "snippet.txt");

    const first = await env.callRpc("resource/readText", {
      resourceId: staged.resource.id,
      offsetBytes: 0,
      maxBytes: 10,
    });
    assert.deepEqual(first, { text: "0123456789", totalBytes: 16, truncated: true });

    const rest = await env.callRpc("resource/readText", {
      resourceId: staged.resource.id,
      offsetBytes: 10,
      maxBytes: 10,
    });
    assert.deepEqual(rest, { text: "abcdef", totalBytes: 16, truncated: false });

    // Multi-byte UTF-8 text sliced mid-character must NOT emit U+FFFD replacement characters!
    const utf8Res = await env.store.createFromBuffer({
      data: Buffer.from("你好世界中文测试", "utf8"),
      kind: "paste",
      mimeType: "text/plain; charset=utf-8",
    });
    const slice1 = await env.store.readTextSlice(utf8Res.id, { offsetBytes: 0, maxBytes: 4 });
    assert.equal(slice1.text.includes("\uFFFD"), false);
    assert.equal(slice1.text, "你");
    const slice2 = await env.store.readTextSlice(utf8Res.id, { offsetBytes: 1, maxBytes: 5 });
    assert.equal(slice2.text.includes("\uFFFD"), false);
    assert.equal(slice2.text, "好");

    await assert.rejects(
      () => env.callRpc("resource/getMeta", { resourceId: newId("res") }),
      (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.notFound,
    );

    // P0-7: `resource/stageFile` blocks relative paths, UNC, device paths, secrets (.env/.pem/.sokami) and Sokami dataDir!
    const secretEnv = join(env.dir, ".env");
    const secretPem = join(env.dir, "server.pem");
    const sokamiSub = join(env.dir, ".sokami");
    await mkdir(sokamiSub, { recursive: true });
    await writeFile(secretEnv, "API_KEY=secret");
    await writeFile(secretPem, "-----BEGIN PRIVATE KEY-----");
    await writeFile(join(sokamiSub, "rules.json"), "{}");
    await mkdir(env.dataDir, { recursive: true });
    const fakeDb = join(env.dataDir, "sokami.db");
    await writeFile(fakeDb, "sqlite-secret");

    for (const blockedPath of [
      "relative.txt",
      "\\\\attacker\\share\\secret.txt",
      "//attacker/share/secret.txt",
      "\\\\.\\PhysicalDrive0",
      secretEnv,
      secretPem,
      join(sokamiSub, "rules.json"),
      fakeDb,
    ]) {
      await assert.rejects(
        () => env.callRpc("resource/stageFile", { filePath: blockedPath, kind: "file" }),
        (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.readFailed,
        `expected stageFile to block: ${blockedPath}`,
      );
    }

    // Invalid base64 rejected at RPC schema boundary.
    const stageUploadDef = env.rpc.methods.get("resource/stageUpload");
    assert.ok(stageUploadDef !== undefined);
    assert.equal(stageUploadDef.params.safeParse({ dataBase64: "!!!not-base64!!!", kind: "paste" }).success, false);
  } finally {
    await env.cleanup();
  }
});

test("only the last thumbnail reader cancels shared resizing and a new request can start immediately", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const env = await setupEnv({
    resizer: async (_source, _mime, _limits, signal) => {
      assert.ok(signal);
      if (++calls === 1) {
        started.resolve(signal);
        return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
      return { buffer: Buffer.from("ok"), mimeType: "image/jpeg", width: 160, height: 90 };
    },
  });
  try {
    const { id } = await env.store.createFromBuffer({
      data: minimalPngHeader(3840, 2160),
      kind: "image",
      mimeType: "image/png",
    });
    assert.ok("readImageDataUrl" in env.store);
    const a = new AbortController();
    const b = new AbortController();
    const first = env.store.readImageDataUrl(id, 160, a.signal);
    const second = env.store.readImageDataUrl(id, 160, b.signal);
    const signal = await started.promise;
    a.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal(signal.aborted, false);
    b.abort();
    assert.equal(signal.aborted, true);
    const next = env.store.readImageDataUrl(id, 160);
    await assert.rejects(second, { name: "AbortError" });
    assert.equal((await next).width, 160);
    assert.equal(calls, 2);
  } finally {
    await env.cleanup();
  }
});

test("image validation, lazy variant caching, strict maxBytes and gcOrphans cleanup", async () => {
  let resizeCalls = 0;
  const env = await setupEnv({
    resizer: async (_source, _mime, limits) => {
      resizeCalls += 1;
      return {
        buffer: Buffer.from("fake-resized-jpeg"),
        mimeType: "image/jpeg",
        width: limits.maxDimension,
        height: Math.round((limits.maxDimension * 9) / 16),
      };
    },
  });
  try {
    await assert.rejects(
      () =>
        env.store.createFromBuffer({
          data: Buffer.from("plain text"),
          kind: "image",
          mimeType: "image/png",
        }),
      (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.invalidImage,
    );

    const small = await env.store.createFromBuffer({
      data: REAL_1X1_PNG,
      kind: "image",
      mimeType: "image/png",
    });
    const pass = await env.store.ensureImageVariant(small.id, { maxDimension: 1568, maxBytes: 4 * 1024 * 1024 });
    assert.equal(pass.resized, false);
    assert.equal(pass.width, 1);
    assert.equal(resizeCalls, 0);

    const big = await env.store.createFromBuffer({
      data: minimalPngHeader(3840, 2160),
      kind: "image",
      mimeType: "image/png",
    });
    const v1 = await env.store.ensureImageVariant(big.id, { maxDimension: 1568, maxBytes: 1_000_000 });
    assert.equal(v1.resized, true);
    assert.equal(v1.width, 1568);
    assert.equal(resizeCalls, 1);

    const v2 = await env.store.ensureImageVariant(big.id, { maxDimension: 1568, maxBytes: 1_000_000 });
    assert.equal(v2.resized, true);
    assert.equal(resizeCalls, 1, "second call must hit SQLite+disk variant cache");

    // Strict maxBytes enforcement when resizer output still exceeds limit.
    await assert.rejects(
      () => env.store.ensureImageVariant(big.id, { maxDimension: 100, maxBytes: 5 }),
      (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.tooLarge,
    );

    const sid = newId("ses");
    env.store.attachToSession([big.id], sid);
    assert.equal(env.store.get(big.id)?.sessionId, sid);
    assert.equal(await env.store.deleteForSession(sid), 1);
    assert.equal(env.store.get(big.id), undefined);

    // `small` was never attached to a session -> gcOrphans(0) removes it cleanly!
    const gc = await env.store.gcOrphans(0);
    assert.ok(gc.removedResources >= 1);
    assert.equal(env.store.get(small.id), undefined);
  } finally {
    await env.cleanup();
  }
});

test("createFromFile and photon-node worker enforce maxBytes and resize a real PNG end-to-end", async () => {
  const env = await setupEnv();
  try {
    const filePath = join(env.dir, "sample.png");
    await writeFile(filePath, REAL_1X1_PNG);
    const staged = (await env.callRpc("resource/stageFile", {
      filePath,
      kind: "image",
    })) as { resource: { id: ReturnType<typeof newId<"res">>; filename: string; width: number; height: number } };
    assert.equal(staged.resource.filename, "sample.png");
    assert.equal(staged.resource.width, 1);
    assert.equal(staged.resource.height, 1);

    // Real 1x1 PNG (~68 bytes) with impossible maxBytes: 10 must strictly reject with ResourceErrorCode.tooLarge!
    await assert.rejects(
      () => env.ctx.resources.ensureImageVariant(staged.resource.id, { maxDimension: 1, maxBytes: 10 }),
      (error: unknown) => isSokamiError(error) && error.code === ResourceErrorCode.tooLarge,
    );

    const preview = (await env.callRpc("resource/readImageDataUrl", { resourceId: staged.resource.id })) as {
      dataUrl: string;
    };
    assert.ok(preview.dataUrl.startsWith("data:image/png;base64,"));
  } finally {
    await env.cleanup();
  }
});
