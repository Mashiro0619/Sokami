// The "fetch from the service" dialog as plain data: search, selection, opt-in protocol matching, and batch add.

import type { ModelProviderId } from "@sokami/contracts";
import type { Model, ModelInput, ModelProtocol, RemoteModel } from "@sokami/host-models/protocol";
import { type BatchItemOutcome, batchItemOutcome } from "./errors.ts";

/** The words of a search: lower case, split at white space. */
export function searchWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
}

/** Whether every word is found in one of the texts. */
export function matchesWords(words: readonly string[], texts: readonly string[]): boolean {
  const lowered = texts.map((text) => text.toLowerCase());
  return words.every((word) => lowered.some((text) => text.includes(word)));
}

/** The models a search shows, in the order the service gave them. */
export function visibleRemote(models: readonly RemoteModel[], query: string): RemoteModel[] {
  const words = searchWords(query);
  return models.filter((model) => matchesWords(words, [model.modelId, model.name]));
}

/**
 * Infers a model's preferred native protocol from its bare name when the user opts into auto-matching.
 * Returns `null` when the model should inherit the provider's default protocol.
 */
export function suggestNativeProtocol(modelId: string): ModelProtocol | null {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf("/");
  const bare = (slash === -1 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
  if (/^claude(?:[-_.]|$)/.test(bare)) return "anthropic-messages";
  if (/^(?:gpt-5|o1|o3|o4|codex)(?:[-_.]|$)/.test(bare)) return "openai-responses";
  if (/^gemini(?:[-_.]|$)/.test(bare)) return "google-generative-ai";
  return null;
}

/** Resolved protocol assignment for one model from the remote list. */
export interface RemoteProtocolAssignment {
  /** Preferred default protocol to save (`null` to inherit provider). */
  readonly protocol: ModelProtocol | null;
  /** Supported protocols array to save (`null` to inherit provider). */
  readonly protocols: ModelProtocol[] | null;
  /** Compact protocol badges shown on the row (empty when simply inheriting provider's single default). */
  readonly badges: readonly ModelProtocol[];
}

/**
 * Resolves a remote model's wire protocol(s) in priority order:
 * 1. Authoritative gateway metadata (`model.protocols`, parsed from `supported_endpoint_types` / `owned_by`),
 *    which works even for completely custom model names.
 * 2. Optional name-based heuristic (`autoMatchProtocol`), used only when the gateway returned no protocol metadata.
 */
export function effectiveRemoteProtocols(
  model: Pick<RemoteModel, "modelId" | "protocols">,
  providerProtocol: ModelProtocol,
  autoMatchProtocol: boolean,
): RemoteProtocolAssignment {
  if (model.protocols !== undefined && model.protocols.length > 0) {
    const unique = [...new Set(model.protocols)];
    if (unique.length > 1) {
      const suggested = autoMatchProtocol ? suggestNativeProtocol(model.modelId) : null;
      const preferred =
        suggested !== null && unique.includes(suggested)
          ? suggested
          : unique.includes(providerProtocol)
            ? providerProtocol
            : (unique[0] ?? providerProtocol);
      const ordered = [preferred, ...unique.filter((item) => item !== preferred)];
      return { protocol: preferred, protocols: ordered, badges: ordered };
    }
    const only = unique[0];
    if (only !== undefined && only !== providerProtocol) {
      return { protocol: only, protocols: [only], badges: [only] };
    }
    return { protocol: null, protocols: null, badges: [] };
  }
  if (!autoMatchProtocol) return { protocol: null, protocols: null, badges: [] };
  const suggested = suggestNativeProtocol(model.modelId);
  if (suggested !== null && suggested !== providerProtocol) {
    return { protocol: suggested, protocols: [suggested], badges: [suggested] };
  }
  return { protocol: null, protocols: null, badges: [] };
}

/** Returns the explicit protocol override to save when auto-matching is enabled, or `null` to inherit provider default. */
export function effectiveRemoteProtocol(
  modelId: string,
  providerProtocol: ModelProtocol,
  autoMatchProtocol: boolean,
): ModelProtocol | null {
  return effectiveRemoteProtocols({ modelId }, providerProtocol, autoMatchProtocol).protocol;
}

/** Whether a model of the list is in the provider already, by the list or by an add of this dialog. */
export function isAdded(model: RemoteModel, added: readonly string[]): boolean {
  return model.added || added.includes(model.modelId);
}

/** The selection after "select all": the visible models that are not added yet join it. */
export function selectVisible(
  selected: readonly string[],
  visible: readonly RemoteModel[],
  added: readonly string[],
): string[] {
  const next = new Set(selected);
  for (const model of visible) if (!isAdded(model, added)) next.add(model.modelId);
  return [...next];
}

/** The selection after "select none": the visible models that are not added yet leave it. */
export function deselectVisible(
  selected: readonly string[],
  visible: readonly RemoteModel[],
  added: readonly string[],
): string[] {
  const gone = new Set(visible.filter((model) => !isAdded(model, added)).map((model) => model.modelId));
  return selected.filter((modelId) => !gone.has(modelId));
}

/** What the main button would add: the selected models that are not added yet, in the order of the list. */
export function pendingSelection(
  models: readonly RemoteModel[],
  selected: readonly string[],
  added: readonly string[],
): RemoteModel[] {
  return models.filter((model) => selected.includes(model.modelId) && !isAdded(model, added));
}

/** The params of `model/create` for a model of the list; the reasoning levels are left to the Host's catalogue. */
export function remoteInput(
  providerId: ModelProviderId,
  model: RemoteModel,
  assignment?: Pick<RemoteProtocolAssignment, "protocol" | "protocols"> | ModelProtocol | null,
): ModelInput {
  const protocol =
    assignment === undefined || assignment === null
      ? null
      : typeof assignment === "string"
        ? assignment
        : assignment.protocol;
  const protocols =
    assignment === undefined || assignment === null || typeof assignment === "string"
      ? protocol === null
        ? null
        : [protocol]
      : assignment.protocols;
  return {
    providerId,
    modelId: model.modelId,
    name: model.name,
    ...(protocol !== null ? { protocol } : {}),
    ...(protocols !== null ? { protocols } : {}),
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
  };
}

export interface BatchOptions {
  providerId: ModelProviderId;
  /** The models to add, in order. */
  models: readonly RemoteModel[];
  /** Optional protocol(s) per model from gateway metadata or native protocol auto-matching. */
  protocolsFor?: (
    model: RemoteModel,
  ) => Pick<RemoteProtocolAssignment, "protocol" | "protocols"> | ModelProtocol | null;
  createModel(input: ModelInput): Promise<Model>;
  /** Asked before every request: `true` after "stop". */
  stopped(): boolean;
  /** Called before each request, with the number of the model being added, from 1. */
  onProgress(index: number): void;
  /** Called after each request that was answered. */
  onItem(modelId: string, outcome: "added" | { readonly failed: string }): void;
}

/** How a batch ended: everything was tried, the user stopped it, or it could not go on. */
export type BatchEnd = "done" | "stopped" | "providerRemoved" | "disconnected";

/**
 * Adds the models one request at a time. A model that fails does not hold up the ones after it; a removed
 * provider and a lost connection end the batch.
 */
export async function runBatch(options: BatchOptions): Promise<BatchEnd> {
  let index = 0;
  for (const model of options.models) {
    if (options.stopped()) return "stopped";
    index += 1;
    options.onProgress(index);
    let outcome: BatchItemOutcome;
    try {
      await options.createModel(remoteInput(options.providerId, model, options.protocolsFor?.(model)));
      outcome = "added";
    } catch (error) {
      outcome = batchItemOutcome(error);
    }
    if (outcome === "providerRemoved" || outcome === "disconnected") return outcome;
    options.onItem(model.modelId, outcome);
  }
  return "done";
}
