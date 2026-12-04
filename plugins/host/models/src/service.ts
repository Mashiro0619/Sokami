// ModelService: ctx.models. Configuration, model requests and the adapter registry as one service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ModelId, ModelProviderId } from "@sokami/contracts";
import type { AdapterRegistry, ModelAdapter } from "./adapter.ts";
import { resolveEffectiveBaseUrl, resolveModelProtocols } from "./endpoint.ts";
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
  ModelRequest,
  ModelStreamEvent,
  RemoteModelsResult,
} from "./protocol.ts";
import type { ModelRequests } from "./requests.ts";
import type { ConfigStore } from "./store.ts";

/**
 * `ctx.models`. Methods that only read the database are synchronous; those that touch a credential file or the
 * network are asynchronous. Configuration methods fail with a `SokamiError`.
 */
export class ModelService extends Service {
  private readonly store: ConfigStore;
  private readonly requests: ModelRequests;
  private readonly adapters: AdapterRegistry;

  constructor(ctx: Context, store: ConfigStore, requests: ModelRequests, adapters: AdapterRegistry) {
    super(ctx, "models");
    this.store = store;
    this.requests = requests;
    this.adapters = adapters;
  }

  /** Every provider, oldest first, each with its models. No plaintext key. */
  listProviders(): ModelProvider[] {
    return this.store.listProviders();
  }

  /** The provider, or `undefined`. */
  getProvider(id: ModelProviderId): ModelProvider | undefined {
    return this.store.getProvider(id);
  }

  /** The model, or `undefined`. */
  getModel(id: ModelId): Model | undefined {
    return this.store.getModel(id);
  }

  /** Resolves the supported wire protocols and preferred default protocol for a model under its provider. */
  resolveProtocols(
    providerProtocol: ModelProtocol,
    model: Pick<Model, "protocol" | "protocols">,
  ): { supported: ModelProtocol[]; defaultProtocol: ModelProtocol } {
    return resolveModelProtocols(providerProtocol, model);
  }

  /** Resolves the effective protocol, base URL, and `fullUrl` flag for a model under its provider. */
  resolveEffectiveBaseUrl(
    provider: Pick<ModelProvider, "protocol" | "baseUrl" | "fullUrl">,
    model: Pick<Model, "protocol" | "protocols" | "baseUrl" | "fullUrl">,
    protocolOverride?: ModelProtocol,
  ): { protocol: ModelProtocol; baseUrl: string; fullUrl: boolean } {
    return resolveEffectiveBaseUrl(provider, model, protocolOverride);
  }

  /** Saves the key first, then the row. The new provider has no models. */
  createProvider(input: ModelProviderInput): Promise<ModelProvider> {
    return this.store.createProvider(input);
  }

  /** Applies the patch when `revision` is current. Updates and deletions of one provider run one at a time. */
  updateProvider(id: ModelProviderId, patch: ModelProviderPatch, revision: string): Promise<ModelProvider> {
    return this.store.updateProvider(id, patch, revision);
  }

  /** Deletes the credential, then the provider with its models. */
  deleteProvider(id: ModelProviderId): Promise<void> {
    return this.store.deleteProvider(id);
  }

  /** Adds a model; capacity fields left out come from the adapter's catalogue or conservative defaults. */
  createModel(input: ModelInput): Model {
    return this.store.createModel(input);
  }

  /** Applies the patch when `revision` is current. */
  updateModel(id: ModelId, patch: ModelPatch, revision: string): Model {
    return this.store.updateModel(id, patch, revision);
  }

  /** Deletes the model and clears `models.defaultModel` when it pointed at it. */
  deleteModel(id: ModelId): void {
    this.store.deleteModel(id);
  }

  /** Decrypts and returns a saved local API key on explicit user request, or `null` when none is saved. */
  revealApiKey(id: ModelProviderId): Promise<string | null> {
    return this.store.revealApiKey(id);
  }

  /** Exports all providers and models without any API key secrets. */
  exportConfig(): ExportedModelsConfig {
    return this.store.exportConfig();
  }

  /** Merges a zero-secret configuration export into the local store. */
  importConfig(config: ExportedModelsConfig): ImportModelsResult {
    return this.store.importConfig(config);
  }

  /** Sends one model request. Never throws; always ends with exactly one `end`. */
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    return this.requests.stream(request, signal);
  }

  /** Tries a provider connection via its model list endpoint. Rejects only for an unknown `providerId` or an abort. */
  check(draft: ModelProviderDraft, signal?: AbortSignal): Promise<CheckResult> {
    return this.requests.check(draft, signal);
  }

  /** Tests one saved model with a minimal completion request. Rejects only for an unknown `id` or an abort. */
  checkModel(id: ModelId, signal?: AbortSignal, protocol?: ModelProtocol): Promise<CheckResult> {
    return this.requests.checkModel(id, signal, protocol);
  }

  /** Asks the provider for its models. Writes nothing. */
  listRemoteModels(draft: ModelProviderDraft, signal?: AbortSignal): Promise<RemoteModelsResult> {
    return this.requests.listRemoteModels(draft, signal);
  }

  /**
   * Sends a single non-redirect-following HTTP request via the global outbound proxy (`models.proxy*`) when one
   * applies to `url`. Returns `null` when the target should be fetched directly (direct mode, no proxy, or `NO_PROXY`).
   */
  fetchViaGlobalProxy(url: string, init?: RequestInit): Promise<Response | null> {
    return this.requests.fetchViaGlobalProxy(url, init);
  }

  /** Registers an adapter for its protocols until the calling plugin unloads. Throws when a protocol is taken. */
  registerAdapter(adapter: ModelAdapter): () => void {
    const adapters = this.adapters;
    // `this.ctx` is the caller's context: the registration goes with the provider plugin.
    return this.ctx.effect(() => adapters.register(adapter));
  }
}
