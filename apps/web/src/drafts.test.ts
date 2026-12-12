import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import type { DraftRecord } from "@sokami/host-sessions/protocol";
import { createWebDrafts, webDraftText } from "./drafts.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";
import type { StoredUpload, UploadStore } from "./upload-store.ts";
import { createWebUploads } from "./uploads.ts";

function setup() {
  const map = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  });
  const errors: unknown[] = [];
  const make = (url = "https://test.invalid") => createWebDrafts(url, storage, (error) => errors.push(error));
  const connect = (drafts: ReturnType<typeof make>, request: (method: string, params: unknown) => Promise<unknown>) =>
    drafts.connect({ request } as Pick<SokamiRemoteClient, "request">);
  return { make, connect, errors };
}

test("file reservations stay on their own draft, block partial attachments and recover from a failed upload", async () => {
  const { make } = setup();
  const drafts = make();
  const transfers = createWebUploads(drafts);
  const file = new File(["abcdefg"], "hello.txt", { type: "text/plain" });
  const chunks: string[] = [];
  let invalidOffset = true;
  let cancelled = 0;
  const peer = {
    async request(method: string, params: unknown) {
      if (method === "resource/uploadLimits")
        return {
          mimeTypes: ["text/plain"],
          maxBytes: 7,
          maxTotalBytes: 14,
          maxFiles: 2,
          chunkBytes: 3,
          filenameMaxLength: 20,
        };
      if (method === "resource/beginUpload") return { uploadId: "temp" };
      if (method === "resource/cancelUpload") {
        cancelled++;
        return {};
      }
      const { dataBase64, offset } = params as { dataBase64: string; offset: number };
      assert.equal(method, "resource/uploadChunk");
      chunks.push(dataBase64);
      if (invalidOffset) return { nextOffset: 1 };
      const nextOffset = offset + atob(dataBase64).length;
      if (nextOffset < 7) return { nextOffset };
      return {
        nextOffset,
        resource: { id: newId("res"), kind: "file", sizeBytes: 7, filename: file.name, mimeType: file.type },
      };
    },
  } as Pick<SokamiRemoteClient, "request">;
  transfers.connect(peer);
  const failed = transfers.add("new:a", [file]);
  assert.equal(transfers.snapshot().length, 1);
  drafts.edit("new:b", "other");
  await failed;
  assert.equal(cancelled, 1);
  assert.equal(drafts.read("new:a").attachments.length, 0);
  const job = transfers.snapshot()[0];
  assert.equal(job?.problem, "upload.failed");
  assert.ok(job);
  invalidOffset = false;
  chunks.length = 0;
  await transfers.retry(job.id);
  assert.deepEqual(chunks, ["YWJj", "ZGVm", "Zw=="]);
  assert.equal(transfers.snapshot().length, 0);
  assert.equal(make().read("new:a").attachments[0]?.filename, "hello.txt");
  assert.equal(drafts.read("new:b").attachments.length, 0);
  const inProgress = transfers.add("new:b", [file]);
  transfers.remove("new:b");
  await inProgress;
  assert.equal(drafts.read("new:b").attachments.length, 0);
  await transfers.add("new:b", [new File(["12345678"], "large.txt", { type: "text/plain" })]);
  assert.equal(transfers.snapshot()[0]?.problem, "upload.limit");
  assert.equal(drafts.read("new:b").text, "other");
});

test("an interrupted upload recovers the actual device file, and confirmed send and removal release its backup", async () => {
  const { make, errors } = setup();
  const stored = new Map<string, StoredUpload>();
  const storage: UploadStore = {
    async list() {
      return [...stored.values()];
    },
    async put(row) {
      stored.set(row.id, row);
    },
    async remove(id) {
      stored.delete(id);
    },
  };
  let fail = true;
  const peer = {
    async request(method: string) {
      if (method === "resource/uploadLimits")
        return {
          mimeTypes: ["text/plain"],
          maxBytes: 9,
          maxTotalBytes: 20,
          maxFiles: 3,
          chunkBytes: 9,
          filenameMaxLength: 20,
        };
      if (method === "resource/beginUpload") return { uploadId: "temp" };
      if (method === "resource/cancelUpload") return {};
      if (fail) throw new Error("lost connection");
      return {
        nextOffset: 4,
        resource: { id: newId("res"), kind: "file", sizeBytes: 4, filename: "x.txt", mimeType: "text/plain" },
      };
    },
  } as Pick<SokamiRemoteClient, "request">;
  const first = createWebUploads(make(), storage);
  await first.connect(peer);
  const file = new File(["data"], "x.txt", { type: "text/plain" });
  await first.add("new:p1", [file, file]);
  assert.equal(stored.size, 2);
  first.connect(null);
  const restored = make();
  const uploads = createWebUploads(restored, storage);
  await uploads.connect(peer);
  const [a, b] = uploads.snapshot();
  assert.ok(a && b);
  assert.equal(await a.file.text(), "data");
  assert.equal(a.key, "new:p1");
  assert.equal(a.problem, "upload.failed");
  uploads.cancel(b.id);
  assert.equal(stored.size, 1);
  fail = false;
  await uploads.retry(a.id);
  assert.equal(restored.read("new:p1").attachments.length, 1);
  assert.equal(stored.size, 1);
  restored.sent("new:p1", restored.read("new:p1"));
  assert.equal(stored.size, 0);
  uploads.connect(null);
  assert.deepEqual(errors, []);
});

test("unsent new drafts remain local to one project and one host", () => {
  const { make } = setup();
  const first = make();
  first.edit("new:p1", "hello");
  assert.equal(make().read("new:p1").text, "hello");
  assert.equal(make().read("new:p2").text, "");
  assert.equal(make("https://another.invalid").read("new:p1").text, "");
});

test("offline input never overwrites a draft before the initial read, conflict resolution retains attachment references", async () => {
  const { make, connect, errors } = setup();
  const id = newId("ses");
  const record: DraftRecord = {
    revision: 4,
    text: "remote",
    quotes: [{ id: "note", kind: "diff-comment", label: "test", markdown: "reviewed line" }],
    attachments: [
      { resourceId: newId("res"), kind: "image", filename: "qr.png", mimeType: "image/png", sizeBytes: 20 },
    ],
  };
  const drafts = make();
  const writes: unknown[] = [];
  connect(drafts, async (method, params) => {
    if (method === "draft/get") return record;
    writes.push(params);
    return { revision: 5 };
  });
  drafts.edit(id, "offline");
  await drafts.save(id);
  assert.equal(writes.length, 0);
  await drafts.refresh(id);
  assert.equal(drafts.read(id).conflict?.text, "remote");
  assert.equal(drafts.read(id).text, "offline");
  drafts.resolve(id, "remote");
  drafts.edit(id, "next");
  const sent = drafts.read(id);
  assert.equal(webDraftText(sent), "reviewed line\n\nnext");
  await drafts.save(id);
  assert.deepEqual(writes, [
    {
      target: { kind: "session", sessionId: id },
      expectedRevision: 4,
      text: "next",
      attachments: record.attachments,
      quotes: record.quotes,
    },
  ]);
  drafts.edit(id, "later");
  drafts.sent(id, sent);
  assert.equal(drafts.read(id).text, "later");
  drafts.connect(null);
  assert.equal(make().read(id).text, "later");
  assert.deepEqual(errors, []);
});

test("a delayed read cannot roll back a more recent draft or recreate a deleted session", async () => {
  const { make, connect } = setup();
  const id = newId("ses");
  const drafts = make();
  let answer = Promise.withResolvers<DraftRecord>();
  connect(drafts, async () => answer.promise);
  const initial = drafts.refresh(id);
  const older = answer;
  answer = Promise.withResolvers<DraftRecord>();
  const next = drafts.refresh(id);
  answer.resolve({ text: "new", revision: 6 });
  await next;
  older.resolve({ text: "old", revision: 5 });
  await initial;
  assert.equal(drafts.read(id).text, "new");
  const pending = drafts.refresh(id);
  drafts.remove(id);
  await pending;
  assert.equal(drafts.read(id).text, "");
});
