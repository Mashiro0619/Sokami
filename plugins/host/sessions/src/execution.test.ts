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
