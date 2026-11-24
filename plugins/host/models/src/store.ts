// The configuration store: the two tables, the credentials that go with providers, and every change to them.

import {
  type CredentialId,
  isId,
  type JsonObject,
  type ModelId,
  type ModelProviderId,
  newId,
  SokamiError,
} from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import type { AdapterRegistry, ModelDefaults } from "./adapter.ts";
import {
  ConservativeModelDefaults,
  type Model,
  ModelConfigErrorCode,
  type ModelInput,
  type ModelPatch,
  type ModelProvider,
  ModelProviderErrorCode,
  type ModelProviderInput,
  type ModelProviderPatch,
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

// Rows come from the disk: checked once here, trusted afterwards.
const providerRow = z.object({
  id: z.custom<ModelProviderId>((value) => isId("mpr", value)),
  name: z.string(),
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  base_url: z.string(),
  credential_id: z.custom<CredentialId>((value) => isId("crd", value)).nullable(),
  key_hint: z.string().nullable(),
  headers_json: jsonText(z.record(z.string(), z.string())),
  compat_json: jsonText(jsonObject).nullable(),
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
  context_window: z.number().int(),
  max_output_tokens: z.number().int(),
  reasoning_levels_json: jsonText(z.array(z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]))),
  input_json: jsonText(z.array(z.enum(["text", "image"]))),
  revision: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

const PROVIDER_COLUMNS =
  "id, name, protocol, base_url, credential_id, key_hint, headers_json, compat_json, revision, created_at, updated_at";
const MODEL_COLUMNS =
  "id, provider_id, model_id, name, context_window, max_output_tokens, reasoning_levels_json, input_json, revision, created_at, updated_at";

function toProviderRow(raw: Record<string, unknown>): ProviderRow {
  const parsed = providerRow.safeParse(raw);
  if (!parsed.success) throw new Error(`models_provider has a malformed row: ${String(raw.id)}`);
  return parsed.data;
}

function toModel(raw: Record<string, unknown>): Model {
  const parsed = modelRow.safeParse(raw);
  if (!parsed.success) throw new Error(`models_model has a malformed row: ${String(raw.id)}`);
  const row = parsed.data;
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    name: row.name,
    contextWindow: row.context_window,
    maxOutputTokens: row.max_output_tokens,
    reasoningLevels: row.reasoning_levels_json,
    input: row.input_json,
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

/** Compiles the statements and returns the store. The migration has run. */
export function createConfigStore(options: ConfigStoreOptions): ConfigStore {
  const { storage, credentials, adapters, now, warn } = options;
  const selectProviders = storage.prepare(`SELECT ${PROVIDER_COLUMNS} FROM models_provider ORDER BY created_at, id`);
  const selectProvider = storage.prepare(`SELECT ${PROVIDER_COLUMNS} FROM models_provider WHERE id = ?`);
  const insertProvider = storage.prepare(
    `INSERT INTO models_provider (${PROVIDER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const updateProviderRow = storage.prepare(
    "UPDATE models_provider SET name = ?, protocol = ?, base_url = ?, credential_id = ?, key_hint = ?, headers_json = ?, compat_json = ?, revision = ?, updated_at = ? WHERE id = ?",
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
    `INSERT INTO models_model (${MODEL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const updateModelRow = storage.prepare(
    "UPDATE models_model SET model_id = ?, name = ?, context_window = ?, max_output_tokens = ?, reasoning_levels_json = ?, input_json = ?, revision = ?, updated_at = ? WHERE id = ?",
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

  function toProvider(row: ProviderRow): ModelProvider {
    return {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      baseUrl: row.base_url,
      apiKey: { set: row.credential_id !== null, hint: row.key_hint },
      headers: row.headers_json,
      compat: row.compat_json,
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

  /** Writes the patched row with the given key columns and notifies; one synchronous step. */
  function writeProvider(
    row: ProviderRow,
    patch: ModelProviderPatch,
    key: { credentialId: CredentialId | null; hint: string | null },
  ): ModelProvider {
    const next: ProviderRow = {
      ...row,
      name: patch.name === undefined ? row.name : patch.name.trim(),
      protocol: patch.protocol ?? row.protocol,
      base_url: patch.baseUrl === undefined ? row.base_url : patch.baseUrl.trim(),
      credential_id: key.credentialId,
      key_hint: key.hint,
      headers_json: patch.headers ?? row.headers_json,
      compat_json: patch.compat === undefined ? row.compat_json : patch.compat,
      revision: row.revision + 1,
      updated_at: now(),
    };
    storage.transaction(() => {
      updateProviderRow.run(
        next.name,
        next.protocol,
        next.base_url,
        next.credential_id,
        next.key_hint,
        JSON.stringify(next.headers_json),
        next.compat_json === null ? null : JSON.stringify(next.compat_json),
        next.revision,
        next.updated_at,
        next.id,
      );
    });
    const provider = toProvider(next);
    options.notifyProviderUpdated(provider);
    return provider;
  }

  /** Deletes a credential that no row refers to. A failure leaves an unused ciphertext file behind. */
  async function dropCredential(id: CredentialId, message: string): Promise<void> {
    try {
      await credentials.delete(id);
    } catch (error) {
      warn(message, { credentialId: id, code: error instanceof SokamiError ? error.code : "unknown" });
    }
  }

  function clearDefaultIfAmong(removed: readonly ModelId[]): void {
    const current = options.defaultModel();
    if (current !== null && removed.includes(current)) options.clearDefaultModel();
  }

  return {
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

    async createProvider(input) {
      const key = input.apiKey?.trim();
      const credentialId = key === undefined ? null : newId("crd");
      if (key !== undefined && credentialId !== null) await credentials.set(credentialId, key);
      const time = now();
      const row: ProviderRow = {
        id: newId("mpr", time),
        name: input.name.trim(),
        protocol: input.protocol,
        base_url: input.baseUrl.trim(),
        credential_id: credentialId,
        key_hint: key === undefined ? null : keyHint(key),
        headers_json: input.headers ?? {},
        compat_json: input.compat ?? null,
        revision: 1,
        created_at: time,
        updated_at: time,
      };
      try {
        storage.transaction(() => {
          insertProvider.run(
            row.id,
            row.name,
            row.protocol,
            row.base_url,
            row.credential_id,
            row.key_hint,
            JSON.stringify(row.headers_json),
            row.compat_json === null ? null : JSON.stringify(row.compat_json),
            row.created_at,
            row.updated_at,
          );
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
        if (patch.apiKey === undefined) {
          return writeProvider(row, patch, { credentialId: row.credential_id, hint: row.key_hint });
        }
        if (patch.apiKey === null) {
          if (row.credential_id !== null) await credentials.delete(row.credential_id);
          return writeProvider(row, patch, { credentialId: null, hint: null });
        }
        // A new id, not an overwrite: when the row cannot be written, the old key is still what it was.
        const key = patch.apiKey.trim();
        const credentialId = newId("crd");
        await credentials.set(credentialId, key);
        let provider: ModelProvider;
        try {
          provider = writeProvider(row, patch, { credentialId, hint: keyHint(key) });
        } catch (error) {
          await dropCredential(credentialId, "unused credential not deleted");
          throw error;
        }
        if (row.credential_id !== null) await dropCredential(row.credential_id, "stale credential not deleted");
        return provider;
      });
    },

    deleteProvider(id) {
      return inTurn(id, async () => {
        const row = rowOf(id);
        if (row === undefined) throw providerNotFound(id);
        if (row.credential_id !== null) await credentials.delete(row.credential_id);
        // Read inside the transaction: models added while the credential was being deleted are among them.
        const removed = storage.transaction((): Model[] => {
          const models = modelsOf(id);
          deleteProviderRow.run(id);
          return models;
        });
        for (const model of removed) options.notifyModelRemoved(model.id, id);
        options.notifyProviderRemoved(id);
        clearDefaultIfAmong(removed.map((model) => model.id));
      });
    },

    createModel(input) {
      const modelId = input.modelId.trim();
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
        const defaults =
          adapters
            .get(provider.protocol)
            ?.describeModel({ protocol: provider.protocol, baseUrl: provider.base_url }, modelId) ??
          ConservativeModelDefaults;
        const capacity = settleCapacity(input, defaults);
        const time = now();
        const created: Model = {
          id: newId("mdl", time),
          providerId: provider.id,
          modelId,
          name: input.name === undefined ? modelId : input.name.trim(),
          contextWindow: capacity.contextWindow,
          maxOutputTokens: capacity.maxOutputTokens,
          reasoningLevels: input.reasoningLevels ?? [...defaults.reasoningLevels],
          input: input.input ?? [...defaults.input],
          revision: "1",
          createdAt: time,
          updatedAt: time,
        };
        insertModel.run(
          created.id,
          created.providerId,
          created.modelId,
          created.name,
          created.contextWindow,
          created.maxOutputTokens,
          JSON.stringify(created.reasoningLevels),
          JSON.stringify(created.input),
          created.createdAt,
          created.updatedAt,
        );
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
        const next: Model = {
          ...current,
          modelId,
          name: patch.name === undefined ? current.name : patch.name.trim(),
          contextWindow: patch.contextWindow ?? current.contextWindow,
          maxOutputTokens: patch.maxOutputTokens ?? current.maxOutputTokens,
          reasoningLevels: patch.reasoningLevels ?? current.reasoningLevels,
          input: patch.input ?? current.input,
          revision: String(Number(current.revision) + 1),
          updatedAt: now(),
        };
        if (next.maxOutputTokens > next.contextWindow) {
          throw invalidCapacity(next.contextWindow, next.maxOutputTokens);
        }
        updateModelRow.run(
          next.modelId,
          next.name,
          next.contextWindow,
          next.maxOutputTokens,
          JSON.stringify(next.reasoningLevels),
          JSON.stringify(next.input),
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
  };
}
