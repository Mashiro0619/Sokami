// pi-ai's built-in model catalogue as this adapter uses it: which entry stands for a model, and what it lends.

import { getSupportedThinkingLevels, type Model as PiModel } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { JsonObject } from "@sokami/contracts";
import type { ModelDefaults } from "@sokami/host-models";
import { ConservativeModelDefaults, type ModelProtocol } from "@sokami/host-models/protocol";

/** A catalogue entry of one of the four protocols. */
export type CatalogEntry = PiModel<ModelProtocol>;

/** Any built-in pi-ai model entry, regardless of wire protocol (used for protocol-independent capacity specs). */
export type AnyCatalogEntry = PiModel<string>;

/** The entry that stands for a model, and whether its provider is the one being talked to. */
export interface CatalogMatch {
  entry: CatalogEntry;
  /** `host`: the entry's base URL has the provider's host. `name`: only the protocol and the model name agree. */
  kind: "host" | "name";
}

/** Looks up the entry for a protocol, a base URL and an upstream model name. */
export type FindCatalogEntry = (protocol: ModelProtocol, baseUrl: string, modelId: string) => CatalogMatch | undefined;

/** Looks up protocol-independent model capacity/capability specs for a model id (including gateway prefixes). */
export type FindModelSpec = (protocol: ModelProtocol, modelId: string) => AnyCatalogEntry | undefined;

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
  "google-generative-ai",
]);

/** Known `pi-ai` (and adapter-local) compat keys per protocol, used to strip incompatible provider keys on cross-protocol model overrides. */
const PROTOCOL_COMPAT_KEYS: Record<ModelProtocol, ReadonlySet<string>> = {
  "openai-completions": new Set([
    "supportsStore",
    "supportsDeveloperRole",
    "supportsReasoningEffort",
    "reasoningEffortMap",
    "supportsUsageInStreaming",
    "supportsFinishReason",
    "maxTokensField",
    "requiresToolResultName",
    "requiresAssistantAfterToolResult",
    "requiresNonNullAssistantContent",
    "requiresToolsWithToolHistory",
    "requiresThinkingAsText",
    "requiresReasoningContentOnAssistantMessages",
    "thinkingFormat",
    "chatTemplateKwargs",
    "chatTemplateArgs",
    "openRouterRouting",
    "vercelGatewayRouting",
    "zaiToolStream",
    "thinkingTokenBudgetField",
    "supportsThinkingTokenBudget",
    "supportsOpenAIGrammarTools",
    "supportsMidConvoSystemMessages",
    "supportsMidConvoToolAdditions",
    "supportsStrictMode",
    "cacheControlFormat",
    "sendSessionAffinityHeaders",
    "sessionAffinityFormat",
    "promptCacheKeyMode",
    "supportsLongCacheRetention",
    "vllmPriority",
  ]),
  "openai-responses": new Set([
    "supportsStore",
    "supportsDeveloperRole",
    "supportsMidConvoSystemMessages",
    "sessionAffinityFormat",
    "promptCacheKeyMode",
    "supportsLongCacheRetention",
    "supportsStrictMode",
    "supportsOpenAIGrammarTools",
    "supportsAdditionalTools",
    "supportsToolSearch",
    "supportsExplicitPromptCacheMode",
    "supportsMidConvoEffort",
    "supportsMaxOutputTokens",
    "sendSessionAffinityHeaders",
  ]),
  "anthropic-messages": new Set([
    "supportsEagerToolInputStreaming",
    "supportsLongCacheRetention",
    "sendSessionAffinityHeaders",
    "sessionAffinityFormat",
    "supportsCacheControlOnTools",
    "supportsTemperature",
    "forceAdaptiveThinking",
    "allowEmptySignature",
    "supportsStrictTools",
    "supportsMidConvoEffort",
    "supportsMidConvoSystemMessages",
    "supportsMidConvoToolChanges",
    "supportsMessageThreads",
    "sendMetadataUserId",
  ]),
  "google-generative-ai": new Set(),
};

const ALL_KNOWN_COMPAT_KEYS: ReadonlySet<string> = new Set(
  Object.values(PROTOCOL_COMPAT_KEYS).flatMap((keys) => [...keys]),
);

/** Official first-party providers preferred over third-party gateways on equal-capacity ties. */
const FIRST_PARTY_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "deepseek",
  "google",
  "xai",
  "mistral",
  "meta",
  "kimi-coding",
  "minimax-cn",
  "zai",
]);

const VARIANT_SUFFIX = /:(?:free|thinking|nitro|exacto|floor|beta|extended)$/i;

function isCatalogEntry(model: PiModel<string>): model is CatalogEntry {
  return PROTOCOLS.has(model.api);
}

/** The lowercased host of a URL, or `undefined` when it does not parse. */
export function hostOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).host.toLowerCase() : undefined;
}

/**
 * Normalizes a gateway model ID to its bare canonical model name: strips leading vendor path segments
 * (`openai/gpt-5.4` -> `gpt-5.4`, `accounts/fireworks/models/deepseek-r1` -> `deepseek-r1`) and trailing
 * gateway variant tags (`:free`, `:thinking`, etc.), and lowercases.
 */
export function bareModelId(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf("/");
  const withoutVendor = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return withoutVendor.replace(VARIANT_SUFFIX, "").toLowerCase();
}

/**
 * Official first-party models absent from the installed `@earendil-works/pi-ai` snapshot.
 * Only inserted when the built-in catalogue does not already define the same `(api, id)` pair.
 */
const SUPPLEMENTAL_CATALOG_ENTRIES: readonly CatalogEntry[] = [
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    reasoning: true,
    thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    },
  } as CatalogEntry,
  {
    id: "deepseek-reasoner",
    name: "DeepSeek Reasoner",
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 65536,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    },
  } as CatalogEntry,
];

/** Every entry of the four protocols by protocol and model name, in the order of `getBuiltinProviders()`. */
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
  for (const extra of SUPPLEMENTAL_CATALOG_ENTRIES) {
    const key = `${extra.api}\n${extra.id}`;
    if (!table.has(key)) {
      table.set(key, [extra]);
    }
  }
  return table;
}

/**
 * Picks the best capacity/capability spec among candidate entries for the same logical model:
 * larger context window wins (avoids stale gateway caps like 128k on 400k/1M models), then larger output limit,
 * then matching protocol, then official first-party provider.
 */
function pickBestSpec(
  candidates: readonly AnyCatalogEntry[],
  preferredProtocol: ModelProtocol,
): AnyCatalogEntry | undefined {
  let best: AnyCatalogEntry | undefined;
  for (const candidate of candidates) {
    if (best === undefined) {
      best = candidate;
      continue;
    }
    if (candidate.contextWindow !== best.contextWindow) {
      if (candidate.contextWindow > best.contextWindow) best = candidate;
      continue;
    }
    if (candidate.maxTokens !== best.maxTokens) {
      if (candidate.maxTokens > best.maxTokens) best = candidate;
      continue;
    }
    const candidateSameApi = candidate.api === preferredProtocol ? 1 : 0;
    const bestSameApi = best.api === preferredProtocol ? 1 : 0;
    if (candidateSameApi !== bestSameApi) {
      if (candidateSameApi > bestSameApi) best = candidate;
      continue;
    }
    const candidateOfficial = FIRST_PARTY_PROVIDERS.has(candidate.provider) ? 1 : 0;
    const bestOfficial = FIRST_PARTY_PROVIDERS.has(best.provider) ? 1 : 0;
    if (candidateOfficial > bestOfficial) best = candidate;
  }
  return best;
}

/** Builds a cross-protocol, vendor-prefix-tolerant spec lookup over all built-in pi-ai models. */
export function createModelSpecLookup(entries?: readonly AnyCatalogEntry[]): FindModelSpec {
  const exact = new Map<string, AnyCatalogEntry[]>();
  const bare = new Map<string, AnyCatalogEntry[]>();
  const add = (map: Map<string, AnyCatalogEntry[]>, key: string, item: AnyCatalogEntry): void => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [item]);
    else list.push(item);
  };
  const all = entries ?? [
    ...getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)),
    ...SUPPLEMENTAL_CATALOG_ENTRIES,
  ];
  for (const item of all) {
    add(exact, item.id.toLowerCase(), item);
    add(bare, bareModelId(item.id), item);
  }
  return (protocol, modelId) => {
    const exactKey = modelId.trim().toLowerCase();
    const byExact = exact.get(exactKey);
    if (byExact !== undefined && byExact.length > 0) return pickBestSpec(byExact, protocol);
    const bareKey = bareModelId(modelId);
    if (bareKey === "") return undefined;
    const byBare = bare.get(bareKey);
    return byBare === undefined || byBare.length === 0 ? undefined : pickBestSpec(byBare, protocol);
  };
}

/** Makes the lookup over a table: an entry on the provider's host first, else the first of the same name. */
export function createCatalogLookup(table: ReadonlyMap<string, readonly CatalogEntry[]>): FindCatalogEntry {
  const byBareProtocol = new Map<string, CatalogEntry[]>();
  for (const entries of table.values()) {
    for (const item of entries) {
      const key = `${item.api}\n${bareModelId(item.id)}`;
      const list = byBareProtocol.get(key);
      if (list === undefined) byBareProtocol.set(key, [item]);
      else list.push(item);
    }
  }
  return (protocol, baseUrl, modelId) => {
    const candidates = table.get(`${protocol}\n${modelId}`);
    if (candidates !== undefined && candidates[0] !== undefined) {
      const host = hostOf(baseUrl);
      const onHost = host === undefined ? undefined : candidates.find((entry) => hostOf(entry.baseUrl) === host);
      return onHost === undefined ? { entry: candidates[0], kind: "name" } : { entry: onHost, kind: "host" };
    }
    const bareCandidates = byBareProtocol.get(`${protocol}\n${bareModelId(modelId)}`);
    const firstBare = bareCandidates?.[0];
    return firstBare === undefined ? undefined : { entry: firstBare, kind: "name" };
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

/**
 * Strips known protocol-exclusive keys from a provider's `compat` object when a model overrides `protocol`
 * to a different wire protocol. Unknown/custom keys and same-protocol keys pass through unchanged.
 */
export function filterCompatForProtocol(
  providerCompat: JsonObject | null,
  targetProtocol: ModelProtocol | undefined,
  sourceProtocol: ModelProtocol | undefined,
): Record<string, unknown> {
  if (providerCompat === null) return {};
  if (targetProtocol === undefined || sourceProtocol === undefined || sourceProtocol === targetProtocol) {
    return { ...providerCompat };
  }
  const allowed = PROTOCOL_COMPAT_KEYS[targetProtocol];
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(providerCompat)) {
    if (ALL_KNOWN_COMPAT_KEYS.has(key) && !allowed.has(key)) continue;
    filtered[key] = value;
  }
  return filtered;
}

/**
 * Merges catalogue `compat`, protocol-isolated provider `compat`, and model-level `compat` override,
 * key by key at the first level. Returns `undefined` when empty.
 */
export function mergeCompat(
  match: CatalogMatch | undefined,
  own: JsonObject | null,
  options?: {
    targetProtocol?: ModelProtocol;
    sourceProtocol?: ModelProtocol;
    modelCompat?: JsonObject | null;
  },
): Record<string, unknown> | undefined {
  const providerCompat = filterCompatForProtocol(own, options?.targetProtocol, options?.sourceProtocol);
  const merged = { ...baseCompat(match), ...providerCompat, ...options?.modelCompat };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** The provider-native text of a thinking level, when a host match's entry gives one. */
export function nativeLevel(match: CatalogMatch | undefined, level: string): string | undefined {
  if (match?.kind !== "host") return undefined;
  const map: Record<string, string | null | undefined> = match.entry.thinkingLevelMap ?? {};
  const value = map[level];
  return typeof value === "string" ? value : undefined;
}

/** Converts a single built-in entry to Sokami `ModelDefaults`. */
export function describeEntry(entry: AnyCatalogEntry): ModelDefaults {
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
  return describeEntry(match.entry);
}
