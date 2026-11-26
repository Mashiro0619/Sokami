// What the three entries of the input area show, as plain data: the onboarding notice, the list, search and
// trigger of the model picker, the levels of the reasoning control, and the words of a failed switch.

import type { ModelProviderId } from "@sokami/contracts";
import type { Model, ModelProtocol, ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import { errorText, type Notice } from "./errors.ts";
import { resolveModelProtocols } from "./form.ts";
import { sortLevels } from "./format.ts";
import type { ModelsState } from "./model.ts";
import { matchesWords, searchWords } from "./remote.ts";
import type { ResolvedSelection } from "./selection.ts";

/** What the notice above the input area says; `null` is nothing: still loading, or there is a model. */
export type Onboarding =
  | null
  /** The configuration could not be read. `details` is the raw error. */
  | { readonly kind: "loadFailed"; readonly details: string | null }
  | { readonly kind: "noProvider" }
  /** There are providers, none with a model. `providerId` is the only provider, when there is just one. */
  | { readonly kind: "noModel"; readonly providerId: ModelProviderId | null };

/** The first case that holds, in the order of the README's table. */
export function onboarding(state: ModelsState, providers: readonly ModelProvider[]): Onboarding {
  if (state.status === "loading") return null;
  if (state.status === "error") {
    return { kind: "loadFailed", details: state.error === null ? null : errorText(state.error) };
  }
  const [first] = providers;
  if (first === undefined) return { kind: "noProvider" };
  if (providers.some((provider) => provider.models.length > 0)) return null;
  return { kind: "noModel", providerId: providers.length === 1 ? first.id : null };
}

/** One provider's models in the picker. */
export interface PickerGroup {
  readonly provider: ModelProvider;
  readonly models: readonly Model[];
}

/**
 * The list of the picker for a search: the providers in their order, each with the models that match, and no
 * provider without one. Every word has to be found in the model's name, its upstream id or the provider's name.
 */
export function pickerGroups(providers: readonly ModelProvider[], query: string): PickerGroup[] {
  const words = searchWords(query);
  const groups: PickerGroup[] = [];
  for (const provider of providers) {
    const models = provider.models.filter((model) => matchesWords(words, [model.name, model.modelId, provider.name]));
    if (models.length > 0) groups.push({ provider, models });
  }
  return groups;
}

/** The names the trigger of the picker writes for the chosen model. */
export interface TriggerNames {
  readonly model: string;
  readonly provider: string;
  /** A model of another provider has the same display name: the trigger adds the provider's. */
  readonly ambiguous: boolean;
}

/** The names of `model` among `providers`; the provider's name is empty when the mirror no longer has it. */
export function triggerNames(model: Model, providers: readonly ModelProvider[]): TriggerNames {
  const own = providers.find((provider) => provider.id === model.providerId);
  const ambiguous = providers.some(
    (provider) => provider.id !== model.providerId && provider.models.some((other) => other.name === model.name),
  );
  return { model: model.name, provider: own?.name ?? "", ambiguous };
}

/** The level a switch to `model` keeps: the recorded one when the model supports it, else `off`. */
export function levelFor(model: Model, recorded: ReasoningLevel): ReasoningLevel {
  return recorded === "off" || model.reasoningLevels.includes(recorded) ? recorded : "off";
}

/** The items of the reasoning menu: `off`, then what the model supports, lowest first. */
export function levelOptions(model: Model): ReasoningLevel[] {
  return ["off", ...sortLevels(model.reasoningLevels)];
}

/** The protocol a switch to `model` keeps: `null` for single-protocol models, else the recorded one when supported or the default. */
export function protocolFor(
  model: Model,
  providerProtocol: ModelProtocol,
  recorded: ModelProtocol | null,
): ModelProtocol | null {
  const { supported, defaultProtocol } = resolveModelProtocols(providerProtocol, model);
  if (supported.length <= 1) return null;
  return recorded !== null && supported.includes(recorded) ? recorded : defaultProtocol;
}

/** Whether the protocol control is drawn: the model supports 2+ protocols, or the record holds one it no longer supports. */
export function showsProtocol(selection: ResolvedSelection): boolean {
  if (selection.state === "protocol_unsupported") return true;
  if (selection.state === "none" || selection.state === "model_missing") return false;
  return selection.supportedProtocols.length > 1;
}

/** Whether the reasoning control is drawn: the model can reason, or the record holds a level it cannot use. */
export function showsReasoning(selection: ResolvedSelection): boolean {
  if (selection.state === "reasoning_unsupported") return true;
  return (
    (selection.state === "ok" || selection.state === "protocol_unsupported") &&
    selection.model.reasoningLevels.length > 0
  );
}

/** How `select()` failed: the connection ended, which the control shows by itself, or a sentence. */
export type SwitchFailure = { readonly kind: "disconnected" } | { readonly kind: "error"; readonly notice: Notice };

/** The outcome of a rejected `select()`, for the model picker, protocol control, or reasoning control. */
export function switchFailure(error: unknown, control: "model" | "protocol" | "reasoning"): SwitchFailure {
  const code = businessCode(error);
  if (code === CONNECTION_CLOSED) return { kind: "disconnected" };
  if (code === "session.not_found")
    return { kind: "error", notice: { message: "models.switch.sessionGone", details: null } };
  if (code === "model.not_found")
    return { kind: "error", notice: { message: "models.switch.modelGone", details: null } };
  return {
    kind: "error",
    notice: {
      message:
        control === "model"
          ? "models.switch.modelFailed"
          : control === "protocol"
            ? "models.switch.protocolFailed"
            : "models.switch.reasoningFailed",
      details: errorText(error),
    },
  };
}
