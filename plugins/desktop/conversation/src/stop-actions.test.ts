import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { ExecutionStopReceipt } from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createStopActions } from "./stop-actions.ts";

test("reloading after a lost stop reply queries only the original receipt", async () => {
  let saved: string | null = null;
  let calls = 0;
  const firstId = newId("ses");
  let sent = "";
  let pending = true;
  const reports: (ExecutionStopReceipt | null)[] = [];
  const tracker = () =>
    createStopActions({
      storage: {
        getItem: () => saved,
        setItem: (_k, v) => {
          saved = v;
        },
        removeItem: () => {
          saved = null;
        },
      },
      send: async (params) => {
        calls++;
        sent = params.operationId ?? "";
        throw new RpcError(RPC_CODE.application, "closed", { code: CONNECTION_CLOSED });
      },
      lookup: async (id) => {
        assert.equal(id, sent);
        return {
          operationId: id,
          status: pending ? "stopping" : "settled",
          results: [{ kind: "turn", id: "original", sessionId: firstId, state: pending ? "unconfirmed" : "stopped" }],
        };
      },
      report: (receipt) => reports.push(receipt),
      warn: (error) => assert.fail(String(error)),
    });
  const first = tracker();
  await assert.rejects(first.stop({ scope: "all" }));
  first.dispose();
  assert.ok(sent);
  assert.equal(saved, JSON.stringify([sent]));
  const second = tracker();
  await second.reconnect();
  assert.equal(reports.length, 0);
  pending = false;
  await Promise.all([second.reconnect(), second.reconnect()]);
  assert.equal(saved, null);
  assert.equal(calls, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports.at(0)?.results[0]?.id, "original");
  second.dispose();
});
