// The public types of the desktop plugin `models`: the client other desktop plugins use as ctx.models.

import type { ModelId, ModelProviderId } from "@sokami/contracts";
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
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ModelsState, ModelsStatus } from "./model.ts";
import type { ModelSelection, ResolvedSelection } from "./selection.ts";

/** A picker action carries only the setting the user chose. */
export type ModelChoice =
  | { kind: "model"; modelId: ModelId }
  | { kind: "protocol"; modelId: ModelId; protocol: ModelProtocol }
  | { kind: "reasoning"; modelId: ModelId; reasoning: ReasoningLevel };

/**
 * `ctx.models`: the mirror of the Host's model configuration and the operations on it. Write methods reject
 * with an `RpcError`; the mirror changes when a response or a notification arrives, never before.
 */
export interface ModelsClient {
  readonly status: ModelsStatus;
  /** The error of the failed read; only while `status` is `error`. */
  readonly error: RpcError | null;
  /** The providers, oldest first, each with its models. */
  providers(): readonly ModelProvider[];
  getProvider(id: ModelProviderId): ModelProvider | undefined;
  /** Every model: in the order of the providers, oldest first within one. */
  models(): readonly Model[];
  getModel(id: ModelId): Model | undefined;
  /** Reads the configuration again. Never rejects. */
  reload(): Promise<void>;
  readonly stateSource: Source<ModelsState>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  /** What a new session uses; `null` without any model. */
  defaultSelection(): ModelSelection | null;
  /**
   * The model and reasoning level of a place now, and whether they can be used. `none` also while `status` is
   * not `ready`: callers look at `status` first.
   */
  selectionFor(target: Target): ResolvedSelection;
  /** `selectionFor(target)` as a source; the same object for the same place, and for an unchanged result. */
  selectionSource(target: Target): Source<ResolvedSelection>;
  /**
   * Chooses the model and reasoning level of a place: `session/setModel` for a session, the two default
   * settings for a "new session" place. What a session is switched to also becomes the default of new
   * sessions; a failure of that write is logged, not thrown.
   */
  select(target: Target, selection: ModelSelection): Promise<void>;
  pick(target: Target, choice: ModelChoice): Promise<void>;
  createProvider(input: ModelProviderInput): Promise<ModelProvider>;
  /** On a conflict the mirror is current by the time this rejects. */
  updateProvider(id: ModelProviderId, revision: string, patch: ModelProviderPatch): Promise<ModelProvider>;
  deleteProvider(id: ModelProviderId): Promise<void>;
  /** A failed connection is a result, not a rejection. Aborting `signal` cancels the request and rejects. */
  checkProvider(draft: ModelProviderDraft, signal: AbortSignal): Promise<CheckResult>;
  /** Tests one saved model with a minimal request. A model failure is a result; aborting `signal` rejects. */
  checkModel(id: ModelId, signal: AbortSignal, protocol?: ModelProtocol): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal: AbortSignal): Promise<RemoteModelsResult>;
  revealApiKey(id: ModelProviderId): Promise<string | null>;
  createModel(input: ModelInput): Promise<Model>;
  updateModel(id: ModelId, revision: string, patch: ModelPatch): Promise<Model>;
  deleteModel(id: ModelId): Promise<void>;
  exportConfig(): Promise<ExportedModelsConfig>;
  importConfig(config: ExportedModelsConfig): Promise<ImportModelsResult>;
}
