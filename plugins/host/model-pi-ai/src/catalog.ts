// pi-ai's built-in model catalogue as this adapter uses it: which entry stands for a model, and what it lends.

import { getSupportedThinkingLevels, type Model as PiModel } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { JsonObject } from "@sokami/contracts";
import type { ModelDefaults } from "@sokami/host-models";
import { ConservativeModelDefaults, type ModelProtocol } from "@sokami/host-models/protocol";

/** A catalogue entry of one of the three protocols. */
export type CatalogEntry = PiModel<ModelProtocol>;

/** The entry that stands for a model, and whether its provider is the one being talked to. */
export interface CatalogMatch {
  entry: CatalogEntry;
  /** `host`: the entry's base URL has the provider's host. `name`: only the protocol and the model name agree. */
  kind: "host" | "name";
}

/** Looks up the entry for a protocol, a base URL and an upstream model name. */
export type FindCatalogEntry = (protocol: ModelProtocol, baseUrl: string, modelId: string) => CatalogMatch | undefined;

/**
 * `compat` keys that describe the model itself and hold whatever provider serves it. Taken from an entry even
 * when only its name matches. A test checks the installed catalogue for entries that disagree on them.
 */
export const MODEL_INTRINSIC_COMPAT_KEYS: readonly string[] = ["forceAdaptiveThinking"];

/** Never taken from the catalogue: it lets the service answer with another model. */
export const FALLBACK_COMPAT_KEY = "allowedFallbackModels";

const PROTOCOLS: ReadonlySet<string> = new Set<ModelProtocol>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
]);

function isCatalogEntry(model: PiModel<string>): model is CatalogEntry {
  return PROTOCOLS.has(model.api);
}

/** The lowercased host of a URL, or `undefined` when it does not parse. */
function hostOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).host.toLowerCase() : undefined;
}

/** Every entry of the three protocols by protocol and model name, in the order of `getBuiltinProviders()`. */
export function readCatalog(): Map<string, CatalogEntry[]> {
  const table = new Map<string, CatalogEntry[]>();
  for (const provider of getBuiltinProviders()) {
    for (const model of getBuiltinModels(provider)) {
      if (!isCatalogEntry(model)) continue;
      const key = `${model.api}\n${model.id}`;
      const entries = table.get(key);
      if (entries === undefined) table.set(key, [model]);
      else entries.push(model);
    }
  }
  return table;
}

/** Makes the lookup over a table: an entry on the provider's host first, else the first of the same name. */
export function createCatalogLookup(table: ReadonlyMap<string, readonly CatalogEntry[]>): FindCatalogEntry {
  return (protocol, baseUrl, modelId) => {
    const candidates = table.get(`${protocol}\n${modelId}`);
    const first = candidates?.[0];
    if (candidates === undefined || first === undefined) return undefined;
    const host = hostOf(baseUrl);
    const onHost = host === undefined ? undefined : candidates.find((entry) => hostOf(entry.baseUrl) === host);
    return onHost === undefined ? { entry: first, kind: "name" } : { entry: onHost, kind: "host" };
  };
}

function compatOf(entry: CatalogEntry): Record<string, unknown> {
  const compat: unknown = entry.compat;
  return typeof compat === "object" && compat !== null ? { ...compat } : {};
}

/**
 * The `compat` a match lends to a model description: all of it without the fallback models on a host match,
 * only the model-intrinsic keys on a name match, nothing without a match.
 */
export function baseCompat(match: CatalogMatch | undefined): Record<string, unknown> {
  if (match === undefined) return {};
  const compat = compatOf(match.entry);
  if (match.kind === "host") {
    delete compat[FALLBACK_COMPAT_KEY];
    return compat;
  }
  const intrinsic: Record<string, unknown> = {};
  for (const key of MODEL_INTRINSIC_COMPAT_KEYS) {
    if (key in compat) intrinsic[key] = compat[key];
  }
  return intrinsic;
}

/** The base `compat` with the provider's own on top, key by key at the first level. `undefined` when both are empty. */
export function mergeCompat(
  match: CatalogMatch | undefined,
  own: JsonObject | null,
): Record<string, unknown> | undefined {
  const merged = { ...baseCompat(match), ...own };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** The provider-native text of a thinking level, when a host match's entry gives one. */
export function nativeLevel(match: CatalogMatch | undefined, level: string): string | undefined {
  if (match?.kind !== "host") return undefined;
  const map: Record<string, string | null | undefined> = match.entry.thinkingLevelMap ?? {};
  const value = map[level];
  return typeof value === "string" ? value : undefined;
}

/** The capacity, thinking levels and input kinds of a model: the entry's, or conservative defaults. */
export function describeFromCatalog(match: CatalogMatch | undefined): ModelDefaults {
  if (match === undefined) {
    return {
      contextWindow: ConservativeModelDefaults.contextWindow,
      maxOutputTokens: ConservativeModelDefaults.maxOutputTokens,
      reasoningLevels: [...ConservativeModelDefaults.reasoningLevels],
      input: [...ConservativeModelDefaults.input],
    };
  }
  const { entry } = match;
  const reasoningLevels: ModelDefaults["reasoningLevels"] = [];
  for (const level of getSupportedThinkingLevels(entry)) {
    if (level !== "off") reasoningLevels.push(level);
  }
  const input: ModelDefaults["input"] = ["text"];
  if (entry.input.includes("image")) input.push("image");
  return {
    contextWindow: entry.contextWindow,
    // An entry is not bound by this project's rule that the output limit fits into the window.
    maxOutputTokens: Math.min(entry.maxTokens, entry.contextWindow),
    reasoningLevels,
    input,
  };
}
