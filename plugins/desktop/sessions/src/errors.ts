// From a failed session operation to the words the interface shows for it.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { SessionErrorCode } from "@sokami/host-sessions/protocol";
import { businessCode, isDisconnectedError, isRpcError, rpcErrorText } from "@sokami/rpc";
import type {} from "./locales/zh-CN.ts";

/** The Host's error code. A plain constant: the Host plugin's constants cannot be imported as values. */
const NOT_FOUND: SessionErrorCode = "session.not_found";

/** An error as the interface shows it. */
export interface ShownError {
  readonly message: MessageKey;
  /** The raw error for "details"; `null` when the text says everything. */
  readonly details: string | null;
}

/**
 * How an operation ended for the interface: `null` is success, `"disconnected"` means the connection ended
 * while it ran (the banner says so; nothing is shown here), anything else is the error to show.
 */
export type Outcome = ShownError | "disconnected" | null;

/** The raw text of an error, for "details": the code when there is one, and the message. */
export function errorText(error: unknown): string {
  return rpcErrorText(error);
}

/** Whether the request failed because the connection to the Host ended. */
export const isDisconnected = isDisconnectedError;

/** The words for a failed `session/rename`. */
export function renameError(error: unknown): ShownError {
  if (businessCode(error) === NOT_FOUND) return { message: "sessions.error.notFound", details: null };
  return { message: "sessions.rename.failed", details: errorText(error) };
}

/** The words for a failed `session/delete`. `session.not_found` is not a failure: it is already gone. */
export function removeError(error: unknown): ShownError | null {
  const code = businessCode(error);
  if (code === NOT_FOUND) return null;
  if (code === "session.workspace_in_use") return { message: "sessions.delete.occupied", details: null };
  if (code === "session.workspace_changed" || code === "session.workspace_confirmation_required")
    return { message: "sessions.delete.changed", details: null };
  if (code === "session.workspace_export_failed") {
    const path = isRpcError(error) ? error.data?.details?.retainedPath : undefined;
    return { message: "sessions.delete.exportFailed", details: typeof path === "string" ? path : null };
  }
  return { message: "sessions.delete.failed", details: errorText(error) };
}
