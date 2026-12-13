import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { resumeSession, SessionCatalog, sessionVisits } from "./session-catalog.ts";

function summary(lastActivityAt: number, meta: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: newId("ses"),
    projectId: null,
    removedProject: null,
    title: "test",
    modelId: newId("mdl"),
    protocol: null,
    reasoning: "off",
    createdAt: 0,
    lastActivityAt,
    lastTurn: null,
    ...meta,
  };
}

test("archived order ignores pins and activity, restoring keeps the original pin", () => {
  const catalog = new SessionCatalog();
  const old = summary(40, { archivedAt: 50, pinned: true });
  const recent = summary(10, { archivedAt: 60 });
  const pinned = summary(1, { pinned: true });
  const active = summary(20);
  assert.deepEqual(catalog.replace([old, active, pinned, recent]), [pinned, active, recent, old]);
  const { archivedAt: _archived, ...restored } = old;
  assert.deepEqual(catalog.update(restored), [restored, pinned, active, recent]);
});

test("a delayed snapshot cannot undo notification changes, resurrect deletions or drop local starts", () => {
  const catalog = new SessionCatalog();
  const removed = summary(4);
  const added = summary(3);
  const old = summary(2);
  const next = { ...old, archivedAt: 5 };
  const stale = catalog.replace([old, removed]);
  catalog.begin();
  assert.equal(catalog.syncing, true);
  catalog.update(added);
  catalog.update({ ...removed, pinned: true });
  catalog.remove(removed.id);
  catalog.update(next);
  assert.deepEqual(catalog.current, [added, next]);
  assert.deepEqual(catalog.replace(stale), [added, next]);
  assert.equal(catalog.syncing, false);
  catalog.begin();
  catalog.remove(added.id);
  catalog.cancel();
  catalog.begin();
  assert.deepEqual(catalog.replace([added]), [added]);
});

test("cold start restores a live visit, reconnect preserves explicit archives and new drafts only", () => {
  const pinned = summary(1, { pinned: true });
  const recent = summary(8);
  const archived = summary(3, { archivedAt: 4 });
  const sessions = [pinned, recent, archived];
  assert.equal(resumeSession(sessions, null, false, false, recent.id), recent.id);
  assert.equal(resumeSession(sessions, null, false, false, archived.id), pinned.id);
  assert.equal(resumeSession(sessions, null, false, false, newId("ses")), pinned.id);
  assert.equal(resumeSession(sessions, archived.id, false, false), pinned.id);
  assert.equal(resumeSession(sessions, archived.id, true, false), archived.id);
  assert.equal(resumeSession(sessions, recent.id, false, false, pinned.id), recent.id);
  assert.equal(resumeSession(sessions, null, false, true, pinned.id), null);
  assert.equal(resumeSession(sessions, null, false, false, "new:"), null);
  assert.equal(resumeSession([archived], null, false, false), null);
});

test("browser preferences are host scoped and invalid or blocked storage cannot break navigation", () => {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  const a = sessionVisits("https://a.test", storage);
  const b = sessionVisits("https://b.test", storage);
  const session = newId("ses");
  const draft = `new:${newId("prj")}` as const;
  a.save(session);
  b.save(draft);
  assert.equal(a.read(), session);
  assert.equal(b.read(), draft);
  for (const key of data.keys()) data.set(key, "new:invalid");
  assert.equal(a.read(), undefined);
  const blocked = sessionVisits("https://a.test", () => {
    throw new Error("Storage unavailable");
  });
  blocked.save(session);
  assert.equal(blocked.read(), undefined);
});
