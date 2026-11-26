// From a failed operation of the models page to the words the interface shows for it.

import type { MessageKey, MessageParams } from "@sokami/desktop-i18n";
import type { ModelError } from "@sokami/host-models/protocol";
import { businessCode, CONNECTION_CLOSED, isRpcError, REQUEST_CANCELLED } from "@sokami/rpc";
import type {} from "./locales/zh-CN.ts";

/** The Host's RPC error codes. A plain map: the Host plugin's constants cannot be imported as values. */
const RPC = {
  providerNotFound: "model_provider.not_found",
  providerConflict: "model_provider.conflict",
  modelNotFound: "model.not_found",
  modelProviderNotFound: "model.provider_not_found",
  modelConflict: "model.conflict",
  modelDuplicate: "model.duplicate",
  modelInvalidCapacity: "model.invalid_capacity",
} as const;

const INVALID_PARAMS = -32602;

/** A sentence with what "details" shows below it. */
export interface Notice {
  readonly message: MessageKey;
  readonly params?: MessageParams;
  /** The raw error; `null` when the sentence says everything. */
  readonly details: string | null;
  /** Whether "details" starts open: the sentence itself only points there. */
  readonly detailsOpen?: boolean;
}

/** The raw text of an error, for "details": the code when there is one, the message, and the rejected fields. */
export function errorText(error: unknown): string {
  const code = businessCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const head = code === undefined ? message : `${code}: ${message}`;
  const issues = isRpcError(error) ? (error.data?.issues ?? []) : [];
  return [head, ...issues.map((issue) => `${issue.path}: ${issue.message}`)].join("\n");
}

/** Whether the request failed because the connection to the Host ended. */
export function isDisconnected(error: unknown): boolean {
  return businessCode(error) === CONNECTION_CLOSED;
}

/** Whether the request was cancelled by its own signal. */
export function isCancelled(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || businessCode(error) === REQUEST_CANCELLED;
}

/** How saving a provider failed. */
export type SaveFailure =
  | { readonly kind: "disconnected" }
  | { readonly kind: "conflict" }
  | { readonly kind: "removed" }
  | { readonly kind: "error"; readonly notice: Notice };

/** The outcome of a failed `modelProvider/create` or `modelProvider/update`. */
export function saveFailure(error: unknown): SaveFailure {
  const code = businessCode(error);
  if (code === CONNECTION_CLOSED) return { kind: "disconnected" };
  if (code === RPC.providerConflict) return { kind: "conflict" };
  if (code === RPC.providerNotFound) return { kind: "removed" };
  if (isRpcError(error) && error.code === INVALID_PARAMS) {
    return { kind: "error", notice: { message: "models.save.rejected", details: errorText(error), detailsOpen: true } };
  }
  return { kind: "error", notice: { message: "models.save.failed", details: errorText(error) } };
}

/** What a failed check or list request was made with. */
export interface RequestContext {
  /** The host of the base URL the request went to. */
  host: string;
  /** Whether the request carried an API key. */
  sentKey: boolean;
  /** The upstream id of the model the check used; `undefined` when it only asked for the list. */
  checkModelId?: string;
}

/** The sentence for a classified failure of `modelProvider/check` or `modelProvider/listRemoteModels`. */
export function classifiedNotice(error: ModelError, context: RequestContext): Notice {
  const details = error.rawMessage ?? null;
  switch (error.code) {
    case "model.unauthorized":
      return {
        message: context.sentKey ? "models.check.error.unauthorized" : "models.check.error.keyRequired",
        details,
      };
    case "model.credential_unavailable":
      return { message: "models.check.error.credentialUnavailable", details };
    case "model.not_found":
      return context.checkModelId === undefined
        ? { message: "models.check.error.notFound", details }
        : { message: "models.check.error.notFoundWithModel", params: { modelId: context.checkModelId }, details };
    case "model.rate_limited":
      return { message: "models.check.error.rateLimited", details };
    case "model.quota_exceeded":
      return { message: "models.check.error.quotaExceeded", details };
    case "model.network":
      return { message: "models.check.error.network", params: { host: context.host }, details };
    case "model.timeout":
      return { message: "models.check.error.timeout", params: { host: context.host }, details };
    case "model.server_error":
      return { message: "models.check.error.serverError", details };
    case "model.invalid_request":
      return { message: "models.check.error.invalidRequest", details, detailsOpen: true };
    case "model.unavailable":
      return { message: "models.check.error.unavailable", details };
    default:
      return { message: "models.check.error.other", details, detailsOpen: true };
  }
}

/** How a check or list request was rejected (a classified failure is a result, not a rejection). */
export type RequestRejection =
  | { readonly kind: "disconnected" }
  | { readonly kind: "removed" }
  | { readonly kind: "error"; readonly notice: Notice };

/** The outcome of a rejected `modelProvider/check`, `model/check` or `modelProvider/listRemoteModels`. */
export function requestRejection(error: unknown): RequestRejection {
  const code = businessCode(error);
  if (code === CONNECTION_CLOSED) return { kind: "disconnected" };
  if (code === RPC.providerNotFound || code === RPC.modelNotFound) return { kind: "removed" };
  return { kind: "error", notice: { message: "models.check.failed", details: errorText(error) } };
}

/** How adding or saving a model failed. */
export type ModelFailure =
  | { readonly kind: "disconnected" }
  | { readonly kind: "field"; readonly field: "modelId" | "maxOutputTokens"; readonly message: MessageKey }
  | { readonly kind: "conflict" }
  | { readonly kind: "removed" }
  | { readonly kind: "providerRemoved" }
  | { readonly kind: "error"; readonly notice: Notice };

/** The outcome of a failed `model/create` or `model/update`. */
export function modelFailure(error: unknown, operation: "add" | "edit"): ModelFailure {
  switch (businessCode(error)) {
    case CONNECTION_CLOSED:
      return { kind: "disconnected" };
    case RPC.modelInvalidCapacity:
      return { kind: "field", field: "maxOutputTokens", message: "models.modelForm.error.outputTooLarge" };
    case RPC.modelDuplicate:
      return { kind: "field", field: "modelId", message: "models.modelForm.error.duplicate" };
    case RPC.modelConflict:
      return { kind: "conflict" };
    case RPC.modelNotFound:
      return { kind: "removed" };
    case RPC.modelProviderNotFound:
      return { kind: "providerRemoved" };
    default:
      return {
        kind: "error",
        notice: {
          message: operation === "add" ? "models.modelForm.addFailed" : "models.modelForm.saveFailed",
          details: errorText(error),
        },
      };
  }
}

/** How a removal ended: `null` is success, and so is "it was gone already". */
export type RemoveOutcome = Notice | "disconnected" | null;

/** The outcome of a failed `model/delete`. */
export function removeModelOutcome(error: unknown): RemoveOutcome {
  const code = businessCode(error);
  if (code === RPC.modelNotFound) return null;
  if (code === CONNECTION_CLOSED) return "disconnected";
  return { message: "models.removeModel.failed", details: errorText(error) };
}

/** The outcome of a failed `modelProvider/delete`. */
export function removeProviderOutcome(error: unknown): RemoveOutcome {
  const code = businessCode(error);
  if (code === RPC.providerNotFound) return null;
  if (code === CONNECTION_CLOSED) return "disconnected";
  return { message: "models.removeProvider.failed", details: errorText(error) };
}

/** How one `model/create` of a batch ended. */
export type BatchItemOutcome = "added" | "providerRemoved" | "disconnected" | { readonly failed: string };

/** The outcome of one failed `model/create` of a batch. A duplicate was added elsewhere: that is success. */
export function batchItemOutcome(error: unknown): BatchItemOutcome {
  const code = businessCode(error);
  if (code === RPC.modelDuplicate) return "added";
  if (code === RPC.modelProviderNotFound) return "providerRemoved";
  if (code === CONNECTION_CLOSED) return "disconnected";
  return { failed: errorText(error) };
}
