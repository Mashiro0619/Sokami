import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import type { DraftRecord } from "@sokami/host-sessions/protocol";
import { createWebDrafts, webDraftText } from "./drafts.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";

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
