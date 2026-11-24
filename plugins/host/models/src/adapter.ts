// What an adapter is: the interface a provider plugin implements, and the registry by protocol.

import type { JsonObject, ModelProviderId } from "@sokami/contracts";
import type {
  Model,
  ModelInputKind,
  ModelProtocol,
  ModelRequest,
  ModelStreamEvent,
  SupportedReasoningLevel,
} from "./protocol.ts";

/** Where and how to reach a provider, with the key already decrypted. */
export interface AdapterEndpoint {
  /** `null` for a draft that is not saved. */
  providerId: ModelProviderId | null;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string | undefined;
  headers: Record<string, string>;
  compat: JsonObject | null;
}

/** One model request as an adapter receives it. */
export interface AdapterCall {
  endpoint: AdapterEndpoint;
  model: Pick<Model, "modelId" | "contextWindow" | "maxOutputTokens" | "reasoningLevels" | "input">;
  request: Omit<ModelRequest, "modelId">;
}

/** A model as a provider's list reports it. */
export interface AdapterRemoteModel {
  modelId: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

/** The capacity of a model when the caller did not give it. */
export interface ModelDefaults {
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: SupportedReasoningLevel[];
  input: ModelInputKind[];
}

/** An implementation of one or more protocols. */
export interface ModelAdapter {
  /** Written into `AssistantOutput.replay.adapter`. */
  id: string;
  protocols: readonly ModelProtocol[];
  /** Always ends with exactly one `end`, never throws, ends as `interrupted` when `signal` aborts. */
  stream(call: AdapterCall, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  /** Rejects with a `SokamiError` whose code is a `ModelErrorCode`, or with `signal.reason` when aborted. */
  listRemoteModels(endpoint: AdapterEndpoint, signal: AbortSignal): Promise<AdapterRemoteModel[]>;
  /** Synchronous, offline, never fails: the catalogue's values, or conservative defaults. */
  describeModel(endpoint: Pick<AdapterEndpoint, "protocol" | "baseUrl">, modelId: string): ModelDefaults;
}

/** The adapters by protocol. One protocol has one adapter. */
export interface AdapterRegistry {
  /** Registers the adapter for all its protocols and returns the undo. Throws when a protocol is taken. */
  register(adapter: ModelAdapter): () => void;
  get(protocol: ModelProtocol): ModelAdapter | undefined;
}

/** Creates an empty registry. */
export function createAdapterRegistry(): AdapterRegistry {
  const adapters = new Map<ModelProtocol, ModelAdapter>();
  return {
    register(adapter) {
      for (const protocol of adapter.protocols) {
        const taken = adapters.get(protocol);
        if (taken !== undefined) {
          throw new Error(`protocol "${protocol}" already has the adapter "${taken.id}"`);
        }
      }
      for (const protocol of adapter.protocols) adapters.set(protocol, adapter);
      return () => {
        for (const protocol of adapter.protocols) {
          if (adapters.get(protocol) === adapter) adapters.delete(protocol);
        }
      };
    },
    get: (protocol) => adapters.get(protocol),
  };
}
