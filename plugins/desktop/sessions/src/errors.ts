// From a failed session operation to the words the interface shows for it.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { SessionErrorCode } from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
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
  const code = businessCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code === undefined ? message : `${code}: ${message}`;
}

/** Whether the request failed because the connection to the Host ended. */
export function isDisconnected(error: unknown): boolean {
  return businessCode(error) === CONNECTION_CLOSED;
}

/** The words for a failed `session/rename`. */
export function renameError(error: unknown): ShownError {
  if (businessCode(error) === NOT_FOUND) return { message: "sessions.error.notFound", details: null };
  return { message: "sessions.rename.failed", details: errorText(error) };
}

/** The words for a failed `session/delete`. `session.not_found` is not a failure: it is already gone. */
export function removeError(error: unknown): ShownError | null {
  if (businessCode(error) === NOT_FOUND) return null;
  return { message: "sessions.delete.failed", details: errorText(error) };
}
