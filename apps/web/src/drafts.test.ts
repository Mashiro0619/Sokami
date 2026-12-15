import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import type { DraftQuote, DraftRecord, UserAttachment } from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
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

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferredDraftPeer() {
  const gets: PromiseWithResolvers<DraftRecord>[] = [];
  const sets: { params: Record<string, unknown>; deferred: PromiseWithResolvers<{ revision: number }> }[] = [];
  const sharedPeer = {
    request: async (method: string, params: unknown) => {
      if (method === "draft/get") {
        const deferred = Promise.withResolvers<DraftRecord>();
        gets.push(deferred);
        return deferred.promise;
      }
      assert.equal(method, "draft/set");
      const deferred = Promise.withResolvers<{ revision: number }>();
      sets.push({ params: params as Record<string, unknown>, deferred });
      return deferred.promise;
    },
  } as Pick<SokamiRemoteClient, "request">;
  return { gets, sets, sharedPeer };
}

test("reusing the same SokamiRemoteClient across reconnect ignores stale save replies, errors and lock releases", async (t) => {
  const { make, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const { gets, sets, sharedPeer } = deferredDraftPeer();
  drafts.connect(sharedPeer);
  const initialRefresh = drafts.refresh(id);
  gets.shift()?.resolve({ text: "base", revision: 1 });
  await initialRefresh;

  // Start save #1 on connection epoch 1, then disconnect and edit offline.
  drafts.edit(id, "v1");
  const staleSave = drafts.save(id);
  assert.equal(sets.length, 1);
  const staleSet = sets.shift();
  assert.ok(staleSet);

  drafts.connect(null);
  drafts.edit(id, "v2");

  // Reconnect with the SAME client object reference; reconnect refreshes dirty drafts first.
  drafts.connect(sharedPeer);
  assert.equal(gets.length, 1);
  gets.shift()?.resolve({ text: "base", revision: 1 });
  await flush();
  assert.equal(sets.length, 1);
  const activeSet = sets.shift();
  assert.ok(activeSet);
  assert.equal(activeSet.params.text, "v2");

  // User types v3 while save #2 is in flight, then stale save #1 resolves late on the same client!
  drafts.edit(id, "v3");
  staleSet.deferred.resolve({ revision: 2 });
  await staleSave;
  // Stale save #1 must NOT clear dirty, advance revision, release save #2's lock, or fire a concurrent save #3!
  assert.equal(sets.length, 0);
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(drafts.read(id).revision, 1);

  // Calling save while save #2 is still in flight must stay serialized behind save #2.
  await drafts.save(id);
  assert.equal(sets.length, 0);

  // Once save #2 finishes, v3 remains dirty until saved as revision 3.
  activeSet.deferred.resolve({ revision: 2 });
  await flush();
  assert.equal(drafts.read(id).revision, 2);
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(sets.length, 1);
  const v3Set = sets.shift();
  assert.ok(v3Set);
  assert.equal(v3Set.params.expectedRevision, 2);
  assert.equal(v3Set.params.text, "v3");

  // Disconnect and reconnect again on the same client; reject v3's stale save AFTER reconnect.
  drafts.connect(null);
  drafts.connect(sharedPeer);
  assert.equal(gets.length, 1);
  const reconnectGet = gets.shift();
  assert.ok(reconnectGet);

  // Even if the stale pre-disconnect write settles before reconnect's refresh finishes, it must be ignored.
  v3Set.deferred.reject(new RpcError(RPC_CODE.application, "closed", { code: CONNECTION_CLOSED }));
  await flush();
  assert.deepEqual(errors, []);
  assert.equal(drafts.read(id).dirty, true);

  // Reconnect refresh discovers another device wrote revision 3 -> conflict preserved.
  reconnectGet.resolve({ text: "other device", revision: 3 });
  await flush();
  assert.equal(drafts.read(id).conflict?.revision, 3);
  assert.equal(drafts.read(id).text, "v3");
  drafts.connect(null);
  assert.deepEqual(errors, []);
});

test("a refresh older than an announced revision cannot replace the visible draft", async (t) => {
  const { make } = setup();
  const id = newId("ses");
  const drafts = make();
  const { gets, sharedPeer } = deferredDraftPeer();
  drafts.connect(sharedPeer);
  t.after(() => drafts.connect(null));
  const initial = drafts.refresh(id);
  gets.shift()?.resolve({ text: "base", revision: 1 });
  await initial;
  drafts.updated(id, 3);
  gets.shift()?.resolve({ text: "stale", revision: 2 });
  await flush();
  assert.equal(drafts.read(id).text, "base");
  const current = drafts.refresh(id);
  gets.shift()?.resolve({ text: "current", revision: 3 });
  await current;
  assert.equal(drafts.read(id).text, "current");
});

test("a stale pre-disconnect save reply on the same client cannot mark an unedited draft clean before reconnect refresh", async (t) => {
  const { make, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const { gets, sets, sharedPeer } = deferredDraftPeer();
  drafts.connect(sharedPeer);
  const init = drafts.refresh(id);
  gets.shift()?.resolve({ text: "base", revision: 1 });
  await init;

  drafts.edit(id, "mine");
  const staleSave = drafts.save(id);
  const staleSet = sets.shift();
  assert.ok(staleSet);

  drafts.connect(null);
  drafts.connect(sharedPeer);
  const reconnectGet = gets.shift();
  assert.ok(reconnectGet);

  // Stale save resolves while reconnect refresh is still pending and `latest === local`!
  staleSet.deferred.resolve({ revision: 2 });
  await staleSave;
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(drafts.read(id).revision, 1);

  reconnectGet.resolve({ text: "remote v3", revision: 3 });
  await flush();
  assert.equal(drafts.read(id).conflict?.text, "remote v3");
  assert.equal(drafts.read(id).text, "mine");
  drafts.connect(null);
  assert.deepEqual(errors, []);
});

test("autosave timer and concurrent refresh/updated serialize with in-flight save without false conflicts or dropped updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { make, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const { gets, sets, sharedPeer } = deferredDraftPeer();
  drafts.connect(sharedPeer);

  const init = drafts.refresh(id);
  gets.shift()?.resolve({ text: "start", revision: 1 });
  await init;

  // Trigger debounced autosave after 500ms.
  drafts.edit(id, "v1");
  t.mock.timers.tick(500);
  assert.equal(sets.length, 1);
  const firstSet = sets.shift();
  assert.ok(firstSet);
  assert.equal(firstSet.params.text, "v1");

  // User keeps typing while autosave #1 is in flight AND an explicit refresh arrives while Host already committed v1 as rev 2.
  drafts.edit(id, "v2");
  const pendingRefresh = drafts.refresh(id);
  // Refresh must wait for the in-flight save instead of racing and creating a false conflict against v1.
  assert.equal(gets.length, 0);
  await pendingRefresh;

  firstSet.deferred.resolve({ revision: 2 });
  await flush();
  // v2 must remain dirty (never marked saved by v1's reply), and deferred refresh runs now.
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(drafts.read(id).revision, 2);
  assert.equal(drafts.read(id).conflict, undefined);
  assert.equal(gets.length, 1);
  gets.shift()?.resolve({ text: "v1", revision: 2 });
  await flush();

  // No false conflict; follow-up save carries v2 at expectedRevision 2.
  assert.equal(drafts.read(id).conflict, undefined);
  assert.equal(sets.length, 1);
  const secondSet = sets.shift();
  assert.ok(secondSet);
  assert.equal(secondSet.params.expectedRevision, 2);
  assert.equal(secondSet.params.text, "v2");

  // While save #2 (expectedRevision 2) is in flight, another device beats us to rev 3 AND sends draft/updated(3),
  // then save #2 fails with a non-conflict error: draft/updated(3) must NOT be lost!
  drafts.updated(id, 3);
  assert.equal(gets.length, 0);
  secondSet.deferred.reject(new Error("transient failure"));
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(gets.length, 1);
  gets.shift()?.resolve({ text: "desktop rev 3", revision: 3 });
  await flush();
  assert.equal(drafts.read(id).conflict?.revision, 3);
  assert.equal(drafts.read(id).text, "v2");

  // Resolve to remote, then test draft/updated(5) arriving during save(rev 3 -> 4) when user didn't edit further:
  // should cleanly adopt rev 5 with NO false conflict!
  drafts.resolve(id, "remote");
  drafts.edit(id, "v4");
  const thirdSave = drafts.save(id);
  const thirdSet = sets.shift();
  assert.ok(thirdSet);
  drafts.updated(id, 5);
  assert.equal(gets.length, 0);
  thirdSet.deferred.resolve({ revision: 4 });
  await thirdSave;
  assert.equal(gets.length, 1);
  gets.shift()?.resolve({ text: "desktop rev 5", revision: 5 });
  await flush();
  assert.equal(drafts.read(id).conflict, undefined);
  assert.equal(drafts.read(id).text, "desktop rev 5");
  assert.equal(drafts.read(id).revision, 5);
  assert.equal(drafts.read(id).dirty, false);
  drafts.connect(null);
});

test("stale revisions cannot bypass or downgrade an active conflict, and resolve serializes cleanly with in-flight refresh", async (t) => {
  const { make, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const attRemote: UserAttachment = {
    resourceId: newId("res"),
    kind: "image",
    filename: "remote.png",
    mimeType: "image/png",
    sizeBytes: 42,
  };
  const quoteRemote: DraftQuote = {
    id: "q-remote",
    kind: "diff-comment",
    label: "src/app.ts",
    markdown: "> review comment",
  };
  const { gets, sets, sharedPeer } = deferredDraftPeer();
  drafts.connect(sharedPeer);

  // Load rev 2, edit locally, then conflict with rev 5.
  const r0 = drafts.refresh(id);
  gets.shift()?.resolve({ text: "base", revision: 2 });
  await r0;
  drafts.edit(id, "mine");
  const rConflict = drafts.refresh(id);
  gets.shift()?.resolve({ text: "theirs v5", revision: 5, attachments: [attRemote], quotes: [quoteRemote] });
  await rConflict;
  assert.equal(drafts.read(id).conflict?.revision, 5);

  // Stale draft/get replies (rev 2 matching local text, rev 3 matching local text, rev 4 different text)
  // must NEVER bypass conflict, mark dirty=false, or downgrade conflict from rev 5!
  for (const stale of [
    { text: "mine", revision: 2 },
    { text: "mine", revision: 3 },
    { text: "theirs v4", revision: 4 },
  ]) {
    const rStale = drafts.refresh(id);
    gets.shift()?.resolve(stale);
    await rStale;
    assert.equal(drafts.read(id).dirty, true);
    assert.equal(drafts.read(id).revision, 2);
    assert.equal(drafts.read(id).conflict?.revision, 5);
    assert.equal(drafts.read(id).conflict?.text, "theirs v5");
    assert.equal(drafts.read(id).conflict?.attachments?.[0]?.resourceId, attRemote.resourceId);
  }

  // Stale draft/updated notifications <= conflict.revision (5) must be ignored.
  drafts.updated(id, 3);
  drafts.updated(id, 4);
  drafts.updated(id, 5);
  assert.equal(gets.length, 0);

  // Resolve("local") while a refresh returning newer rev 6 is in flight must NOT overwrite rev 6!
  drafts.updated(id, 6);
  assert.equal(gets.length, 1);
  const rev6Get = gets.shift();
  assert.ok(rev6Get);
  drafts.resolve(id, "local");
  // Save must wait for the in-flight refresh instead of racing it.
  assert.equal(sets.length, 0);
  rev6Get.resolve({ text: "theirs v6", revision: 6, attachments: [attRemote], quotes: [quoteRemote] });
  await flush();
  assert.equal(sets.length, 0);
  assert.equal(drafts.read(id).conflict?.revision, 6);
  assert.equal(drafts.read(id).conflict?.text, "theirs v6");

  // Resolve("local") while a stale refresh returning rev 4 is in flight: stale rev 4 ignored, then save sends expectedRevision 6!
  const staleInFlight = drafts.refresh(id);
  const rev4Get = gets.shift();
  assert.ok(rev4Get);
  drafts.resolve(id, "local");
  assert.equal(sets.length, 0);
  rev4Get.resolve({ text: "stale v4", revision: 4 });
  await staleInFlight;
  await flush();
  assert.equal(sets.length, 1);
  const resolvedSet = sets.shift();
  assert.ok(resolvedSet);
  assert.equal(resolvedSet.params.expectedRevision, 6);
  assert.equal(resolvedSet.params.text, "mine");
  resolvedSet.deferred.resolve({ revision: 7 });
  await flush();
  assert.equal(drafts.read(id).revision, 7);
  assert.equal(drafts.read(id).dirty, false);
  assert.equal(drafts.read(id).conflict, undefined);

  // Resolve("remote") while a refresh returning rev 9 is in flight cleanly adopts rev 9.
  drafts.edit(id, "another local");
  const r8 = drafts.refresh(id);
  gets.shift()?.resolve({ text: "theirs v8", revision: 8 });
  await r8;
  assert.equal(drafts.read(id).conflict?.revision, 8);
  drafts.updated(id, 9);
  const rev9Get = gets.shift();
  assert.ok(rev9Get);
  drafts.resolve(id, "remote");
  assert.equal(drafts.read(id).text, "theirs v8");
  assert.equal(drafts.read(id).revision, 8);
  rev9Get.resolve({ text: "theirs v9", revision: 9 });
  await flush();
  assert.equal(drafts.read(id).text, "theirs v9");
  assert.equal(drafts.read(id).revision, 9);
  assert.equal(drafts.read(id).dirty, false);

  drafts.connect(null);
  assert.deepEqual(errors, []);
});

test("F-P1-04: draft.conflict triggers authoritative draft/get refresh preserving >16 KiB and token-like code drafts intact", async (t) => {
  const { make, connect, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const att: UserAttachment = {
    resourceId: newId("res"),
    kind: "file",
    filename: "spec.md",
    mimeType: "text/markdown",
    sizeBytes: 120,
  };
  const quote: DraftQuote = {
    id: "rev-1",
    kind: "diff-comment",
    label: "a.ts:10",
    markdown: "check null",
    review: { sessionId: id, turnId: newId("trn"), display: "a.ts:10", side: "new", commentOffset: 0 },
  };
  const longCodeDraft = `${"A".repeat(20_000)}\nconst auth = "Bearer sk-proj-1234567890abcdef1234567890";\nTAIL_MARKER`;
  let getCalls = 0;
  connect(drafts, async (method) => {
    if (method === "draft/get") {
      getCalls++;
      if (getCalls === 1) return { text: "base", revision: 2 };
      return {
        text: longCodeDraft,
        revision: 3,
        attachments: [att],
        quotes: [quote],
      };
    }
    throw new RpcError(RPC_CODE.application, "Draft changed on another client", {
      code: "draft.conflict",
      details: { currentRevision: 3 },
    });
  });

  await drafts.refresh(id);
  assert.equal(getCalls, 1);
  drafts.edit(id, "web");
  await drafts.save(id);
  // Wait for triggered `draft/get` refresh after `draft.conflict`.
  await flush();
  await flush();
  assert.equal(getCalls, 2);
  assert.equal(drafts.read(id).conflict?.revision, 3);
  assert.equal(drafts.read(id).conflict?.text, longCodeDraft);
  assert.ok(drafts.read(id).conflict?.text.includes("TAIL_MARKER"));
  assert.ok(drafts.read(id).conflict?.text.includes("Bearer sk-proj-1234567890abcdef1234567890"));
  assert.equal(drafts.read(id).conflict?.attachments?.[0]?.resourceId, att.resourceId);
  assert.deepEqual(drafts.read(id).conflict?.quotes?.[0], quote);
  drafts.connect(null);
  assert.deepEqual(errors, []);
});

test("offline drafts with attachments and review quotes survive reload, avoid false conflicts, and protect newer same-text revisions from old sent receipts", async (t) => {
  const { make, connect, errors } = setup();
  const id = newId("ses");
  const turnId = newId("trn");
  const attA: UserAttachment = {
    resourceId: newId("res"),
    kind: "image",
    filename: "a.png",
    mimeType: "image/png",
    sizeBytes: 16,
  };
  const attB: UserAttachment = {
    resourceId: newId("res"),
    kind: "file",
    filename: "b.txt",
    mimeType: "text/plain",
    sizeBytes: 32,
  };
  const quoteA: DraftQuote = {
    id: "q1",
    kind: "diff-comment",
    label: "drafts.ts:12",
    detail: "L12",
    markdown: "> fix race",
    filePath: "apps/web/src/drafts.ts",
    startLine: 12,
    endLine: 12,
    review: { sessionId: id, turnId, display: "drafts.ts:12", side: "new", commentOffset: 2 },
  };
  // Same quote with different JSON key order (as produced across storage/wire serialization).
  const quoteAReordered: DraftQuote = {
    markdown: "> fix race",
    label: "drafts.ts:12",
    kind: "diff-comment",
    id: "q1",
    endLine: 12,
    startLine: 12,
    filePath: "apps/web/src/drafts.ts",
    detail: "L12",
    review: { commentOffset: 2, side: "new", display: "drafts.ts:12", turnId, sessionId: id },
  };

  // 1. Offline attachment-only input before initial read must conflict when Host has attachments/quotes even with empty text.
  const first = make();
  t.after(() => first.connect(null));
  first.attach(id, attA);
  assert.equal(first.read(id).revision, null);
  assert.equal(first.read(id).dirty, true);
  // Reload into a fresh instance from storage before connecting.
  const reloaded = make();
  t.after(() => reloaded.connect(null));
  assert.equal(reloaded.read(id).attachments[0]?.resourceId, attA.resourceId);
  const writes: Record<string, unknown>[] = [];
  let remoteRecord: DraftRecord = { text: "", revision: 4, attachments: [attB], quotes: [quoteA] };
  connect(reloaded, async (method, params) => {
    if (method === "draft/get") return remoteRecord;
    writes.push(params as Record<string, unknown>);
    return { revision: remoteRecord.revision + 1 };
  });
  await flush();
  // Must NOT overwrite Host's attachment/quote-only draft at rev 4!
  assert.equal(writes.length, 0);
  assert.equal(reloaded.read(id).conflict?.revision, 4);
  assert.equal(reloaded.read(id).attachments[0]?.resourceId, attA.resourceId);
  assert.equal(reloaded.read(id).conflict?.quotes?.[0]?.review?.turnId, turnId);

  // Adopt Host rev 4, go offline, edit text & attach, verify reload preserves quote review metadata and attachments.
  reloaded.resolve(id, "remote");
  reloaded.connect(null);
  reloaded.edit(id, "follow up");
  reloaded.attach(id, attA);
  const afterReload = make();
  t.after(() => afterReload.connect(null));
  assert.equal(afterReload.read(id).text, "follow up");
  assert.deepEqual(
    afterReload.read(id).attachments.map((a) => a.resourceId),
    [attB.resourceId, attA.resourceId],
  );
  assert.deepEqual(afterReload.read(id).quotes, [quoteA]);

  // Reconnect when Host ALREADY has the exact same content at rev 5 (with reordered quote keys): must reconcile cleanly without conflict!
  remoteRecord = {
    text: "follow up",
    revision: 5,
    attachments: [attB, attA],
    quotes: [quoteAReordered],
  };
  writes.length = 0;
  connect(afterReload, async (method, params) => {
    if (method === "draft/get") return remoteRecord;
    writes.push(params as Record<string, unknown>);
    return { revision: remoteRecord.revision + 1 };
  });
  await flush();
  assert.equal(writes.length, 0);
  assert.equal(afterReload.read(id).conflict, undefined);
  assert.equal(afterReload.read(id).dirty, false);
  assert.equal(afterReload.read(id).revision, 5);

  // 2. A NEWER remote rev 6 with the EXACT SAME text/attachments/quotes must NOT be cleared by rev 5's sent() receipt!
  const capturedRev5 = afterReload.read(id);
  remoteRecord = {
    text: "follow up",
    revision: 6,
    attachments: [attB, attA],
    quotes: [quoteA],
  };
  await afterReload.refresh(id);
  assert.equal(afterReload.read(id).revision, 6);
  afterReload.sent(id, capturedRev5);
  assert.equal(writes.length, 0);
  assert.equal(afterReload.read(id).text, "follow up");
  assert.equal(afterReload.read(id).revision, 6);

  // 3. Redundant refresh at the SAME rev 6 (fresh array objects) must still allow sent() to clear rev 6!
  const capturedRev6 = afterReload.read(id);
  await afterReload.refresh(id);
  afterReload.sent(id, capturedRev6);
  await flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.expectedRevision, 6);
  assert.equal(writes[0]?.text, "");
  assert.deepEqual(writes[0]?.attachments, []);
  assert.deepEqual(writes[0]?.quotes, []);
  assert.equal(afterReload.read(id).revision, 7);
  assert.equal(afterReload.read(id).dirty, false);

  // 4. Our own autosave committing a dirty draft before sent() still allows sent() to clear the saved revision!
  afterReload.edit(id, "queued send");
  const capturedDirty = afterReload.read(id);
  remoteRecord = { text: "queued send", revision: 7 };
  await afterReload.save(id);
  assert.equal(afterReload.read(id).revision, 8);
  assert.equal(afterReload.read(id).dirty, false);
  remoteRecord = { text: "queued send", revision: 8 };
  afterReload.sent(id, capturedDirty);
  await flush();
  assert.equal(writes.length, 3);
  assert.equal(writes[2]?.expectedRevision, 8);
  assert.equal(writes[2]?.text, "");
  assert.equal(afterReload.read(id).revision, 9);
  assert.equal(afterReload.read(id).dirty, false);

  // 5. A delayed save reply after remove() must NOT resurrect the deleted session even if read() ran in between.
  const gone = newId("ses");
  let resolveGoneSet = Promise.withResolvers<{ revision: number }>();
  connect(afterReload, async (method) => {
    if (method === "draft/get") return { text: "temp", revision: 1 };
    resolveGoneSet = Promise.withResolvers<{ revision: number }>();
    return resolveGoneSet.promise;
  });
  await afterReload.refresh(gone);
  afterReload.edit(gone, "editing");
  const pendingSave = afterReload.save(gone);
  afterReload.remove(gone);
  // Simulate React reading the slot before unmount.
  assert.equal(afterReload.read(gone).revision, null);
  resolveGoneSet.resolve({ revision: 2 });
  await pendingSave;
  assert.equal(afterReload.read(gone).revision, null);
  assert.equal(afterReload.read(gone).dirty, false);
  afterReload.connect(null);
  assert.deepEqual(errors, []);
});

test("offline input with attachments before initial read auto-saves onto truly empty rev 0, but conflicts with non-empty rev 0 or cleared rev > 0", async (t) => {
  const { make, connect, errors } = setup();
  const att: UserAttachment = {
    resourceId: newId("res"),
    kind: "file",
    filename: "note.txt",
    mimeType: "text/plain",
    sizeBytes: 10,
  };
  const quote: DraftQuote = {
    id: "q-zero",
    kind: "code",
    label: "x.ts:1",
    markdown: "```ts\nconst x = 1;\n```",
  };

  // Case A: Host is truly empty (rev 0) -> offline attachment auto-saves with expectedRevision 0.
  const emptyId = newId("ses");
  const draftsA = make();
  t.after(() => draftsA.connect(null));
  draftsA.attach(emptyId, att);
  const writesA: Record<string, unknown>[] = [];
  connect(draftsA, async (method, params) => {
    if (method === "draft/get") return { text: "", revision: 0 };
    writesA.push(params as Record<string, unknown>);
    return { revision: 1 };
  });
  await flush();
  assert.equal(writesA.length, 1);
  assert.equal(writesA[0]?.expectedRevision, 0);
  assert.deepEqual(writesA[0]?.attachments, [att]);
  assert.equal(draftsA.read(emptyId).revision, 1);
  assert.equal(draftsA.read(emptyId).dirty, false);

  // Case B: Host has content at rev 0 (defensive) -> must conflict, never overwrite remote quote!
  const rev0Id = newId("ses");
  const draftsB = make();
  t.after(() => draftsB.connect(null));
  draftsB.attach(rev0Id, att);
  const writesB: Record<string, unknown>[] = [];
  connect(draftsB, async (method, params) => {
    if (method === "draft/get") return { text: "", revision: 0, quotes: [quote] };
    writesB.push(params as Record<string, unknown>);
    return { revision: 1 };
  });
  await flush();
  assert.equal(writesB.length, 0);
  assert.equal(draftsB.read(rev0Id).conflict?.quotes?.[0]?.id, quote.id);

  // Case C: Host was previously cleared (empty at rev 2) -> must conflict so stale offline input cannot silently resurrect cleared draft!
  const clearedId = newId("ses");
  const draftsC = make();
  t.after(() => draftsC.connect(null));
  draftsC.attach(clearedId, att);
  const writesC: Record<string, unknown>[] = [];
  connect(draftsC, async (method, params) => {
    if (method === "draft/get") return { text: "", revision: 2 };
    writesC.push(params as Record<string, unknown>);
    return { revision: 3 };
  });
  await flush();
  assert.equal(writesC.length, 0);
  assert.equal(draftsC.read(clearedId).conflict?.revision, 2);
  assert.deepEqual(errors, []);
});

test("an attachment added during an in-flight save keeps its upload backup until the follow-up save confirms, and sent serializes with in-flight save/refresh", async (t) => {
  const { make, errors } = setup();
  const id = newId("ses");
  const drafts = make();
  t.after(() => drafts.connect(null));
  const stored = new Map<string, StoredUpload>();
  const uploadStore: UploadStore = {
    async list() {
      return [...stored.values()];
    },
    async put(row) {
      stored.set(row.id, row);
    },
    async remove(key) {
      stored.delete(key);
    },
  };
  const uploads = createWebUploads(drafts, uploadStore);
  t.after(() => uploads.connect(null));

  const gets: PromiseWithResolvers<DraftRecord>[] = [];
  const sets: { params: Record<string, unknown>; deferred: PromiseWithResolvers<{ revision: number }> }[] = [];
  const uploadedId = newId("res");
  const peer = {
    request: async (method: string, params: unknown) => {
      if (method === "resource/uploadLimits")
        return {
          mimeTypes: ["text/plain"],
          maxBytes: 100,
          maxTotalBytes: 200,
          maxFiles: 3,
          chunkBytes: 100,
          filenameMaxLength: 50,
        };
      if (method === "resource/beginUpload") return { uploadId: "u1" };
      if (method === "resource/uploadChunk")
        return {
          nextOffset: 4,
          resource: { id: uploadedId, kind: "file", sizeBytes: 4, filename: "a.txt", mimeType: "text/plain" },
        };
      if (method === "draft/get") {
        const d = Promise.withResolvers<DraftRecord>();
        gets.push(d);
        return d.promise;
      }
      assert.equal(method, "draft/set");
      const d = Promise.withResolvers<{ revision: number }>();
      sets.push({ params: params as Record<string, unknown>, deferred: d });
      return d.promise;
    },
  } as Pick<SokamiRemoteClient, "request">;

  drafts.connect(peer);
  await uploads.connect(peer);
  const init = drafts.refresh(id);
  gets.shift()?.resolve({ text: "base", revision: 1 });
  await init;

  // Start text-only save #1, then complete an upload while save #1 is in flight.
  drafts.edit(id, "with file");
  const firstSave = drafts.save(id);
  const firstSet = sets.shift();
  assert.ok(firstSet);
  assert.deepEqual(firstSet.params.attachments, []);

  await uploads.add(id, [new File(["data"], "a.txt", { type: "text/plain" })]);
  assert.equal(stored.size, 1);
  assert.equal(drafts.read(id).attachments[0]?.resourceId, uploadedId);

  // First (text-only) save returns rev 2: must NOT mark draft clean or release upload backup!
  firstSet.deferred.resolve({ revision: 2 });
  await firstSave;
  await flush();
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(drafts.read(id).revision, 2);
  assert.equal(stored.size, 1);
  assert.equal(sets.length, 1);
  const secondSet = sets.shift();
  assert.ok(secondSet);
  assert.equal(secondSet.params.expectedRevision, 2);
  assert.equal((secondSet.params.attachments as UserAttachment[])[0]?.resourceId, uploadedId);

  // Follow-up save confirms attachment at rev 3: NOW clean and upload backup is released!
  secondSet.deferred.resolve({ revision: 3 });
  await flush();
  assert.equal(drafts.read(id).dirty, false);
  assert.equal(drafts.read(id).revision, 3);
  assert.equal(stored.size, 0);

  // sent() while a save is in flight clears locally and flushes the clear right after the in-flight save returns.
  drafts.edit(id, "about to send");
  const captured = drafts.read(id);
  const inFlightSave = drafts.save(id);
  const saveBeforeSend = sets.shift();
  assert.ok(saveBeforeSend);
  drafts.sent(id, captured);
  assert.equal(drafts.read(id).text, "");
  assert.equal(drafts.read(id).dirty, true);
  assert.equal(sets.length, 0);
  saveBeforeSend.deferred.resolve({ revision: 4 });
  await inFlightSave;
  await flush();
  assert.equal(sets.length, 1);
  const clearSet = sets.shift();
  assert.ok(clearSet);
  assert.equal(clearSet.params.expectedRevision, 4);
  assert.equal(clearSet.params.text, "");
  clearSet.deferred.resolve({ revision: 5 });
  await flush();
  assert.equal(drafts.read(id).revision, 5);
  assert.equal(drafts.read(id).dirty, false);

  // sent() while refresh is in flight waits for refresh and does not wipe a newer remote revision.
  drafts.edit(id, "send during refresh");
  const saveBeforeRefresh = drafts.save(id);
  sets.shift()?.deferred.resolve({ revision: 6 });
  await saveBeforeRefresh;
  const capturedRev6 = drafts.read(id);
  const inflightRefresh = drafts.refresh(id);
  const remoteCheck = gets.shift();
  assert.ok(remoteCheck);
  drafts.sent(id, capturedRev6);
  assert.equal(sets.length, 0);
  remoteCheck.resolve({ text: "desktop took over", revision: 7 });
  await inflightRefresh;
  assert.equal(sets.length, 0);
  assert.equal(drafts.read(id).conflict?.revision, 7);
  assert.equal(drafts.read(id).conflict?.text, "desktop took over");
  assert.deepEqual(errors, []);
});
