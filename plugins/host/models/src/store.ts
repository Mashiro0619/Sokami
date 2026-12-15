// The configuration store: the provider and model tables, the credentials that go with providers, and every change to them.

import {
  type CredentialId,
  isId,
  isSokamiError,
  type JsonObject,
  type ModelId,
  type ModelProviderId,
  newId,
  redactText,
  SokamiError,
} from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import type { AdapterRegistry, ModelDefaults } from "./adapter.ts";
import { isValidEndpointUrl, resolveEffectiveBaseUrl } from "./endpoint.ts";
import {
  ConservativeModelDefaults,
  type ExportedModelsConfig,
  type ImportModelsResult,
  MODEL_PROTOCOLS,
  type Model,
  ModelConfigErrorCode,
  type ModelInput,
  type ModelPatch,
  type ModelProtocol,
  type ModelProvider,
  ModelProviderErrorCode,
  type ModelProviderInput,
  type ModelProviderPatch,
  type ProviderProxy,
} from "./protocol.ts";

/** A key shorter than this has no hint: its last four characters would give away most of it. */
export const KEY_HINT_MIN_LENGTH = 16;

/** The part of `ctx.credentials` the store uses, bound to this plugin. */
export interface CredentialAccess {
  set(id: CredentialId, secret: string): Promise<void>;
  get(id: CredentialId): Promise<string>;
  delete(id: CredentialId): Promise<void>;
}

export interface ConfigStoreOptions {
  storage: StorageService;
  credentials: CredentialAccess;
  adapters: AdapterRegistry;
  now(): number;
  /** Reads a process environment variable; defaults to `process.env`. */
  readEnv?: (name: string) => string | undefined;
  notifyProviderUpdated(provider: ModelProvider): void;
  notifyProviderRemoved(providerId: ModelProviderId): void;
  notifyModelUpdated(model: Model): void;
  notifyModelRemoved(modelId: ModelId, providerId: ModelProviderId): void;
  /** The setting `models.defaultModel`. */
  defaultModel(): ModelId | null;
  /** Sets `models.defaultModel` to `null`. Called outside any transaction. */
  clearDefaultModel(): void;
  warn(message: string, fields: JsonObject): void;
}

/** A provider with what the protocol does not carry. */
export interface ProviderRecord {
  provider: ModelProvider;
  credentialId: CredentialId | null;
}

/** What `ctx.models` and the configuration methods do. */
export interface ConfigStore {
  retryCredentialCleanup(): Promise<void>;
  listProviders(): ModelProvider[];
  getProvider(id: ModelProviderId): ModelProvider | undefined;
  /** The provider with its credential id, for requests. */
  getProviderRecord(id: ModelProviderId): ProviderRecord | undefined;
  getModel(id: ModelId): Model | undefined;
  createProvider(input: ModelProviderInput): Promise<ModelProvider>;
  updateProvider(id: ModelProviderId, patch: ModelProviderPatch, revision: string): Promise<ModelProvider>;
  deleteProvider(id: ModelProviderId): Promise<void>;
  createModel(input: ModelInput): Model;
  updateModel(id: ModelId, patch: ModelPatch, revision: string): Model;
  deleteModel(id: ModelId): void;
  /** Marks a stored credential as unreadable on this machine; emits `modelProvider/updated` when state changes. */
  markCredentialUnreadable(id: CredentialId): void;
  /** Clears a credential's unreadable mark; emits `modelProvider/updated` when state changes. */
  markCredentialReadable(id: CredentialId): void;
  /** Checks readability of all saved local credentials without exposing secrets. */
  probeCredentials(options?: { notify?: boolean }): Promise<void>;
  /** Decrypts and returns the saved local API key on explicit user demand, or `null` when none is saved. */
  revealApiKey(id: ModelProviderId): Promise<string | null>;
  /** Builds a zero-secret portable configuration snapshot of all providers and models. */
  exportConfig(): ExportedModelsConfig;
  /** Merges a zero-secret configuration snapshot into the local store without touching existing keys. */
  importConfig(config: ExportedModelsConfig): ImportModelsResult;
}

const jsonText = <T>(schema: z.ZodType<T>) =>
  z.string().transform((text, context): T => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      context.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      context.addIssue({ code: "custom", message: parsed.error.message });
      return z.NEVER;
    }
    return parsed.data;
  });

// JSON.parse gives JSON values: a record of them is a JsonObject.
const jsonObject = z.custom<JsonObject>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);

const DEFAULT_PROXY: ProviderProxy = { mode: "inherit" };

const protocolEnum = z.enum(MODEL_PROTOCOLS);
const authModeEnum = z.enum(["default", "bearer"]);
const cacheRetentionEnum = z.enum(["none", "short", "long"]);

const proxyObject: z.ZodType<ProviderProxy> = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("inherit") }),
  z.strictObject({ mode: z.literal("direct") }),
  z.strictObject({ mode: z.literal("custom"), url: z.string().min(1) }),
]);

// Rows come from the disk: checked once here, trusted afterwards.
const providerRow = z.object({
  id: z.custom<ModelProviderId>((value) => isId("mpr", value)),
  name: z.string(),
  protocol: protocolEnum,
  base_url: z.string(),
  full_url: z.number().int(),
  credential_id: z.custom<CredentialId>((value) => isId("crd", value)).nullable(),
  key_hint: z.string().nullable(),
  api_key_env: z.string().nullable(),
  auth_mode: authModeEnum,
  cache_retention: cacheRetentionEnum,
  headers_json: jsonText(z.record(z.string(), z.string())),
  compat_json: jsonText(jsonObject).nullable(),
  proxy_json: jsonText(proxyObject).nullable(),
  revision: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
type ProviderRow = z.output<typeof providerRow>;

const modelRow = z.object({
  id: z.custom<ModelId>((value) => isId("mdl", value)),
  provider_id: z.custom<ModelProviderId>((value) => isId("mpr", value)),
  model_id: z.string(),
  name: z.string(),
  protocol: protocolEnum.nullable(),
  protocols_json: jsonText(z.array(protocolEnum)).nullable(),
  base_url: z.string().nullable(),
  full_url: z.number().int(),
  context_window: z.number().int(),
  max_output_tokens: z.number().int(),
  reasoning_levels_json: jsonText(z.array(z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]))),
  reasoning_off_param: z.string().nullable(),
  input_json: jsonText(z.array(z.enum(["text", "image"]))),
  compat_json: jsonText(jsonObject).nullable(),
  auth_mode: authModeEnum.nullable(),
  cache_retention: cacheRetentionEnum.nullable(),
  revision: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

const PROVIDER_COLUMNS =
  "id, name, protocol, base_url, full_url, credential_id, key_hint, api_key_env, auth_mode, cache_retention, headers_json, compat_json, proxy_json, revision, created_at, updated_at";
const MODEL_COLUMNS =
  "id, provider_id, model_id, name, protocol, protocols_json, base_url, full_url, context_window, max_output_tokens, reasoning_levels_json, reasoning_off_param, input_json, compat_json, auth_mode, cache_retention, revision, created_at, updated_at";

function toProviderRow(raw: Record<string, unknown>): ProviderRow {
  const parsed = providerRow.safeParse(raw);
  if (!parsed.success) throw new Error(`models_provider has a malformed row: ${String(raw.id)}`);
  return parsed.data;
}

function normalizeModelProtocols(
  protocol: ModelProtocol | null,
  protocols: readonly ModelProtocol[] | null | undefined,
): { protocol: ModelProtocol | null; protocols: ModelProtocol[] | null } {
  if (protocols === undefined || protocols === null || protocols.length === 0) {
    return { protocol, protocols: null };
  }
  const unique = [...new Set(protocols)];
  const defaultProtocol = protocol !== null && unique.includes(protocol) ? protocol : (unique[0] ?? null);
  return { protocol: defaultProtocol, protocols: unique };
}

function toModel(raw: Record<string, unknown>): Model {
  const parsed = modelRow.safeParse(raw);
  if (!parsed.success) throw new Error(`models_model has a malformed row: ${String(raw.id)}`);
  const row = parsed.data;
  const normalized = normalizeModelProtocols(row.protocol, row.protocols_json);
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    name: row.name,
    protocol: normalized.protocol,
    protocols: normalized.protocols,
    baseUrl: row.base_url,
    fullUrl: row.base_url !== null && row.full_url !== 0,
    contextWindow: row.context_window,
    maxOutputTokens: row.max_output_tokens,
    reasoningLevels: row.reasoning_levels_json,
    reasoningOffParam: row.reasoning_off_param,
    input: row.input_json,
    compat: row.compat_json,
    authMode: row.auth_mode,
    cacheRetention: row.cache_retention,
    revision: String(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The hint shown for a saved key: its last four characters, or `null` for a short key. */
export function keyHint(key: string): string | null {
  return key.length >= KEY_HINT_MIN_LENGTH ? key.slice(-4) : null;
}

/**
 * Makes `maxOutputTokens` fit into `contextWindow` when at least one of them was filled in: the filled-in one
 * gives way. With both from the same source the output limit is lowered.
 */
export function settleCapacity(
  given: { contextWindow?: number | undefined; maxOutputTokens?: number | undefined },
  defaults: Pick<ModelDefaults, "contextWindow" | "maxOutputTokens">,
): { contextWindow: number; maxOutputTokens: number } {
  const contextWindow = given.contextWindow ?? defaults.contextWindow;
  const maxOutputTokens = given.maxOutputTokens ?? defaults.maxOutputTokens;
  if (maxOutputTokens <= contextWindow) return { contextWindow, maxOutputTokens };
  if (given.maxOutputTokens !== undefined && given.contextWindow === undefined) {
    return { contextWindow: maxOutputTokens, maxOutputTokens };
  }
  return { contextWindow, maxOutputTokens: contextWindow };
}

function providerNotFound(id: ModelProviderId): SokamiError {
  return new SokamiError(ModelProviderErrorCode.notFound, "the model provider does not exist", {
    details: { providerId: id },
  });
}

function modelNotFound(id: ModelId): SokamiError {
  return new SokamiError(ModelConfigErrorCode.notFound, "the model does not exist", { details: { modelId: id } });
}

function invalidCapacity(contextWindow: number, maxOutputTokens: number): SokamiError {
  return new SokamiError(ModelConfigErrorCode.invalidCapacity, "maxOutputTokens would exceed contextWindow", {
    details: { contextWindow, maxOutputTokens },
  });
}

function invalidUrlError(): SokamiError {
  return new SokamiError(
    "rpc.invalid_params",
    "baseUrl must be an http(s) URL without credentials or fragment (query requires fullUrl)",
  );
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isTransientPlatformError(error: unknown): boolean {
  return isSokamiError(error) && error.code === "platform.unavailable";
}

const SECRET_EXPORT_HEADER_NAME_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|cf-access-client-secret|x-auth-token|x-access-token|x-goog-api-key|x-amz-security-token)$|(?:^|[-_])(?:secret|token|password|passwd|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|credentials|cookie|auth|signature|pat)(?:[-_]|$)/i;

function sanitizeHeadersForExport(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    // F-P1-18: Omit sensitive/auth headers completely on export (never emit placeholders that trigger 401 on re-import).
    if (SECRET_EXPORT_HEADER_NAME_RE.test(key.trim())) continue;
    if (/^\s*(?:Bearer|Basic|Token)\s+\S+/i.test(value)) continue;
    if (redactText(value, { maxLength: Number.POSITIVE_INFINITY }) !== value) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeProxyForExport(proxy: ProviderProxy): ProviderProxy {
  if (proxy.mode !== "custom") return proxy;
  if (!URL.canParse(proxy.url)) return proxy;
  const parsed = new URL(proxy.url);
  if (parsed.username === "" && parsed.password === "") return proxy;
  parsed.username = "";
  parsed.password = "";
  const sanitized = parsed.toString();
  // Keep original lack of trailing slash when the URL had no explicit path.
  const withoutTrailingSlash =
    parsed.pathname === "/" && !proxy.url.endsWith("/") && sanitized.endsWith("/") ? sanitized.slice(0, -1) : sanitized;
  return { mode: "custom", url: withoutTrailingSlash };
}

function providerMergeKey(name: string, protocol: ModelProtocol, baseUrl: string, fullUrl: boolean): string {
  return `${name.trim()}\0${protocol}\0${baseUrl.trim().replace(/\/+$/, "")}\0${fullUrl ? "1" : "0"}`;
}

/** Compiles the statements and returns the store. The migrations have run. */
export function createConfigStore(options: ConfigStoreOptions): ConfigStore {
  const { storage, credentials, adapters, now, warn } = options;
  const readEnv = options.readEnv ?? ((name: string) => process.env[name]);
  const unreadableCredentials = new Set<CredentialId>();

  const markUnused = storage.prepare("INSERT INTO models_credential_cleanup (credential_id) VALUES (?)");
  const clearUnused = storage.prepare("DELETE FROM models_credential_cleanup WHERE credential_id = ?");
  const listUnused = storage.prepare("SELECT credential_id FROM models_credential_cleanup");
  const selectProviders = storage.prepare(`SELECT ${PROVIDER_COLUMNS} FROM models_provider ORDER BY created_at, id`);
  const selectProvider = storage.prepare(`SELECT ${PROVIDER_COLUMNS} FROM models_provider WHERE id = ?`);
  const selectProviderByCredential = storage.prepare(
    `SELECT ${PROVIDER_COLUMNS} FROM models_provider WHERE credential_id = ?`,
  );
  const insertProvider = storage.prepare(
    `INSERT INTO models_provider (${PROVIDER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const updateProviderRow = storage.prepare(
    "UPDATE models_provider SET name = ?, protocol = ?, base_url = ?, full_url = ?, credential_id = ?, key_hint = ?, api_key_env = ?, auth_mode = ?, cache_retention = ?, headers_json = ?, compat_json = ?, proxy_json = ?, revision = ?, updated_at = ? WHERE id = ?",
  );
  const deleteProviderRow = storage.prepare("DELETE FROM models_provider WHERE id = ?");
  const selectModels = storage.prepare(
    `SELECT ${MODEL_COLUMNS} FROM models_model WHERE provider_id = ? ORDER BY created_at, id`,
  );
  const selectModel = storage.prepare(`SELECT ${MODEL_COLUMNS} FROM models_model WHERE id = ?`);
  const selectModelByName = storage.prepare(
    `SELECT ${MODEL_COLUMNS} FROM models_model WHERE provider_id = ? AND model_id = ?`,
  );
  const insertModel = storage.prepare(
    `INSERT INTO models_model (${MODEL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const updateModelRow = storage.prepare(
    "UPDATE models_model SET model_id = ?, name = ?, protocol = ?, protocols_json = ?, base_url = ?, full_url = ?, context_window = ?, max_output_tokens = ?, reasoning_levels_json = ?, reasoning_off_param = ?, input_json = ?, compat_json = ?, auth_mode = ?, cache_retention = ?, revision = ?, updated_at = ? WHERE id = ?",
  );
  const deleteModelRow = storage.prepare("DELETE FROM models_model WHERE id = ?");

  /** The end of each provider's line of updates and deletions. */
  const queues = new Map<ModelProviderId, Promise<void>>();

  /** Runs `task` after the earlier updates and deletions of the same provider have ended. */
  function inTurn<T>(id: ModelProviderId, task: () => Promise<T>): Promise<T> {
    const result = (queues.get(id) ?? Promise.resolve()).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(id, tail);
    void tail.then(() => {
      if (queues.get(id) === tail) queues.delete(id);
    });
    return result;
  }

  function rowOf(id: ModelProviderId): ProviderRow | undefined {
    const raw = selectProvider.get(id);
    return raw === undefined ? undefined : toProviderRow(raw);
  }

  function modelsOf(id: ModelProviderId): Model[] {
    return selectModels.all(id).map(toModel);
  }

  function isEnvSet(envVar: string | null): boolean {
    if (envVar === null) return false;
    const val = readEnv(envVar);
    return val !== undefined && val.trim() !== "";
  }

  function toProvider(row: ProviderRow): ModelProvider {
    return {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      baseUrl: row.base_url,
      fullUrl: row.full_url !== 0,
      apiKey: {
        set: row.credential_id !== null,
        hint: row.key_hint,
        envVar: row.api_key_env,
        envSet: isEnvSet(row.api_key_env),
        unreadable: row.credential_id !== null && unreadableCredentials.has(row.credential_id),
      },
      authMode: row.auth_mode,
      cacheRetention: row.cache_retention,
      headers: row.headers_json,
      compat: row.compat_json,
      proxy: row.proxy_json ?? DEFAULT_PROXY,
      revision: String(row.revision),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      models: modelsOf(row.id),
    };
  }

  function getModel(id: ModelId): Model | undefined {
    const raw = selectModel.get(id);
    return raw === undefined ? undefined : toModel(raw);
  }

  /** The row when it exists at `revision`; throws `not_found` or `conflict` otherwise. */
  function checkedRow(id: ModelProviderId, revision: string): ProviderRow {
    const row = rowOf(id);
    if (row === undefined) throw providerNotFound(id);
    if (String(row.revision) !== revision) {
      throw new SokamiError(ModelProviderErrorCode.conflict, "the model provider was changed by someone else", {
        details: { revision: String(row.revision) },
      });
    }
    return row;
  }

  function normalizeProxy(proxy: ProviderProxy | undefined): ProviderProxy | null {
    if (proxy === undefined || proxy.mode === "inherit") return null;
    if (proxy.mode === "custom") return { mode: "custom", url: proxy.url.trim() };
    return { mode: "direct" };
  }

  function notifyForCredential(id: CredentialId): void {
    const raw = selectProviderByCredential.get(id);
    if (raw !== undefined) options.notifyProviderUpdated(toProvider(toProviderRow(raw)));
  }

  function setCredentialUnreadable(id: CredentialId, unreadable: boolean, notify: boolean): void {
    const changed = unreadable ? !unreadableCredentials.has(id) : unreadableCredentials.has(id);
    if (!changed) return;
    if (unreadable) unreadableCredentials.add(id);
    else unreadableCredentials.delete(id);
    if (notify) notifyForCredential(id);
  }

  function insertProviderRow(row: ProviderRow): void {
    insertProvider.run(
      row.id,
      row.name,
      row.protocol,
      row.base_url,
      row.full_url,
      row.credential_id,
      row.key_hint,
      row.api_key_env,
      row.auth_mode,
      row.cache_retention,
      JSON.stringify(row.headers_json),
      row.compat_json === null ? null : JSON.stringify(row.compat_json),
      row.proxy_json === null ? null : JSON.stringify(row.proxy_json),
      row.created_at,
      row.updated_at,
    );
  }

  function patchedProvider(
    row: ProviderRow,
    patch: ModelProviderPatch,
    key: { credentialId: CredentialId | null; hint: string | null },
  ): ProviderRow {
    const nextBaseUrl = patch.baseUrl === undefined ? row.base_url : patch.baseUrl.trim();
    const nextFullUrl = patch.fullUrl === undefined ? row.full_url : patch.fullUrl ? 1 : 0;
    if (!isValidEndpointUrl(nextBaseUrl, nextFullUrl !== 0)) throw invalidUrlError();
    return {
      ...row,
      name: patch.name === undefined ? row.name : patch.name.trim(),
      protocol: patch.protocol ?? row.protocol,
      base_url: nextBaseUrl,
      full_url: nextFullUrl,
      credential_id: key.credentialId,
      key_hint: key.hint,
      api_key_env: patch.apiKeyEnv === undefined ? row.api_key_env : normalizeOptionalString(patch.apiKeyEnv),
      auth_mode: patch.authMode ?? row.auth_mode,
      cache_retention: patch.cacheRetention ?? row.cache_retention,
      headers_json: patch.headers ?? row.headers_json,
      compat_json: patch.compat === undefined ? row.compat_json : patch.compat,
      proxy_json: patch.proxy === undefined ? row.proxy_json : normalizeProxy(patch.proxy),
      revision: row.revision + 1,
      updated_at: now(),
    };
  }

  function writeProvider(row: ProviderRow, next: ProviderRow): void {
    storage.transaction(() => {
      if (next.credential_id !== row.credential_id) {
        if (next.credential_id !== null) clearUnused.run(next.credential_id);
        if (row.credential_id !== null) markUnused.run(row.credential_id);
      }
      updateProviderRow.run(
        next.name,
        next.protocol,
        next.base_url,
        next.full_url,
        next.credential_id,
        next.key_hint,
        next.api_key_env,
        next.auth_mode,
        next.cache_retention,
        JSON.stringify(next.headers_json),
        next.compat_json === null ? null : JSON.stringify(next.compat_json),
        next.proxy_json === null ? null : JSON.stringify(next.proxy_json),
        next.revision,
        next.updated_at,
        next.id,
      );
    });
    if (row.credential_id !== null && row.credential_id !== next.credential_id) {
      unreadableCredentials.delete(row.credential_id);
    }
  }

  /** Deletes a credential that no row refers to. A failure leaves an unused ciphertext file behind. */
  async function dropCredential(id: CredentialId, message: string): Promise<void> {
    try {
      await credentials.delete(id);
      clearUnused.run(id);
    } catch (error) {
      warn(message, { credentialId: id, code: isSokamiError(error) ? error.code : "unknown" });
    }
  }

  function clearDefaultIfAmong(removed: readonly ModelId[]): void {
    const current = options.defaultModel();
    if (current !== null && removed.includes(current)) options.clearDefaultModel();
  }

  function insertModelRow(model: Model): void {
    insertModel.run(
      model.id,
      model.providerId,
      model.modelId,
      model.name,
      model.protocol,
      model.protocols === null ? null : JSON.stringify(model.protocols),
      model.baseUrl,
      model.fullUrl ? 1 : 0,
      model.contextWindow,
      model.maxOutputTokens,
      JSON.stringify(model.reasoningLevels),
      model.reasoningOffParam,
      JSON.stringify(model.input),
      model.compat === null ? null : JSON.stringify(model.compat),
      model.authMode,
      model.cacheRetention,
      model.createdAt,
      model.updatedAt,
    );
  }

  return {
    async retryCredentialCleanup() {
      for (const row of listUnused.all()) {
        if (!isId("crd", row.credential_id)) throw new Error("Invalid models_credential_cleanup.credential_id");
        await dropCredential(row.credential_id, "stale credential not deleted");
      }
    },
    listProviders() {
      return selectProviders.all().map((raw) => toProvider(toProviderRow(raw)));
    },

    getProvider(id) {
      const row = rowOf(id);
      return row === undefined ? undefined : toProvider(row);
    },

    getProviderRecord(id) {
      const row = rowOf(id);
      return row === undefined ? undefined : { provider: toProvider(row), credentialId: row.credential_id };
    },

    getModel,

    markCredentialUnreadable(id) {
      setCredentialUnreadable(id, true, true);
    },

    markCredentialReadable(id) {
      setCredentialUnreadable(id, false, true);
    },

    async probeCredentials(probeOptions) {
      const notify = probeOptions?.notify ?? false;
      const rows = selectProviders.all().map(toProviderRow);
      await Promise.all(
        rows.map(async (row) => {
          if (row.credential_id === null) return;
          try {
            await credentials.get(row.credential_id);
            setCredentialUnreadable(row.credential_id, false, notify);
          } catch (error) {
            if (!isTransientPlatformError(error)) {
              setCredentialUnreadable(row.credential_id, true, notify);
            }
          }
        }),
      );
    },

    async revealApiKey(id) {
      const row = rowOf(id);
      if (row === undefined) throw providerNotFound(id);
      if (row.credential_id === null) return null;
      try {
        const secret = await credentials.get(row.credential_id);
        setCredentialUnreadable(row.credential_id, false, true);
        return secret;
      } catch (error) {
        if (!isTransientPlatformError(error)) {
          setCredentialUnreadable(row.credential_id, true, true);
        }
        throw error;
      }
    },

    async createProvider(input) {
      const baseUrl = input.baseUrl.trim();
      const fullUrl = input.fullUrl ?? false;
      if (!isValidEndpointUrl(baseUrl, fullUrl)) throw invalidUrlError();
      const key = input.apiKey?.trim();
      const credentialId = key === undefined ? null : newId("crd");
      const time = now();
      const row: ProviderRow = {
        id: newId("mpr", time),
        name: input.name.trim(),
        protocol: input.protocol,
        base_url: baseUrl,
        full_url: fullUrl ? 1 : 0,
        credential_id: credentialId,
        key_hint: key === undefined ? null : keyHint(key),
        api_key_env: normalizeOptionalString(input.apiKeyEnv),
        auth_mode: input.authMode ?? "default",
        cache_retention: input.cacheRetention ?? "short",
        headers_json: input.headers ?? {},
        compat_json: input.compat ?? null,
        proxy_json: normalizeProxy(input.proxy),
        revision: 1,
        created_at: time,
        updated_at: time,
      };
      if (key !== undefined && credentialId !== null) {
        markUnused.run(credentialId);
        await credentials.set(credentialId, key);
      }
      try {
        storage.transaction(() => {
          insertProviderRow(row);
          if (credentialId !== null) clearUnused.run(credentialId);
        });
      } catch (error) {
        if (credentialId !== null) await dropCredential(credentialId, "unused credential not deleted");
        throw error;
      }
      const provider = toProvider(row);
      options.notifyProviderUpdated(provider);
      return provider;
    },

    updateProvider(id, patch, revision) {
      return inTurn(id, async () => {
        const row = checkedRow(id, revision);
        const secret = patch.apiKey?.trim();
        const key =
          patch.apiKey === undefined
            ? { credentialId: row.credential_id, hint: row.key_hint }
            : secret === undefined
              ? { credentialId: null, hint: null }
              : { credentialId: newId("crd"), hint: keyHint(secret) };
        const next = patchedProvider(row, patch, key);
        const staged = secret !== undefined && key.credentialId !== null ? key.credentialId : null;
        if (staged !== null && secret !== undefined) {
          markUnused.run(staged);
          await credentials.set(staged, secret);
        }
        try {
          writeProvider(row, next);
        } catch (error) {
          if (staged !== null) await dropCredential(staged, "unused credential not deleted");
          throw error;
        }
        const provider = toProvider(next);
        options.notifyProviderUpdated(provider);
        if (row.credential_id !== null && row.credential_id !== next.credential_id) {
          await dropCredential(row.credential_id, "stale credential not deleted");
        }
        return provider;
      });
    },

    deleteProvider(id) {
      return inTurn(id, async () => {
        const row = rowOf(id);
        if (row === undefined) throw providerNotFound(id);
        const removed = storage.transaction((): Model[] => {
          const models = modelsOf(id);
          deleteProviderRow.run(id);
          if (row.credential_id !== null) markUnused.run(row.credential_id);
          return models;
        });
        if (row.credential_id !== null) unreadableCredentials.delete(row.credential_id);
        for (const model of removed) options.notifyModelRemoved(model.id, id);
        options.notifyProviderRemoved(id);
        clearDefaultIfAmong(removed.map((model) => model.id));
        if (row.credential_id !== null) await dropCredential(row.credential_id, "stale credential not deleted");
      });
    },

    createModel(input) {
      const modelId = input.modelId.trim();
      const modelBaseUrl = normalizeOptionalString(input.baseUrl);
      const modelFullUrl = modelBaseUrl !== null && (input.fullUrl ?? false);
      if (modelBaseUrl !== null && !isValidEndpointUrl(modelBaseUrl, modelFullUrl)) {
        throw invalidUrlError();
      }
      if (
        input.contextWindow !== undefined &&
        input.maxOutputTokens !== undefined &&
        input.maxOutputTokens > input.contextWindow
      ) {
        throw invalidCapacity(input.contextWindow, input.maxOutputTokens);
      }
      const model = storage.transaction((): Model => {
        const provider = rowOf(input.providerId);
        if (provider === undefined) {
          throw new SokamiError(ModelConfigErrorCode.providerNotFound, "the model provider does not exist", {
            details: { providerId: input.providerId },
          });
        }
        const existing = selectModelByName.get(provider.id, modelId);
        if (existing !== undefined) {
          throw new SokamiError(ModelConfigErrorCode.duplicate, "the provider already has this model", {
            details: { modelId: toModel(existing).id },
          });
        }
        const normalizedProtocols = normalizeModelProtocols(input.protocol ?? null, input.protocols);
        const effective = resolveEffectiveBaseUrl(
          { protocol: provider.protocol, baseUrl: provider.base_url, fullUrl: provider.full_url !== 0 },
          {
            protocol: normalizedProtocols.protocol,
            protocols: normalizedProtocols.protocols,
            baseUrl: modelBaseUrl,
            fullUrl: modelFullUrl,
          },
        );
        const defaults =
          adapters
            .get(effective.protocol)
            ?.describeModel({ protocol: effective.protocol, baseUrl: effective.baseUrl }, modelId) ??
          ConservativeModelDefaults;
        const capacity = settleCapacity(input, defaults);
        const time = now();
        const created: Model = {
          id: newId("mdl", time),
          providerId: provider.id,
          modelId,
          name: input.name === undefined ? modelId : input.name.trim(),
          protocol: normalizedProtocols.protocol,
          protocols: normalizedProtocols.protocols,
          baseUrl: modelBaseUrl,
          fullUrl: modelFullUrl,
          contextWindow: capacity.contextWindow,
          maxOutputTokens: capacity.maxOutputTokens,
          reasoningLevels: input.reasoningLevels ?? [...defaults.reasoningLevels],
          reasoningOffParam:
            input.reasoningOffParam === undefined || input.reasoningOffParam === null
              ? null
              : input.reasoningOffParam.trim(),
          input: input.input ?? [...defaults.input],
          compat: input.compat ?? null,
          authMode: input.authMode ?? null,
          cacheRetention: input.cacheRetention ?? null,
          revision: "1",
          createdAt: time,
          updatedAt: time,
        };
        insertModelRow(created);
        return created;
      });
      options.notifyModelUpdated(model);
      return model;
    },

    updateModel(id, patch, revision) {
      const model = storage.transaction((): Model => {
        const current = getModel(id);
        if (current === undefined) throw modelNotFound(id);
        if (current.revision !== revision) {
          throw new SokamiError(ModelConfigErrorCode.conflict, "the model was changed by someone else", {
            details: { revision: current.revision },
          });
        }
        const modelId = patch.modelId === undefined ? current.modelId : patch.modelId.trim();
        if (modelId !== current.modelId) {
          const other = selectModelByName.get(current.providerId, modelId);
          if (other !== undefined) {
            throw new SokamiError(ModelConfigErrorCode.duplicate, "the provider already has this model", {
              details: { modelId: toModel(other).id },
            });
          }
        }
        const nextBaseUrl = patch.baseUrl === undefined ? current.baseUrl : normalizeOptionalString(patch.baseUrl);
        const nextFullUrl = nextBaseUrl === null ? false : (patch.fullUrl ?? current.fullUrl);
        if (nextBaseUrl !== null && !isValidEndpointUrl(nextBaseUrl, nextFullUrl)) {
          throw invalidUrlError();
        }
        const nextProtocolsRaw = patch.protocols === undefined ? current.protocols : patch.protocols;
        const nextProtocolRaw = patch.protocol === undefined ? current.protocol : patch.protocol;
        const normalizedProtocols = normalizeModelProtocols(nextProtocolRaw, nextProtocolsRaw);
        const next: Model = {
          ...current,
          modelId,
          name: patch.name === undefined ? current.name : patch.name.trim(),
          protocol: normalizedProtocols.protocol,
          protocols: normalizedProtocols.protocols,
          baseUrl: nextBaseUrl,
          fullUrl: nextFullUrl,
          contextWindow: patch.contextWindow ?? current.contextWindow,
          maxOutputTokens: patch.maxOutputTokens ?? current.maxOutputTokens,
          reasoningLevels: patch.reasoningLevels ?? current.reasoningLevels,
          reasoningOffParam:
            patch.reasoningOffParam === undefined
              ? current.reasoningOffParam
              : patch.reasoningOffParam === null
                ? null
                : patch.reasoningOffParam.trim(),
          input: patch.input ?? current.input,
          compat: patch.compat === undefined ? current.compat : patch.compat,
          authMode: patch.authMode === undefined ? current.authMode : patch.authMode,
          cacheRetention: patch.cacheRetention === undefined ? current.cacheRetention : patch.cacheRetention,
          revision: String(Number(current.revision) + 1),
          updatedAt: now(),
        };
        if (next.maxOutputTokens > next.contextWindow) {
          throw invalidCapacity(next.contextWindow, next.maxOutputTokens);
        }
        updateModelRow.run(
          next.modelId,
          next.name,
          next.protocol,
          next.protocols === null ? null : JSON.stringify(next.protocols),
          next.baseUrl,
          next.fullUrl ? 1 : 0,
          next.contextWindow,
          next.maxOutputTokens,
          JSON.stringify(next.reasoningLevels),
          next.reasoningOffParam,
          JSON.stringify(next.input),
          next.compat === null ? null : JSON.stringify(next.compat),
          next.authMode,
          next.cacheRetention,
          Number(next.revision),
          next.updatedAt,
          next.id,
        );
        return next;
      });
      options.notifyModelUpdated(model);
      return model;
    },

    deleteModel(id) {
      const removed = storage.transaction((): Model => {
        const current = getModel(id);
        if (current === undefined) throw modelNotFound(id);
        deleteModelRow.run(id);
        return current;
      });
      options.notifyModelRemoved(removed.id, removed.providerId);
      // After the commit and in a step of its own: `settings.set` notifies as soon as it has written.
      clearDefaultIfAmong([removed.id]);
    },

    exportConfig() {
      const providers = selectProviders.all().map((raw) => toProvider(toProviderRow(raw)));
      return {
        version: 1,
        providers: providers.map((provider) => ({
          name: provider.name,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          fullUrl: provider.fullUrl,
          apiKeyEnv: provider.apiKey.envVar,
          authMode: provider.authMode,
          cacheRetention: provider.cacheRetention,
          headers: sanitizeHeadersForExport(provider.headers),
          compat: provider.compat,
          proxy: sanitizeProxyForExport(provider.proxy),
          models: provider.models.map((model) => ({
            modelId: model.modelId,
            name: model.name,
            protocol: model.protocol,
            protocols: model.protocols === null ? null : [...model.protocols],
            baseUrl: model.baseUrl,
            fullUrl: model.fullUrl,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            reasoningLevels: [...model.reasoningLevels],
            reasoningOffParam: model.reasoningOffParam,
            input: [...model.input],
            compat: model.compat,
            authMode: model.authMode,
            cacheRetention: model.cacheRetention,
          })),
        })),
      };
    },

    importConfig(config) {
      const createdProviders: ModelProviderId[] = [];
      const addedModelsToExisting: Model[] = [];
      let importedProviders = 0;
      let importedModels = 0;
      let skippedModels = 0;
      let needsApiKeyCount = 0;

      storage.transaction(() => {
        const existingRows = selectProviders.all().map(toProviderRow);
        const byKey = new Map<string, ProviderRow>();
        for (const row of existingRows) {
          byKey.set(providerMergeKey(row.name, row.protocol, row.base_url, row.full_url !== 0), row);
        }

        for (const entry of config.providers) {
          const key = providerMergeKey(entry.name, entry.protocol, entry.baseUrl, entry.fullUrl);
          let target = byKey.get(key);
          const isNewProvider = target === undefined;
          if (target === undefined) {
            const time = now();
            const envVar = normalizeOptionalString(entry.apiKeyEnv);
            const row: ProviderRow = {
              id: newId("mpr", time),
              name: entry.name.trim(),
              protocol: entry.protocol,
              base_url: entry.baseUrl.trim(),
              full_url: entry.fullUrl ? 1 : 0,
              credential_id: null,
              key_hint: null,
              api_key_env: envVar,
              auth_mode: entry.authMode,
              cache_retention: entry.cacheRetention,
              headers_json: entry.headers,
              compat_json: entry.compat,
              proxy_json: normalizeProxy(entry.proxy),
              revision: 1,
              created_at: time,
              updated_at: time,
            };
            insertProviderRow(row);
            target = row;
            byKey.set(key, row);
            createdProviders.push(row.id);
            importedProviders += 1;
            if (!isEnvSet(envVar)) needsApiKeyCount += 1;
          }

          for (const modelEntry of entry.models) {
            const trimmedModelId = modelEntry.modelId.trim();
            if (selectModelByName.get(target.id, trimmedModelId) !== undefined) {
              skippedModels += 1;
              continue;
            }
            const time = now();
            const modelBaseUrl = normalizeOptionalString(modelEntry.baseUrl);
            const normalizedProtocols = normalizeModelProtocols(modelEntry.protocol, modelEntry.protocols);
            const created: Model = {
              id: newId("mdl", time),
              providerId: target.id,
              modelId: trimmedModelId,
              name: modelEntry.name.trim(),
              protocol: normalizedProtocols.protocol,
              protocols: normalizedProtocols.protocols,
              baseUrl: modelBaseUrl,
              fullUrl: modelBaseUrl !== null && modelEntry.fullUrl,
              contextWindow: modelEntry.contextWindow,
              maxOutputTokens: modelEntry.maxOutputTokens,
              reasoningLevels: [...modelEntry.reasoningLevels],
              reasoningOffParam: modelEntry.reasoningOffParam === null ? null : modelEntry.reasoningOffParam.trim(),
              input: [...modelEntry.input],
              compat: modelEntry.compat,
              authMode: modelEntry.authMode,
              cacheRetention: modelEntry.cacheRetention,
              revision: "1",
              createdAt: time,
              updatedAt: time,
            };
            insertModelRow(created);
            importedModels += 1;
            if (!isNewProvider) addedModelsToExisting.push(created);
          }
        }
      });

      for (const id of createdProviders) {
        const provider = rowOf(id);
        if (provider !== undefined) options.notifyProviderUpdated(toProvider(provider));
      }
      for (const model of addedModelsToExisting) {
        options.notifyModelUpdated(model);
      }

      return { importedProviders, importedModels, skippedModels, needsApiKeyCount };
    },
  };
}
