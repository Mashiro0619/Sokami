import { isId, type SessionId, SokamiError } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import type { ExecutionStopReceipt } from "./protocol.ts";

const row = z.strictObject({
  scope: z.string(),
  state: z.enum(["stopping", "settled", "interrupted"]),
  results: z.array(
    z.strictObject({
      sessionId: z.custom<SessionId>((id) => isId("ses", id)),
      id: z.string(),
      kind: z.enum(["turn", "compaction", "job"]),
      state: z.enum(["stopped", "alreadyEnded", "failed", "unconfirmed"]),
      reason: z.string().exactOptional(),
    }),
  ),
});

export function createStopJournal(storage: StorageService) {
  // A restart is not proof that an external process exited.
  storage.prepare("UPDATE sessions_execution_stop SET state='interrupted' WHERE state='stopping'").run();
  const query = storage.prepare("SELECT scope,state,results FROM sessions_execution_stop WHERE operation_id=?");
  const begin = storage.prepare(
    "INSERT INTO sessions_execution_stop(operation_id,scope,started_at,state,results) VALUES(?,?,?,'stopping',?)",
  );
  const update = storage.prepare(
    "UPDATE sessions_execution_stop SET state=?,results=? WHERE operation_id=? AND state='stopping'",
  );
  return {
    read(operationId: string, scope?: string): ExecutionStopReceipt | null {
      const raw = query.get(operationId);
      if (!raw) return null;
      const saved = row.parse({ ...raw, results: JSON.parse(String(raw.results)) });
      if (scope !== undefined && saved.scope !== scope)
        throw new SokamiError("execution.operation_conflict", "Stop operation scope changed");
      if (saved.state === "interrupted") {
        for (const target of saved.results) if (target.state === "unconfirmed") target.reason = "host_restarted";
      }
      return { operationId, status: saved.state, results: saved.results };
    },
    begin(scope: string, receipt: ExecutionStopReceipt) {
      begin.run(receipt.operationId, scope, Date.now(), JSON.stringify(receipt.results));
    },
    write(receipt: ExecutionStopReceipt) {
      if (!update.run(receipt.status, JSON.stringify(receipt.results), receipt.operationId).changes)
        throw new Error("Stop receipt is no longer active");
    },
  };
}
export type StopJournal = ReturnType<typeof createStopJournal>;
