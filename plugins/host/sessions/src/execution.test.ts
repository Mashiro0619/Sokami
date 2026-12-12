import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import { ExecutionCoordinator, executionTree } from "./execution.ts";

test("a timeout does not count as a confirmed stop and other stop requests retain their locks", async () => {
  const coordinator = new ExecutionCoordinator();
  const sessionId = newId("ses");
  const pending = Promise.withResolvers<boolean>();
  const target = { sessionId, id: "task", kind: "job" as const, stop: () => pending.promise };
  const first = coordinator.stop([target], undefined, 5);
  const other = coordinator.stop([target]);
  const receipt = await first;
  assert.equal(receipt.results[0]?.state, "unconfirmed");
  assert.ok(coordinator.stopping(sessionId));
  pending.resolve(true);
  assert.equal((await other).results[0]?.state, "stopped");
  assert.equal(coordinator.stopping(sessionId), false);
});

test("a sole timeout keeps the scope locked until the target actually exits", async () => {
  const sessionId = newId("ses"),
    gate = Promise.withResolvers<boolean>();
  const coordinator = new ExecutionCoordinator();
  const expired = await coordinator.stop(
    [{ sessionId, kind: "job", id: "background", stop: () => gate.promise }],
    undefined,
    5,
  );
  assert.equal(expired.status, "stopping");
  assert.equal(expired.results[0]?.state, "unconfirmed");
  assert.equal(coordinator.stopping(sessionId), true);
  gate.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.stopping(sessionId), false);
  assert.equal(expired.results[0]?.state, "unconfirmed");
});
test("membership cycles terminate and unrelated sessions are excluded", () => {
  const root = newId("ses"),
    child = newId("ses"),
    other = newId("ses");
  assert.deepEqual(
    [
      ...executionTree(root, [
        { sessionId: root, parentSessionId: child },
        { sessionId: child, parentSessionId: root },
        { sessionId: other, parentSessionId: null },
      ]),
    ],
    [root, child],
  );
});
