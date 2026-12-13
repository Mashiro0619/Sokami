import { isId, type QueuedMessageId, type SessionId, type TurnId } from "./id.ts";

export interface SendReceipt {
  operationId: string;
  sessionId: SessionId;
  status: "pending" | "succeeded" | "failed" | "interrupted";
  turnId?: TurnId;
  messageId?: QueuedMessageId;
}

/** A previous submission may have been queued even if the session is now idle.
 * A new session can only have accepted a turn. */
export function isSendReceiptFor(value: unknown, operationId: string, sessionId: string | null): value is SendReceipt {
  if (typeof value !== "object" || !value) return false;
  const receipt = value as Partial<SendReceipt>;
  if (receipt.operationId !== operationId || !isId("ses", receipt.sessionId)) return false;
  if (sessionId !== null && receipt.sessionId !== sessionId) return false;
  switch (receipt.status) {
    case "pending":
    case "failed":
    case "interrupted":
      return receipt.turnId === undefined && receipt.messageId === undefined;
    case "succeeded":
      return receipt.messageId === undefined
        ? isId("trn", receipt.turnId)
        : sessionId !== null && receipt.turnId === undefined && isId("que", receipt.messageId);
    default:
      return false;
  }
}
