// The "fetch from the service" dialog as plain data: search, selection and adding the selected models one by one.

import type { ModelProviderId } from "@sokami/contracts";
import type { Model, ModelInput, RemoteModel } from "@sokami/host-models/protocol";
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
export function remoteInput(providerId: ModelProviderId, model: RemoteModel): ModelInput {
  return {
    providerId,
    modelId: model.modelId,
    name: model.name,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
  };
}

export interface BatchOptions {
  providerId: ModelProviderId;
  /** The models to add, in order. */
  models: readonly RemoteModel[];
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
      await options.createModel(remoteInput(options.providerId, model));
      outcome = "added";
    } catch (error) {
      outcome = batchItemOutcome(error);
    }
    if (outcome === "providerRemoved" || outcome === "disconnected") return outcome;
    options.onItem(model.modelId, outcome);
  }
  return "done";
}
