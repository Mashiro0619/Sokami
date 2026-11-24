// ModelsService: ctx.models. The client model of model configuration as a service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ModelId, ModelProviderId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type {
  CheckResult,
  Model,
  ModelInput,
  ModelPatch,
  ModelProvider,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
  RemoteModelsResult,
} from "@sokami/host-models/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ModelsModel, ModelsState, ModelsStatus } from "./model.ts";
import type { ModelSelection, ResolvedSelection } from "./selection.ts";
import type { ModelsClient } from "./types.ts";

/** `ctx.models`. */
export class ModelsService extends Service implements ModelsClient {
  readonly stateSource: Source<ModelsState>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  private readonly model: ModelsModel;

  constructor(ctx: Context, model: ModelsModel) {
    super(ctx, "models");
    this.model = model;
    this.stateSource = model.stateSource;
    this.providersSource = model.providersSource;
  }

  get status(): ModelsStatus {
    return this.model.stateSource.getSnapshot().status;
  }

  get error(): RpcError | null {
    return this.model.stateSource.getSnapshot().error;
  }

  providers(): readonly ModelProvider[] {
    return this.model.providers();
  }

  getProvider(id: ModelProviderId): ModelProvider | undefined {
    return this.model.getProvider(id);
  }

  models(): readonly Model[] {
    return this.model.models();
  }

  getModel(id: ModelId): Model | undefined {
    return this.model.getModel(id);
  }

  reload(): Promise<void> {
    return this.model.reload();
  }

  defaultSelection(): ModelSelection | null {
    return this.model.defaultSelection();
  }

  selectionFor(target: Target): ResolvedSelection {
    return this.model.selectionFor(target);
  }

  selectionSource(target: Target): Source<ResolvedSelection> {
    return this.model.selectionSource(target);
  }

  select(target: Target, selection: ModelSelection): Promise<void> {
    return this.model.select(target, selection);
  }

  createProvider(input: ModelProviderInput): Promise<ModelProvider> {
    return this.model.createProvider(input);
  }

  updateProvider(id: ModelProviderId, revision: string, patch: ModelProviderPatch): Promise<ModelProvider> {
    return this.model.updateProvider(id, revision, patch);
  }

  deleteProvider(id: ModelProviderId): Promise<void> {
    return this.model.deleteProvider(id);
  }

  checkProvider(draft: ModelProviderDraft, signal: AbortSignal): Promise<CheckResult> {
    return this.model.checkProvider(draft, signal);
  }

  listRemoteModels(draft: ModelProviderDraft, signal: AbortSignal): Promise<RemoteModelsResult> {
    return this.model.listRemoteModels(draft, signal);
  }

  createModel(input: ModelInput): Promise<Model> {
    return this.model.createModel(input);
  }

  updateModel(id: ModelId, revision: string, patch: ModelPatch): Promise<Model> {
    return this.model.updateModel(id, revision, patch);
  }

  deleteModel(id: ModelId): Promise<void> {
    return this.model.deleteModel(id);
  }
}
