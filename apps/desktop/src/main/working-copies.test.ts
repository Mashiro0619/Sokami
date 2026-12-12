import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentCloseRequest } from "@sokami/desktop-native/bridge";
import { DocumentCloseCoordinator } from "./working-copies.ts";

test("close inspects only the requested window and a cancel preserves all dirty documents", async () => {
  const requests: number[] = [];
  const guard: DocumentCloseCoordinator = new DocumentCloseCoordinator({
    send: (id, request) => {
      requests.push(id);
      guard.acknowledge(id, { id: request.id, ok: true, paths: ["a.ts"] });
    },
    choose: async (paths) => {
      assert.deepEqual(paths, ["a.ts"]);
      return "cancel";
    },
    failed: () => assert.fail("unexpected failure"),
  });
  guard.setDirty(1, true);
  guard.setDirty(2, true);
  assert.equal(await guard.prepare(1), false);
  assert.deepEqual(requests, [1]);
  assert.ok(guard.needsCheck(1) && guard.needsCheck(2));
});
test("all windows confirm the inspected revision before quitting and failed saves prevent closing", async () => {
  const requests = new Map<number, DocumentCloseRequest>();
  let conflicts = true;
  const failures: unknown[] = [];
  const guard: DocumentCloseCoordinator = new DocumentCloseCoordinator({
    send: (id, request) => {
      if (request.action === "inspect") {
        requests.set(id, request);
        guard.acknowledge(id, { id: request.id, ok: true, paths: [`${id}.ts`] });
      } else {
        assert.equal(request.action, "save");
        assert.equal(request.ticket, requests.get(id)?.ticket);
        const ok = !(id === 2 && conflicts);
        if (ok) guard.setDirty(id, false);
        guard.acknowledge(id, { id: request.id, ok, paths: [] });
      }
    },
    choose: async (paths) => {
      assert.deepEqual(paths, conflicts ? ["1.ts", "2.ts"] : ["2.ts"]);
      return "save";
    },
    failed: (error) => failures.push(error),
  });
  guard.setDirty(1, true);
  guard.setDirty(2, true);
  assert.equal(await guard.prepare(), false);
  assert.equal(failures.length, 1);
  assert.equal(guard.needsCheck(2), true);
  conflicts = false;
  assert.equal(await guard.prepare(), true);
  assert.equal(guard.needsCheck(), false);
});
test("a wrong-window reply, stale id or concurrent close never grants permission", async () => {
  const failures: unknown[] = [];
  const guard: DocumentCloseCoordinator = new DocumentCloseCoordinator({
    send: (id, request) => {
      guard.acknowledge(id + 1, { id: request.id, ok: true, paths: [] });
      guard.acknowledge(id, { id: "stale", ok: true, paths: [] });
    },
    choose: async () => assert.fail("no dialog without a reply"),
    failed: (error) => failures.push(error),
    timeoutMs: 10,
  });
  guard.setDirty(1, true);
  const first = guard.prepare();
  assert.equal(await guard.prepare(), false);
  assert.equal(await first, false);
  assert.equal(failures.length, 1);
  guard.remove(1);
  assert.equal(await guard.prepare(), true);
});
test("Save and keep does not ask again or offer to discard documents", async () => {
  const actions: string[] = [];
  const guard: DocumentCloseCoordinator = new DocumentCloseCoordinator({
    send: (id, request) => {
      assert.deepEqual(request.scope, { sessionId: "s", saveOnly: true });
      actions.push(request.action);
      guard.acknowledge(id, { id: request.id, ok: true, paths: request.action === "inspect" ? ["draft.ts"] : [] });
    },
    choose: async () => assert.fail("a save-only request must never choose discard"),
    failed: () => assert.fail("unexpected close failure"),
  });
  guard.setDirty(1, true);
  guard.setDirty(2, true);
  assert.equal(await guard.prepare(undefined, { sessionId: "s", saveOnly: true }), true);
  assert.deepEqual(actions, ["inspect", "inspect", "save", "save"]);
});

test("scoped removal leaves unrelated documents dirty", async () => {
  const scope = { projectId: "p" };
  const guard: DocumentCloseCoordinator = new DocumentCloseCoordinator({
    send: (id, request) => {
      assert.deepEqual(request.scope, scope);
      guard.acknowledge(id, { id: request.id, ok: true, paths: request.action === "inspect" ? ["a.ts"] : [] });
    },
    choose: async () => "discard",
    failed: () => assert.fail("unexpected failure"),
  });
  guard.setDirty(1, true);
  assert.equal(await guard.prepare(undefined, scope), true);
  assert.ok(guard.needsCheck());
});
