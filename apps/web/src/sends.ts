import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isId, isSendReceiptFor, type ParamsOf, type SendReceipt, type SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED, isRpcError, REQUEST_CANCELLED } from "@sokami/rpc";
import type { DraftKey, WebDraft } from "./drafts.ts";
import type { createTranslator } from "./i18n.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";

type Peer = Pick<SokamiRemoteClient, "request">;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type SendCommand = {
  [M in "session/start" | "turn/start" | "turn/enqueue"]: { method: M; params: Omit<ParamsOf<M>, "operationId"> };
}["session/start" | "turn/start" | "turn/enqueue"];
interface PendingSend {
  operationId: string;
  source: string;
  revision: number | null;
  createdAt?: number;
}
const STALE_PENDING_SEND_MS = 24 * 60 * 60 * 1000;
export class SendUnconfirmed extends Error {}
export class SendInterrupted extends Error {}
export class PreviousDraftAccepted extends Error {}

export function sendErrorText(error: unknown, t: ReturnType<typeof createTranslator>): string {
  if (error instanceof SendUnconfirmed) return t("chat.sendUnconfirmed");
  if (error instanceof SendInterrupted) return t("chat.sendInterrupted");
  if (error instanceof PreviousDraftAccepted) return t("chat.previousDraftAccepted");
  const data = isRpcError(error) ? error.data : undefined;
  if (data?.code === "resource.not_found" || data?.code === "resource.read_failed") {
    const { filename, resourceId } = data.details ?? {};
    const name =
      typeof filename === "string" && filename.trim()
        ? filename
        : typeof resourceId === "string" && resourceId
          ? resourceId
          : t("chat.unnamedResource");
    return t(data.code === "resource.not_found" ? "chat.resourceNotFound" : "chat.resourceReadFailed", { name });
  }
  return error instanceof Error ? error.message : String(error);
}

export interface AcceptedSend {
  sessionId: SessionId;
  session?: SessionSummary;
}

/** Insecure LAN origins do not expose crypto.randomUUID(). getRandomValues is available there. */
function operationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function digest(value: unknown) {
  return bytesToHex(sha256(JSON.stringify(value)));
}
function sourceOf(draft: WebDraft) {
  return digest([draft.text, draft.attachments.map((a) => a.resourceId), draft.quotes.map((q) => [q.id, q.markdown])]);
}
/** RPC cancellation is advisory. A silent socket must not hold the composer indefinitely. */
async function bounded<T>(ms: number, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new SendUnconfirmed());
      abort.abort();
    }, ms);
  });
  try {
    return await Promise.race([request(abort.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
async function checkReceipt(
  peer: Peer,
  key: DraftKey,
  id: string,
  wait: (ms: number) => Promise<void>,
): Promise<SendReceipt | null> {
  for (const ms of [0, 120, 350, 850]) {
    if (ms) await wait(ms);
    const receipt = (
      await bounded(3000, (signal) => peer.request("session/getSendReceipt", { operationId: id }, signal))
    )?.receipt;
    if (receipt === null) return null;
    if (!isSendReceiptFor(receipt, id, key.startsWith("new:") ? null : key)) throw new SendUnconfirmed();
    if (receipt.status !== "pending") return receipt;
  }
  throw new SendUnconfirmed();
}

async function dispatch(
  peer: Peer,
  command: SendCommand,
  operationId: string,
  signal: AbortSignal,
): Promise<AcceptedSend> {
  switch (command.method) {
    case "session/start": {
      const result = await peer.request(command.method, { ...command.params, operationId }, signal);
      if (!isId("ses", result?.session?.id) || !isId("trn", result.turnId)) throw new SendUnconfirmed();
      return { sessionId: result.session.id, session: result.session };
    }
    case "turn/start": {
      const result = await peer.request(command.method, { ...command.params, operationId }, signal);
      if (!isId("trn", result?.turnId)) throw new SendUnconfirmed();
      return { sessionId: command.params.sessionId };
    }
    case "turn/enqueue": {
      const result = await peer.request(command.method, { ...command.params, operationId }, signal);
      if (result?.message?.sessionId !== command.params.sessionId || !isId("que", result.message.id))
        throw new SendUnconfirmed();
      return { sessionId: command.params.sessionId };
    }
  }
}

/** Only uncertain sends remain on this device. No token, model credential or attachment body is recorded. */
export function createWebSends(
  origin: string,
  storage: () => StorageLike,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  deliveryTimeoutMs = 30_000,
) {
  const keyFor = (key: DraftKey) => `sokami.web.sends:${origin}:${key}`;
  const read = (key: DraftKey): PendingSend[] => {
    const raw = storage().getItem(keyFor(key));
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      storage().removeItem(keyFor(key));
      return [];
    }
    if (!Array.isArray(parsed)) {
      storage().removeItem(keyFor(key));
      return [];
    }
    const valid = parsed.filter(
      (r): r is PendingSend =>
        Boolean(r) &&
        typeof r === "object" &&
        typeof (r as { operationId?: unknown }).operationId === "string" &&
        typeof (r as { source?: unknown }).source === "string",
    );
    if (valid.length !== parsed.length) {
      if (valid.length) storage().setItem(keyFor(key), JSON.stringify(valid));
      else storage().removeItem(keyFor(key));
    }
    return valid;
  };
  const remove = (key: DraftKey) => {
    storage().removeItem(keyFor(key));
  };
  const forget = (key: DraftKey, id: string) => {
    const remaining = read(key).filter((r) => r.operationId !== id);
    if (remaining.length) storage().setItem(keyFor(key), JSON.stringify(remaining));
    else storage().removeItem(keyFor(key));
  };
  const finish = (
    key: DraftKey,
    row: PendingSend,
    revision: WebDraft["revision"],
    accepted: AcceptedSend,
    confirm: (accepted: AcceptedSend) => void,
  ) => {
    if (!key.startsWith("new:") && key !== accepted.sessionId) throw new SendUnconfirmed();
    if (row.revision !== revision) {
      forget(key, row.operationId);
      throw new PreviousDraftAccepted();
    }
    confirm(accepted);
    forget(key, row.operationId);
    return accepted;
  };
  return {
    remove,
    async recover(peer: Peer, key: DraftKey, draft: WebDraft, confirm: (accepted: AcceptedSend) => void) {
      const records = read(key);
      if (!records.length) return;
      const source = sourceOf(draft);
      const nowMs = Date.now();
      for (const row of records) {
        const receipt = await checkReceipt(peer, key, row.operationId, wait);
        if (receipt === null) {
          if (typeof row.createdAt === "number" && nowMs - row.createdAt > STALE_PENDING_SEND_MS) {
            forget(key, row.operationId);
          }
          continue;
        }
        if (receipt.status === "succeeded" && row.source === source) {
          finish(key, row, draft.revision, receipt, confirm);
        } else {
          forget(key, row.operationId);
          if (row.source === source && receipt.status !== "succeeded") throw new SendInterrupted();
        }
      }
    },
    async send(
      peer: Peer,
      key: DraftKey,
      draft: WebDraft,
      command: SendCommand,
      confirm: (accepted: AcceptedSend) => void,
    ): Promise<AcceptedSend> {
      const source = sourceOf(draft);
      let row = read(key).find((r) => r.source === source);
      if (row) {
        const receipt = await checkReceipt(peer, key, row.operationId, wait);
        if (receipt?.status === "succeeded") return finish(key, row, draft.revision, receipt, confirm);
        // A null receipt can race an earlier request. Keep its id even if queue state or settings changed.
        if (receipt !== null) {
          forget(key, row.operationId);
          row = undefined;
        }
      }
      const retrying = row !== undefined;
      if (!row) {
        row = { operationId: operationId(), source, revision: draft.revision, createdAt: Date.now() };
        storage().setItem(keyFor(key), JSON.stringify([...read(key), row]));
      }
      let result: AcceptedSend;
      const submittedId = row.operationId;
      try {
        result = await bounded(deliveryTimeoutMs, (signal) => dispatch(peer, command, submittedId, signal));
      } catch (error) {
        const code = businessCode(error);
        let receipt: SendReceipt | null;
        try {
          receipt = await checkReceipt(peer, key, row.operationId, wait);
        } catch {
          throw new SendUnconfirmed();
        }
        if (receipt?.status === "succeeded") return finish(key, row, draft.revision, receipt, confirm);
        if (receipt === null && (retrying || code === "session.operation_conflict")) throw new SendUnconfirmed();
        if (receipt !== null || (isRpcError(error) && code !== CONNECTION_CLOSED && code !== REQUEST_CANCELLED)) {
          forget(key, row.operationId);
          throw error;
        }
        throw new SendUnconfirmed();
      }
      return finish(key, row, draft.revision, result, confirm);
    },
  };
}
