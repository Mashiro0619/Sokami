// The client model of model configuration: the interface's mirror of the Host's providers and models. No React, no Cordis.

import type { MethodName, ModelId, ModelProviderId, ParamsOf, ResultOf, SessionId } from "@sokami/contracts";
import { SokamiError } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type {
  CheckResult,
  ExportedModelsConfig,
  ImportModelsResult,
  Model,
  ModelInput,
  ModelPatch,
  ModelProtocol,
  ModelProvider,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
  ReasoningLevel,
  RemoteModelsResult,
} from "@sokami/host-models/protocol";
// Type only: brings in `session/setModel`.
import type {} from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED, type RpcError, toRpcError } from "@sokami/rpc";
import { createStore, type Source } from "@sokami/store";
import { resolveModelProtocols } from "./form.ts";
import { levelFor, protocolFor } from "./picker.ts";
import { createSelections, type ModelSelection, type ResolvedSelection, resolveSelection } from "./selection.ts";
import type { ModelChoice } from "./types.ts";

/** Whether the configuration has been read. `ready` is never left again. */
export type ModelsStatus = "loading" | "ready" | "error";

export interface ModelsState {
  readonly status: ModelsStatus;
  /** The error of the failed read; only with `error`. */
  readonly error: RpcError | null;
}

export interface ModelsModelOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    options?: { signal?: AbortSignal },
  ): Promise<ResultOf<M>>;
  /** The setting `models.defaultModel`; `undefined` while it is not known. */
  defaultModel(): ModelId | null | undefined;
  /** The setting `models.defaultProtocol`; `undefined` while it is not known. */
  defaultProtocol?: () => ModelProtocol | null | undefined;
  /** The setting `models.defaultReasoning`; `undefined` while it is not known. */
  defaultReasoning(): ReasoningLevel | undefined;
  /** What the summary of a session records, from `ctx.sessions`; `undefined` when the session is not in the list. */
  sessionSelection(id: SessionId): ModelSelection | undefined;
  /** Optional predicate controlling whether switching an existing session's model also updates the global default. */
  shouldSaveDefaultForSession?(sessionId: SessionId): boolean;
  logWarn(message: string, fields: Record<string, unknown>): void;
  logError(message: string, fields: Record<string, unknown>): void;
}

/** The model. It changes only when a response or a notification arrives: nothing is optimistic. */
export interface ModelsModel {
  readonly providersSource: Source<readonly ModelProvider[]>;
  readonly stateSource: Source<ModelsState>;
  /** The providers, oldest first, each with its models. */
  providers(): readonly ModelProvider[];
  getProvider(id: ModelProviderId): ModelProvider | undefined;
  /** Every model: in the order of the providers, oldest first within one. */
  models(): readonly Model[];
  getModel(id: ModelId): Model | undefined;
  /** Reads the configuration. Catches its own failure: the promise never rejects. A call while one runs shares it. */
  reload(): Promise<void>;
  /** The read after a handshake: always a request of its own, and the only result used from then on. */
  readAfterConnect(): Promise<void>;
  /** What a new session uses; `null` without any model. */
  defaultSelection(): ModelSelection | null;
  /** The model and reasoning level of a place now, and whether they can be used. */
  selectionFor(target: Target): ResolvedSelection;
  /** `selectionFor(target)` as a source; the same object for the same place. */
  selectionSource(target: Target): Source<ResolvedSelection>;
  /** The default-selection settings or a session summary changed: the selection sources are worked out again. */
  selectionInputsChanged(): void;
  /**
   * Chooses the model and reasoning level of a place. A session: `session/setModel`, then the choice becomes
   * the default of new sessions; only the former can reject. A "new session" place: one atomic default selection,
   * and a failed write rejects.
   */
  select(target: Target, selection: ModelSelection): Promise<void>;
  pick(target: Target, choice: ModelChoice): Promise<void>;
  createProvider(input: ModelProviderInput): Promise<ModelProvider>;
  updateProvider(id: ModelProviderId, revision: string, patch: ModelProviderPatch): Promise<ModelProvider>;
  deleteProvider(id: ModelProviderId): Promise<void>;
  checkProvider(draft: ModelProviderDraft, signal: AbortSignal): Promise<CheckResult>;
  checkModel(id: ModelId, signal: AbortSignal, protocol?: ModelProtocol): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal: AbortSignal): Promise<RemoteModelsResult>;
  revealApiKey(id: ModelProviderId): Promise<string | null>;
  createModel(input: ModelInput): Promise<Model>;
  updateModel(id: ModelId, revision: string, patch: ModelPatch): Promise<Model>;
  deleteModel(id: ModelId): Promise<void>;
  exportConfig(): Promise<ExportedModelsConfig>;
  importConfig(config: ExportedModelsConfig): Promise<ImportModelsResult>;
  /** `modelProvider/updated`. */
  applyProviderUpdated(provider: ModelProvider): void;
  /** `modelProvider/removed`. */
  applyProviderRemoved(id: ModelProviderId): void;
  /** `model/updated`. */
  applyModelUpdated(model: Model): void;
  /** `model/removed`. */
  applyModelRemoved(providerId: ModelProviderId, id: ModelId): void;
  /** Aborts the checks and list requests under way. */
  dispose(): void;
}

const PROVIDER_CONFLICT = "model_provider.conflict";
const MODEL_CONFLICT = "model.conflict";

function byCreation<T extends { createdAt: number; id: string }>(a: T, b: T): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// Both come from the same serialiser, so equal content is equal text; a miss only costs one notification.
function sameModel(a: Model, b: Model): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** The models of `next`, sorted, with the objects of `known` kept where nothing changed. */
function mergeModels(known: readonly Model[], next: readonly Model[]): Model[] {
  const byId = new Map(known.map((model) => [model.id, model]));
  const merged = next
    .map((model) => {
      const existing = byId.get(model.id);
      return existing !== undefined && sameModel(existing, model) ? existing : model;
    })
    .sort(byCreation);
  return sameArray(known, merged) ? (known as Model[]) : merged;
}

/** `next` with everything of `known` kept that did not change; `known` itself when nothing did. */
function mergeProvider(known: ModelProvider | undefined, next: ModelProvider): ModelProvider {
  if (known === undefined) return { ...next, models: [...next.models].sort(byCreation) };
  const models = mergeModels(known.models, next.models);
  const { models: _a, ...knownRest } = known;
  const { models: _b, ...nextRest } = next;
  if (models === known.models && JSON.stringify(knownRest) === JSON.stringify(nextRest)) return known;
  return { ...next, models };
}

function detailRevision(error: RpcError): string | undefined {
  const revision = error.data?.details?.revision;
  return typeof revision === "string" ? revision : undefined;
}

/** Creates an empty mirror in the `loading` state. */
export function createModelsModel(options: ModelsModelOptions): ModelsModel {
  const { request } = options;
  const list = createStore<readonly ModelProvider[]>([]);
  const state = createStore<ModelsState>({ status: "loading", error: null });
  /** Counts reads: only the result of the latest one is used. */
  let reads = 0;
  let reading: Promise<void> | undefined;
  const aborts = new Set<AbortController>();
  let flat: { of: readonly ModelProvider[]; models: readonly Model[] } | undefined;

  const setState = (status: ModelsStatus, error: RpcError | null): void => {
    state.update((current) => (current.status === status && current.error === error ? current : { status, error }));
  };

  const upsertProvider = (provider: ModelProvider): void => {
    list.update((current) => {
      const index = current.findIndex((item) => item.id === provider.id);
      if (index === -1) return [...current, mergeProvider(undefined, provider)].sort(byCreation);
      const merged = mergeProvider(current[index], provider);
      if (merged === current[index]) return current;
      const next = [...current];
      next[index] = merged;
      return next.sort(byCreation);
    });
  };

  const dropProvider = (id: ModelProviderId): void => {
    list.update((current) =>
      current.some((item) => item.id === id) ? current.filter((item) => item.id !== id) : current,
    );
  };

  /** Changes the models of one provider; a provider the mirror does not have is left to the next read. */
  const changeModels = (providerId: ModelProviderId, change: (models: readonly Model[]) => readonly Model[]): void => {
    list.update((current) => {
      const index = current.findIndex((item) => item.id === providerId);
      const provider = current[index];
      if (provider === undefined) return current;
      const models = change(provider.models);
      if (models === provider.models) return current;
      const next = [...current];
      next[index] = { ...provider, models: [...models] };
      return next;
    });
  };

  const upsertModel = (model: Model): void => {
    changeModels(model.providerId, (models) => {
      const index = models.findIndex((item) => item.id === model.id);
      if (index === -1) return [...models, model].sort(byCreation);
      const existing = models[index];
      if (existing !== undefined && sameModel(existing, model)) return models;
      const next = [...models];
      next[index] = model;
      return next.sort(byCreation);
    });
  };

  const dropModel = (providerId: ModelProviderId, id: ModelId): void => {
    changeModels(providerId, (models) =>
      models.some((item) => item.id === id) ? models.filter((item) => item.id !== id) : models,
    );
  };

  const replaceAll = (providers: readonly ModelProvider[]): void => {
    list.update((current) => {
      const known = new Map(current.map((item) => [item.id, item]));
      const next = providers.map((provider) => mergeProvider(known.get(provider.id), provider)).sort(byCreation);
      return sameArray(current, next) ? current : next;
    });
  };

  async function read(): Promise<void> {
    reads += 1;
    const mine = reads;
    if (state.getSnapshot().status !== "ready") setState("loading", null);
    let providers: ModelProvider[];
    try {
      ({ providers } = await request("modelProvider/list", {}));
    } catch (thrown) {
      // An earlier read that arrives late is dropped, failed or not.
      if (mine !== reads) return;
      const error = toRpcError(thrown);
      // The connection ended: the next handshake reads again.
      if (businessCode(error) === CONNECTION_CLOSED) return;
      if (state.getSnapshot().status === "ready") {
        options.logWarn("model list load failed", { error: thrown });
        return;
      }
      options.logError("model list load failed", { error: thrown });
      setState("error", error);
      return;
    }
    if (mine !== reads) return;
    replaceAll(providers);
    setState("ready", null);
  }

  /** Starts a read of its own and makes it the one `reload()` shares. */
  function start(): Promise<void> {
    const run = read();
    reading = run;
    void run.then(() => {
      if (reading === run) reading = undefined;
    });
    return run;
  }

  /**
   * A conflict only carries the current revision. When the mirror already has it, the change that caused the
   * conflict has arrived; otherwise the mirror is read again before the caller gets the error.
   */
  async function settleConflict(thrown: unknown, code: string, mirrored: () => string | undefined): Promise<never> {
    if (businessCode(thrown) === code && thrown instanceof Error) {
      const current = detailRevision(toRpcError(thrown));
      if (current === undefined || mirrored() !== current) await start();
    }
    throw thrown;
  }

  /** Runs a request that `dispose()` must be able to abort, on top of the caller's own signal. */
  async function abortable<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const forward = (): void => controller.abort(signal.reason);
    if (signal.aborted) forward();
    else signal.addEventListener("abort", forward, { once: true });
    aborts.add(controller);
    try {
      return await run(controller.signal);
    } finally {
      aborts.delete(controller);
      signal.removeEventListener("abort", forward);
    }
  }

  const models = (): readonly Model[] => {
    const providers = list.getSnapshot();
    if (flat?.of !== providers) flat = { of: providers, models: providers.flatMap((provider) => provider.models) };
    return flat.models;
  };

  const getProvider = (id: ModelProviderId): ModelProvider | undefined =>
    list.getSnapshot().find((provider) => provider.id === id);
  const getModel = (id: ModelId): Model | undefined => models().find((model) => model.id === id);

  const defaultSelection = (): ModelSelection | null => {
    const all = models();
    const first = all[0];
    if (first === undefined) return null;
    const savedId = options.defaultModel();
    const model = (savedId == null ? undefined : all.find((item) => item.id === savedId)) ?? first;
    const providerProtocol = getProvider(model.providerId)?.protocol ?? "openai-completions";
    const { supported, defaultProtocol } = resolveModelProtocols(providerProtocol, model);
    const savedProtocol = options.defaultProtocol?.() ?? null;
    const protocol =
      supported.length > 1
        ? savedProtocol !== null && supported.includes(savedProtocol)
          ? savedProtocol
          : defaultProtocol
        : null;
    const saved = options.defaultReasoning() ?? "off";
    const supportedReasoning = saved === "off" || model.reasoningLevels.includes(saved);
    return {
      modelId: model.id,
      ...(protocol === null ? {} : { protocol }),
      reasoning: supportedReasoning ? saved : "off",
    };
  };

  const selectionFor = (target: Target): ResolvedSelection =>
    resolveSelection({
      status: state.getSnapshot().status,
      getModel,
      getProvider,
      // A session that is not in the list was just deleted: until the place moves on it counts as a new one.
      recorded: target.kind === "session" ? options.sessionSelection(target.sessionId) : undefined,
      fallback: defaultSelection(),
    });
  const selections = createSelections(selectionFor);

  const saveDefault = async ({ modelId, protocol, reasoning }: ModelSelection): Promise<void> => {
    const selected = protocol ?? null;
    if (
      options.defaultModel() === modelId &&
      (options.defaultProtocol?.() ?? null) === selected &&
      options.defaultReasoning() === reasoning
    )
      return;
    await request("model/setDefault", { modelId, protocol: selected, reasoning });
  };
  // The model's own stores live as long as it does: nothing to undo.
  list.subscribe(selections.refresh);
  state.subscribe(selections.refresh);

  return {
    providersSource: list,
    stateSource: state,
    providers: () => list.getSnapshot(),
    getProvider,
    models,
    getModel,
    reload: () => reading ?? start(),
    readAfterConnect: start,
    defaultSelection,
    selectionFor,
    selectionSource: selections.source,
    selectionInputsChanged: selections.refresh,

    async pick(target, choice) {
      const current = selectionFor(target);
      const model = getModel(choice.modelId);
      const provider = model && getProvider(model.providerId);
      if (!model || !provider || current.state === "none")
        throw new SokamiError("model.not_found", "The selected model is unavailable");
      if (choice.kind === "model") {
        if (current.state !== "model_missing" && current.model.id === model.id) return;
      } else {
        if (current.state === "model_missing" || current.model.id !== model.id)
          throw new SokamiError("model.conflict", "The current model changed");
        if (choice.kind === "reasoning" && choice.reasoning === current.reasoning) return;
        if (choice.kind === "protocol" && choice.protocol === current.protocol) return;
      }
      const carried =
        current.state === "model_missing" || current.supportedProtocols.length > 1 ? current.protocol : null;
      const protocol = choice.kind === "protocol" ? choice.protocol : protocolFor(model, provider.protocol, carried);
      const reasoning = choice.kind === "reasoning" ? choice.reasoning : levelFor(model, current.reasoning);
      await this.select(target, { modelId: model.id, protocol, reasoning });
    },

    async select(target, selection) {
      if (target.kind === "new") return saveDefault(selection);
      // The summary arrives with `session/updated`: the response is not used.
      await request("session/setModel", { sessionId: target.sessionId, ...selection });
      if (options.shouldSaveDefaultForSession !== undefined && !options.shouldSaveDefaultForSession(target.sessionId)) {
        return;
      }
      try {
        await saveDefault(selection);
      } catch (thrown) {
        // The switch itself succeeded. Not connected: nothing to tell.
        if (businessCode(thrown) !== CONNECTION_CLOSED) {
          options.logWarn("default selection save failed", { error: thrown });
        }
      }
    },

    async createProvider(input) {
      const { provider } = await request("modelProvider/create", input);
      upsertProvider(provider);
      return getProvider(provider.id) ?? provider;
    },

    async updateProvider(id, revision, patch) {
      let provider: ModelProvider;
      try {
        ({ provider } = await request("modelProvider/update", { providerId: id, revision, patch }));
      } catch (thrown) {
        return settleConflict(thrown, PROVIDER_CONFLICT, () => getProvider(id)?.revision);
      }
      upsertProvider(provider);
      return getProvider(provider.id) ?? provider;
    },

    async deleteProvider(id) {
      await request("modelProvider/delete", { providerId: id });
      dropProvider(id);
    },

    checkProvider: (draft, signal) =>
      abortable(signal, (inner) => request("modelProvider/check", draft, { signal: inner })),

    checkModel: (id, signal, protocol) =>
      abortable(signal, (inner) =>
        request("model/check", { modelId: id, ...(protocol === undefined ? {} : { protocol }) }, { signal: inner }),
      ),

    listRemoteModels: (draft, signal) =>
      abortable(signal, (inner) => request("modelProvider/listRemoteModels", draft, { signal: inner })),

    async revealApiKey(id) {
      const { apiKey } = await request("modelProvider/revealApiKey", { providerId: id });
      return apiKey;
    },

    async createModel(input) {
      const { model } = await request("model/create", input);
      upsertModel(model);
      return getModel(model.id) ?? model;
    },

    async updateModel(id, revision, patch) {
      let model: Model;
      try {
        ({ model } = await request("model/update", { modelId: id, revision, patch }));
      } catch (thrown) {
        return settleConflict(thrown, MODEL_CONFLICT, () => getModel(id)?.revision);
      }
      upsertModel(model);
      return getModel(model.id) ?? model;
    },

    async deleteModel(id) {
      const providerId = getModel(id)?.providerId;
      await request("model/delete", { modelId: id });
      if (providerId !== undefined) dropModel(providerId, id);
    },

    async exportConfig() {
      const { config } = await request("modelProvider/exportConfig", {});
      return config;
    },

    importConfig: (config) => request("modelProvider/importConfig", { config }),

    applyProviderUpdated: upsertProvider,
    applyProviderRemoved: dropProvider,
    applyModelUpdated: upsertModel,
    applyModelRemoved: dropModel,

    dispose() {
      for (const controller of [...aborts]) controller.abort(new Error("models plugin unloaded"));
      aborts.clear();
    },
  };
}
