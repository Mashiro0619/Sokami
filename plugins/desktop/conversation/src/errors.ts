// From a failure to the words the conversation shows for it: failed turns, retries, forks, renames and added projects.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { ModelErrorCode } from "@sokami/host-models/protocol";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type { AssistantMessageItem, SessionErrorCode, TurnErrorCode } from "@sokami/host-sessions/protocol";
import { businessCode, isDisconnectedError, isRpcError, rpcErrorText } from "@sokami/rpc";
import type {} from "./locales/zh-CN.ts";

/** An error as a row of text below what failed. */
export interface ShownError {
  readonly params?: Readonly<Record<string, string>>;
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

/** What the alert of a failed turn offers besides its text. */
export type FailureAction = "openModelSettings" | "newSession" | "compactOrNewSession" | null;

/** The alert of a failed assistant message. */
export interface FailureNotice {
  readonly message: MessageKey;
  readonly params: Readonly<Record<string, string>>;
  readonly action: FailureAction;
  /** The original error text; `null` when there is none. */
  readonly details: string | null;
  /** The details start open: the sentence alone does not say what went wrong. */
  readonly detailsOpen: boolean;
}

const FAILURE: Record<ModelErrorCode, { message: MessageKey; action?: FailureAction; open?: boolean }> = {
  "model.unauthorized": { message: "conversation.error.unauthorized", action: "openModelSettings" },
  "model.credential_unavailable": {
    message: "conversation.error.credentialUnavailable",
    action: "openModelSettings",
  },
  "model.not_found": { message: "conversation.error.notFound", action: "openModelSettings" },
  "model.rate_limited": { message: "conversation.error.rateLimited" },
  "model.quota_exceeded": { message: "conversation.error.quotaExceeded" },
  "model.context_overflow": { message: "conversation.error.contextOverflow", action: "compactOrNewSession" },
  "model.invalid_request": { message: "conversation.error.invalidRequest", open: true },
  "model.image_unavailable": { message: "conversation.error.imageUnavailable", open: true },
  "model.refused": { message: "conversation.error.refused" },
  "model.network": { message: "conversation.error.network", action: "openModelSettings" },
  "model.timeout": { message: "conversation.error.timeout" },
  "model.server_error": { message: "conversation.error.serverError" },
  "model.empty_response": { message: "conversation.error.emptyResponse" },
  "model.unavailable": { message: "conversation.error.unavailable" },
  "model.unknown": { message: "conversation.error.unknown", open: true },
};

/** The host name of a base URL; the text itself when it is not a URL. */
export function hostOf(baseUrl: string): string {
  return URL.canParse(baseUrl) ? new URL(baseUrl).hostname : baseUrl;
}

/** The alert for a failed assistant message; `null` when the message did not fail. */
export function failureNotice(item: AssistantMessageItem): FailureNotice | null {
  const error = item.error;
  if (error === undefined) return null;
  // The code comes from saved data: a classification this build has no words for gets the general sentence.
  const known = Object.hasOwn(FAILURE, error.code) ? FAILURE[error.code] : undefined;
  const entry = known ?? { message: "conversation.error.unknown" as const, open: true };
  return {
    message: entry.message,
    params: { modelId: item.request.model.modelId, host: hostOf(item.request.provider.baseUrl) },
    action: entry.action ?? null,
    details: error.rawMessage ?? null,
    detailsOpen: entry.open === true,
  };
}

/** The Host's error codes. Plain maps: a Host plugin's constants cannot be imported as values. */
const TURN = {
  notFound: "turn.not_found",
  notLast: "turn.not_last",
  notEnded: "turn.not_ended",
  notForkable: "turn.not_forkable",
  notRetryable: "turn.not_retryable",
  notEditable: "turn.not_editable",
  alreadyRunning: "turn.already_running",
  modelUnavailable: "turn.model_unavailable",
  protocolUnsupported: "turn.protocol_unsupported",
  reasoningUnsupported: "turn.reasoning_unsupported",
  imagesUnsupported: "turn.images_unsupported",
  blockedByHook: "turn.blocked_by_hook",
  retryUnsupported: "turn.retry_unsupported",
  executorUnavailable: "turn.executor_unavailable",
} as const satisfies Record<string, TurnErrorCode>;
const SESSION = {
  notFound: "session.not_found",
  compactionRunning: "session.compaction_running",
} as const satisfies Record<string, SessionErrorCode>;
const SESSION_NOT_FOUND: SessionErrorCode = SESSION.notFound;
const PROJECT = {
  pathNotFound: "project.path_not_found",
  pathNotDirectory: "project.path_not_directory",
  pathInaccessible: "project.path_inaccessible",
} as const satisfies Record<string, ProjectErrorCode>;

/** Why a session's content could not be read: the session is gone, or anything else, with the raw error. */
export type LoadFailure = { readonly kind: "gone" } | { readonly kind: "failed"; readonly details: string };

/** What the failed subscription of a session shows. */
export function loadFailure(error: unknown): LoadFailure {
  if (businessCode(error) === SESSION_NOT_FOUND) return { kind: "gone" };
  return { kind: "failed", details: errorText(error) };
}

function attachmentFailure(error: unknown): ShownError | undefined {
  switch (businessCode(error)) {
    case "resource.not_found":
    case "resource.read_failed": {
      const details = isRpcError(error) ? error.data?.details : undefined;
      const name = details?.filename || details?.resourceId;
      if (typeof name === "string") {
        return { message: "conversation.error.attachmentUnavailable", params: { name }, details: errorText(error) };
      }
      return { message: "conversation.error.attachmentReadFailed", details: errorText(error) };
    }
  }
}

/** The words for a failed `turn/retry`. */
export function retryError(error: unknown): ShownError {
  const failure = attachmentFailure(error);
  if (failure) return failure;
  switch (businessCode(error)) {
    case TURN.modelUnavailable:
      return { message: "conversation.retry.modelUnavailable", details: null };
    case TURN.protocolUnsupported:
      return { message: "conversation.retry.protocolUnsupported", details: null };
    case TURN.reasoningUnsupported:
      return { message: "conversation.retry.reasoningUnsupported", details: null };
    case TURN.alreadyRunning:
      return { message: "conversation.retry.alreadyRunning", details: null };
    case TURN.notLast:
      return { message: "conversation.retry.notLast", details: null };
    case TURN.notRetryable:
      return { message: "conversation.retry.notRetryable", details: null };
    case TURN.retryUnsupported:
      return { message: "conversation.retry.retryUnsupported", details: null };
    case SESSION.compactionRunning:
      return { message: "conversation.retry.compactionRunning", details: null };
    case SESSION_NOT_FOUND:
      return { message: "conversation.retry.sessionNotFound", details: null };
    default:
      return { message: "conversation.retry.failed", details: errorText(error) };
  }
}

/** The words for a failed `turn/edit`. */
export function editError(error: unknown): ShownError {
  const failure = attachmentFailure(error);
  if (failure) return failure;
  switch (businessCode(error)) {
    case TURN.modelUnavailable:
      return { message: "conversation.edit.modelUnavailable", details: null };
    case TURN.protocolUnsupported:
      return { message: "conversation.edit.protocolUnsupported", details: null };
    case TURN.reasoningUnsupported:
      return { message: "conversation.edit.reasoningUnsupported", details: null };
    case TURN.imagesUnsupported:
      return { message: "conversation.edit.imagesUnsupported", details: null };
    case TURN.alreadyRunning:
      return { message: "conversation.edit.alreadyRunning", details: null };
    case TURN.notEditable:
      return { message: "conversation.edit.notEditable", details: null };
    case TURN.notFound:
      return { message: "conversation.edit.notFound", details: null };
    case TURN.blockedByHook:
      return { message: "conversation.edit.blockedByHook", details: errorText(error) };
    case SESSION.compactionRunning:
      return { message: "conversation.edit.compactionRunning", details: null };
    case SESSION_NOT_FOUND:
      return { message: "conversation.edit.sessionNotFound", details: null };
    default:
      return { message: "conversation.edit.failed", details: errorText(error) };
  }
}

/** The words for a failed `session/fork`. */
export function forkError(error: unknown): ShownError {
  switch (businessCode(error)) {
    case TURN.notEnded:
      return { message: "conversation.fork.notEnded", details: null };
    case TURN.notForkable:
      return { message: "conversation.fork.notForkable", details: null };
    case SESSION_NOT_FOUND:
      return { message: "conversation.fork.sessionNotFound", details: null };
    default:
      return { message: "conversation.fork.failed", details: errorText(error) };
  }
}

/** The words for a failed rename from the title bar. */
export function renameError(error: unknown): ShownError {
  if (businessCode(error) === SESSION_NOT_FOUND) return { message: "conversation.header.notFound", details: null };
  return { message: "conversation.header.renameFailed", details: errorText(error) };
}

/** The words for a failed "add project" from the project picker; the same sentences as in the sidebar. */
export function addProjectError(error: unknown): ShownError {
  switch (businessCode(error)) {
    case PROJECT.pathNotFound:
    case PROJECT.pathNotDirectory:
      return { message: "conversation.new.addNotFound", details: null };
    case PROJECT.pathInaccessible:
      return { message: "conversation.new.addInaccessible", details: errorText(error) };
    default:
      return { message: "conversation.new.addFailed", details: errorText(error) };
  }
}
