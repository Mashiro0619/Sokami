// The selection of a place: which model and reasoning level it uses now, and whether they can be used.

import type { ModelId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { Model, ReasoningLevel } from "@sokami/host-models/protocol";
import { createStore, type Source, type Store } from "@sokami/store";

/** A model and a reasoning level: what a session, or the next new session, uses. */
export interface ModelSelection {
  modelId: ModelId;
  reasoning: ReasoningLevel;
}

/** What `selectionFor()` returns. */
export type ResolvedSelection =
  /** There is no model at all, or the configuration has not been read. */
  | { readonly state: "none" }
  | { readonly state: "ok"; readonly model: Model; readonly reasoning: ReasoningLevel }
  /** The model the session records is not in the mirror. */
  | { readonly state: "model_missing"; readonly reasoning: ReasoningLevel }
  /** The model does not support the level the session records. */
  | { readonly state: "reasoning_unsupported"; readonly model: Model; readonly reasoning: ReasoningLevel };

export interface ResolveInput {
  /** Whether the configuration has been read. */
  status: "loading" | "ready" | "error";
  getModel(id: ModelId): Model | undefined;
  /** What the session records; `undefined` for a "new session" place and for a session that is not in the list. */
  recorded: ModelSelection | undefined;
  /** `defaultSelection()`. */
  fallback: ModelSelection | null;
}

/** Works the selection of one place out. Nothing is chosen on the user's behalf: an unusable record stays unusable. */
export function resolveSelection({ status, getModel, recorded, fallback }: ResolveInput): ResolvedSelection {
  if (status !== "ready") return { state: "none" };
  if (recorded === undefined) {
    const model = fallback === null ? undefined : getModel(fallback.modelId);
    // The fallback names a model of the mirror with a level it supports.
    return fallback === null || model === undefined
      ? { state: "none" }
      : { state: "ok", model, reasoning: fallback.reasoning };
  }
  const { reasoning } = recorded;
  const model = getModel(recorded.modelId);
  if (model === undefined) return { state: "model_missing", reasoning };
  const supported = reasoning === "off" || model.reasoningLevels.includes(reasoning);
  return { state: supported ? "ok" : "reasoning_unsupported", model, reasoning };
}

function sameSelection(a: ResolvedSelection, b: ResolvedSelection): boolean {
  if (a.state !== b.state) return false;
  const model = (value: ResolvedSelection): Model | null => ("model" in value ? value.model : null);
  const reasoning = (value: ResolvedSelection): ReasoningLevel | null =>
    "reasoning" in value ? value.reasoning : null;
  return model(a) === model(b) && reasoning(a) === reasoning(b);
}

/** Sessions compare by id, "new session" places by project. */
function targetKey(target: Target): string {
  return target.kind === "session" ? target.sessionId : `new:${target.projectId ?? ""}`;
}

export interface Selections {
  /** The source of one place; the same object for the same place. */
  source(target: Target): Source<ResolvedSelection>;
  /** Works every handed-out source out again. A result that did not change keeps its object. */
  refresh(): void;
}

/** Creates the sources of `selectionSource()` over `resolve`, the `selectionFor()` of the model. */
export function createSelections(resolve: (target: Target) => ResolvedSelection): Selections {
  const sources = new Map<string, { target: Target; store: Store<ResolvedSelection> }>();
  return {
    source(target) {
      const key = targetKey(target);
      let entry = sources.get(key);
      if (entry === undefined) {
        entry = { target, store: createStore(resolve(target), { equal: sameSelection }) };
        sources.set(key, entry);
      }
      return entry.store;
    },
    refresh() {
      for (const { target, store } of sources.values()) store.set(resolve(target));
    },
  };
}
