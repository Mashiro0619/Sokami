import { isSendReceiptFor, type SessionId, type TurnId } from "@sokami/contracts";
import { businessCode } from "@sokami/rpc";
import { isDisconnected } from "./errors.ts";
import type { ComposerFlowOptions } from "./send.ts";
import type { PlaceKey, SubmittedInput } from "./view-store.ts";

export class SendUnconfirmed extends Error {}

interface Accepted {
  sessionId: SessionId;
  turnId?: TurnId;
}
type Submit = (operationId: string) => Promise<Accepted>;
type Confirm = (result: Accepted, fresh: boolean, revision: number | null) => void;
interface Operation {
  id: string;
  revision: number | null;
}

// Old records contain just the UUID. They can prove delivery, but not which revision to clear.
function readOperation(raw: string | null | undefined): Operation | undefined {
  if (raw == null) return;
  const match = /^([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})(?::(\d+))?$/i.exec(raw);
  if (!match?.[1]) throw new SendUnconfirmed();
  const revision = match[2] === undefined ? null : Number(match[2]);
  if (revision !== null && !Number.isSafeInteger(revision)) throw new SendUnconfirmed();
  return { id: match[1], revision };
}

/** Keep the digest stable across revisions so a retry always checks the previous operation. */
async function persistentKey(payload: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return `sokami.send.${Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function createDelivery({
  request,
  operationStorage,
  store,
}: Pick<ComposerFlowOptions, "request" | "operationStorage" | "store">) {
  const uncertain = new Map<string, Operation & { place: PlaceKey; confirm: Confirm }>();
  const targetOf = (place: PlaceKey) => (place.startsWith("session:") ? place.slice("session:".length) : null);

  const forget = (key: string, id: string) => {
    if (uncertain.get(key)?.id === id) uncertain.delete(key);
    if (operationStorage && readOperation(operationStorage.getItem(key))?.id === id) operationStorage.removeItem(key);
  };

  async function deliver(place: PlaceKey, input: SubmittedInput, send: Submit, confirm: Confirm) {
    const revision = store.getSnapshot().places[place]?.revision ?? null;
    const payload = JSON.stringify([place, input.text, input.attachments, input.quotes]);
    const key = operationStorage ? await persistentKey(payload) : payload;
    let previous = uncertain.get(key) ?? readOperation(operationStorage?.getItem(key));
    if (previous) {
      const { id } = previous;
      const receipt = (await request("session/getSendReceipt", { operationId: id }))?.receipt;
      if (receipt !== null && (!isSendReceiptFor(receipt, id, targetOf(place)) || receipt.status === "pending"))
        throw new SendUnconfirmed();
      if (receipt?.status === "succeeded") {
        forget(key, id);
        confirm(receipt, false, previous.revision);
        return;
      }
      if (receipt?.status === "failed" || receipt?.status === "interrupted") {
        forget(key, id);
        previous = undefined;
      }
    }
    const fresh = !previous;
    const operation = previous ?? { id: crypto.randomUUID(), revision };
    const { id } = operation;
    if (fresh) operationStorage?.setItem(key, revision === null ? id : `${id}:${revision}`);
    let accepted: Accepted;
    try {
      accepted = await send(id);
    } catch (error) {
      // A rejected retry cannot disprove acceptance of an earlier request which still has no receipt.
      const code = businessCode(error);
      if (!fresh || isDisconnected(error) || code === undefined || code === "session.operation_conflict") {
        uncertain.set(key, { ...operation, place, confirm });
        if (!fresh) throw new SendUnconfirmed();
      } else forget(key, id);
      throw error;
    }
    forget(key, id);
    confirm(accepted, fresh, operation.revision);
  }

  async function reconnect() {
    for (const [key, entry] of uncertain) {
      const receipt = (await request("session/getSendReceipt", { operationId: entry.id }))?.receipt;
      if (
        !isSendReceiptFor(receipt, entry.id, targetOf(entry.place)) ||
        receipt.status === "pending" ||
        uncertain.get(key) !== entry ||
        store.getSnapshot().places[entry.place]?.sending
      )
        continue;
      forget(key, entry.id);
      if (receipt.status === "succeeded") entry.confirm(receipt, false, entry.revision);
    }
  }
  return { deliver, reconnect };
}
