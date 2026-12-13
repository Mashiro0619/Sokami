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
type Confirm = (result: Accepted, fresh: boolean) => void;

/** Persist only the random key, indexed by a digest of the target and frozen input, never a second draft. */
async function persistentKey(payload: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return `sokami.send.${Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function createDelivery({
  request,
  operationStorage,
  store,
}: Pick<ComposerFlowOptions, "request" | "operationStorage" | "store">) {
  const uncertain = new Map<string, { id: string; place: PlaceKey; confirm: Confirm }>();
  const targetOf = (place: PlaceKey) => (place.startsWith("session:") ? place.slice("session:".length) : null);

  const forget = (key: string, id: string) => {
    if (uncertain.get(key)?.id === id) uncertain.delete(key);
    if (operationStorage?.getItem(key) === id) operationStorage.removeItem(key);
  };

  async function deliver(place: PlaceKey, input: SubmittedInput, send: Submit, confirm: Confirm) {
    const payload = JSON.stringify([place, input.text, input.attachments, input.quotes]);
    const key = operationStorage ? await persistentKey(payload) : payload;
    let id = uncertain.get(key)?.id ?? operationStorage?.getItem(key);
    if (id) {
      const receipt = (await request("session/getSendReceipt", { operationId: id }))?.receipt;
      if (receipt !== null && (!isSendReceiptFor(receipt, id, targetOf(place)) || receipt.status === "pending"))
        throw new SendUnconfirmed();
      if (receipt?.status === "succeeded") {
        forget(key, id);
        confirm(receipt, false);
        return;
      }
      if (receipt?.status === "failed" || receipt?.status === "interrupted") {
        forget(key, id);
        id = null;
      }
    }
    const fresh = !id;
    id ??= crypto.randomUUID();
    operationStorage?.setItem(key, id);
    let accepted: Accepted;
    try {
      accepted = await send(id);
    } catch (error) {
      // A rejected retry cannot disprove acceptance of an earlier request which still has no receipt.
      const code = businessCode(error);
      if (!fresh || isDisconnected(error) || code === undefined || code === "session.operation_conflict") {
        uncertain.set(key, { id, place, confirm });
        if (!fresh) throw new SendUnconfirmed();
      } else forget(key, id);
      throw error;
    }
    forget(key, id);
    confirm(accepted, fresh);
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
      if (receipt.status === "succeeded") entry.confirm(receipt, false);
    }
  }
  return { deliver, reconnect };
}
