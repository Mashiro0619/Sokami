import { createHash } from "node:crypto";
import { type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import type { QueuedMessage, SendReceipt } from "./protocol.ts";

type Origin = "local" | "remote";
type Stored = SendReceipt & { position?: number; createdAt: number };
export interface SendTransaction {
  reserve(sessionId: SessionId): void;
  acceptTurn(turnId: TurnId): void;
  acceptMessage(message: QueuedMessage): void;
}

/** Receipts older than 7 days (or beyond the 5,000 most recent finished rows) are pruned automatically. */
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_MAX_ROWS = 5_000;
const RECEIPT_PRUNE_INTERVAL = 200;

/** Only a digest and the original identities survive delivery. Never copy user content to a receipt. */
export function createSendReceipts(storage: StorageService) {
  const find = storage.prepare("SELECT * FROM sessions_send_receipt WHERE operation_id=?");
  const reserve = storage.prepare(
    "INSERT INTO sessions_send_receipt(operation_id,origin,digest,session_id,status,created_at) VALUES(?,?,?,?,'pending',?)",
  );
  const turn = storage.prepare(
    "UPDATE sessions_send_receipt SET status='succeeded',turn_id=? WHERE operation_id=? AND status='pending'",
  );
  const queue = storage.prepare(
    "UPDATE sessions_send_receipt SET status='succeeded',message_id=?,position=?,created_at=? WHERE operation_id=? AND status='pending'",
  );
  const fail = storage.prepare(
    "UPDATE sessions_send_receipt SET status='failed' WHERE operation_id=? AND status='pending'",
  );
  const pruneOlder = storage.prepare("DELETE FROM sessions_send_receipt WHERE status <> 'pending' AND created_at < ?");
  const pruneExcess = storage.prepare(
    "DELETE FROM sessions_send_receipt WHERE status <> 'pending' AND operation_id NOT IN (SELECT operation_id FROM sessions_send_receipt ORDER BY created_at DESC LIMIT ?)",
  );
  let writesSincePrune = 0;
  const prune = (nowMs = Date.now()): void => {
    pruneOlder.run(nowMs - RECEIPT_TTL_MS);
    pruneExcess.run(RECEIPT_MAX_ROWS);
  };
  // Prune old settled rows BEFORE marking crashed in-flight `pending` rows as `interrupted`
  // so newly recovered interrupted receipts always remain readable after restart.
  prune();
  storage.prepare("UPDATE sessions_send_receipt SET status='interrupted' WHERE status='pending'").run();
  const active = new Map<string, { digest: string; promise: Promise<Stored> }>();

  function read(operationId: string, origin: Origin, digest?: string): Stored | null {
    const row = find.get(operationId);
    if (!row) return null;
    if (row.origin !== origin || (digest !== undefined && row.digest !== digest)) {
      if (digest === undefined) return null;
      throw conflict();
    }
    return {
      operationId,
      sessionId: row.session_id as SessionId,
      status: row.status as SendReceipt["status"],
      ...(row.turn_id === null ? {} : { turnId: row.turn_id as TurnId }),
      ...(row.message_id === null
        ? {}
        : { messageId: row.message_id as QueuedMessage["id"], position: Number(row.position) }),
      createdAt: Number(row.created_at),
    };
  }

  function conflict() {
    return new SokamiError("session.operation_conflict", "The send operation ID was already used with another request");
  }

  function get(operationId: string, origin: Origin): SendReceipt | null {
    const row = read(operationId, origin);
    if (!row) return null;
    const { position: _, createdAt: __, ...receipt } = row;
    return receipt;
  }

  async function run(
    method: "session/start" | "turn/start" | "turn/enqueue",
    params: { operationId?: string },
    origin: Origin,
    perform: (tx: SendTransaction) => void | Promise<void>,
  ): Promise<Stored> {
    const { operationId } = params;
    if (!operationId) throw new Error("Missing operation id");
    // The RPC schemas parse into ordered, strict objects before this point.
    const digest = createHash("sha256")
      .update(JSON.stringify([origin, method, params]))
      .digest("hex");
    const current = active.get(operationId);
    if (current) {
      if (current.digest !== digest) throw conflict();
      return current.promise;
    }
    const prior = read(operationId, origin, digest);
    if (prior) {
      if (prior.status === "succeeded") return prior;
      throw new SokamiError("session.operation_incomplete", "The original send was not accepted", {
        details: { status: prior.status },
      });
    }
    const tx: SendTransaction = {
      reserve(id) {
        const nowMs = Date.now();
        reserve.run(operationId, origin, digest, id, nowMs);
        if (++writesSincePrune >= RECEIPT_PRUNE_INTERVAL) {
          writesSincePrune = 0;
          prune(nowMs);
        }
      },
      acceptTurn(id) {
        if (!turn.run(id, operationId).changes) throw conflict();
      },
      acceptMessage(message) {
        if (!queue.run(message.id, message.position, message.createdAt, operationId).changes) throw conflict();
      },
    };
    const promise = Promise.resolve().then(async () => {
      try {
        await perform(tx);
        const accepted = read(operationId, origin, digest);
        if (accepted?.status !== "succeeded") throw new Error("Message was not persisted");
        return accepted;
      } catch (error) {
        // Notifications may fail after COMMIT. Never report a committed message as rejected.
        const result = read(operationId, origin, digest);
        if (result?.status === "succeeded") return result;
        fail.run(operationId);
        throw error;
      } finally {
        active.delete(operationId);
      }
    });
    active.set(operationId, { digest, promise });
    return promise;
  }
  return { get, run };
}
