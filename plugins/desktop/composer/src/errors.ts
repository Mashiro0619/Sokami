// From a failed request to the words the input area shows above itself.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { ModelConfigErrorCode } from "@sokami/host-models/protocol";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type { SessionErrorCode, TurnErrorCode } from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED, isRpcError, RPC_CODE } from "@sokami/rpc";
import type {} from "./locales/zh-CN.ts";

/** An error as an alert above the input area. */
export interface ShownError {
  readonly message: MessageKey;
  /** The raw error for "details"; `null` when the text says everything. */
  readonly details: string | null;
}

/** The Host's error codes. Plain values: a Host plugin's constants cannot be imported as values. */
const TURN = {
  notRunning: "turn.not_running",
  alreadyRunning: "turn.already_running",
  modelUnavailable: "turn.model_unavailable",
  protocolUnsupported: "turn.protocol_unsupported",
  reasoningUnsupported: "turn.reasoning_unsupported",
  imagesUnsupported: "turn.images_unsupported",
} as const satisfies Record<string, TurnErrorCode>;
const SESSION = {
  notFound: "session.not_found",
  compactionRunning: "session.compaction_running",
} as const satisfies Record<string, SessionErrorCode>;
const SESSION_NOT_FOUND: SessionErrorCode = SESSION.notFound;
const PROJECT_NOT_FOUND: ProjectErrorCode = "project.not_found";
const MODEL_NOT_FOUND: ModelConfigErrorCode = "model.not_found";

/** The raw text of an error, for "details": the code when there is one, the message, and what was rejected. */
export function errorText(error: unknown): string {
  const code = businessCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const lines = [code === undefined ? message : `${code}: ${message}`];
  if (isRpcError(error)) {
    for (const issue of error.data?.issues ?? []) lines.push(`${issue.path}: ${issue.message}`);
  }
  return lines.join("\n");
}

/** Whether the request failed because the connection to the Host ended. */
export function isDisconnected(error: unknown): boolean {
  return businessCode(error) === CONNECTION_CLOSED;
}

/** Whether the place a draft belongs to is gone: its session was deleted or its project removed. */
export function isPlaceGone(error: unknown): boolean {
  const code = businessCode(error);
  return code === SESSION_NOT_FOUND || code === PROJECT_NOT_FOUND;
}

/** Whether `turn/interrupt` was refused because the reply had ended by itself: nothing to tell. */
export function isNotRunning(error: unknown): boolean {
  return businessCode(error) === TURN.notRunning;
}

/** The words for a failed `session/create` or `turn/start`. */
export function sendError(error: unknown): ShownError {
  switch (businessCode(error)) {
    case TURN.alreadyRunning:
      return { message: "composer.error.alreadyRunning", details: null };
    case SESSION.compactionRunning:
      return { message: "composer.error.compactionRunning", details: null };
    case SESSION_NOT_FOUND:
      return { message: "composer.error.sessionNotFound", details: null };
    case PROJECT_NOT_FOUND:
      return { message: "composer.error.projectNotFound", details: null };
    case TURN.modelUnavailable:
    case MODEL_NOT_FOUND:
      return { message: "composer.error.modelUnavailable", details: null };
    case TURN.protocolUnsupported:
      return { message: "composer.error.protocolUnsupported", details: null };
    case TURN.reasoningUnsupported:
      return { message: "composer.error.reasoningUnsupported", details: null };
    case TURN.imagesUnsupported:
      return { message: "composer.error.imagesUnsupported", details: null };
  }
  if (isRpcError(error) && error.code === RPC_CODE.invalidParams) {
    return { message: "composer.error.invalid", details: errorText(error) };
  }
  return { message: "composer.error.failed", details: errorText(error) };
}

/** The words for a failed `turn/interrupt`. */
export function stopError(error: unknown): ShownError {
  return { message: "composer.error.stopFailed", details: errorText(error) };
}
