// What an adapter is: the interface a provider plugin implements, and the registry by protocol.

import type { JsonObject, ModelProviderId } from "@sokami/contracts";
import type {
  AuthMode,
  CacheRetention,
  GlobalProxyMode,
  Model,
  ModelInputKind,
  ModelProtocol,
  ModelRequest,
  ModelStreamEvent,
  SupportedReasoningLevel,
} from "./protocol.ts";

/** Resolved proxy directive handed to a model adapter for one request. */
export interface EffectiveProxy {
  mode: GlobalProxyMode;
  /** Custom proxy URL when `mode === "custom"`. */
  url?: string;
  /** Comma/semicolon separated bypass list (`NO_PROXY`). */
  noProxy?: string;
}

/** Where and how to reach a provider, with the key already resolved. */
export interface AdapterEndpoint {
  /** `null` for a draft that is not saved. */
  providerId: ModelProviderId | null;
  protocol: ModelProtocol;
  baseUrl: string;
  /** When `true`, `baseUrl` is the exact request URL and the adapter must not append protocol paths. */
  fullUrl?: boolean;
  apiKey: string | undefined;
  /** Auth header mode; defaults to `"default"`. */
  authMode?: AuthMode;
  /** Prompt cache retention policy; defaults to `"short"`. */
  cacheRetention?: CacheRetention;
  headers: Record<string, string>;
  /** Provider-level compat object. */
  compat: JsonObject | null;
  /** Model-level compat override applied after protocol-isolating provider `compat`. */
  modelCompat?: JsonObject | null;
  /** Original provider protocol when a model overrode `protocol`, used to isolate cross-protocol `compat`. */
  providerProtocol?: ModelProtocol;
  proxy?: EffectiveProxy;
}

/** One model request as an adapter receives it. */
export interface AdapterCall {
  endpoint: AdapterEndpoint;
  model: Pick<Model, "modelId" | "contextWindow" | "maxOutputTokens" | "reasoningLevels" | "input"> & {
    reasoningOffParam?: string | null;
  };
  request: Omit<ModelRequest, "modelId" | "protocol">;
}

/** A model as a provider's list reports it. */
export interface AdapterRemoteModel {
  modelId: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  protocols?: ModelProtocol[];
  ownedBy?: string;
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
  /**
   * Optional probe fallback for providers whose `GET .../models` endpoint is absent (e.g. third-party
   * Anthropic-compatible gateways returning 404 on `/v1/models`). Rejects with `SokamiError` on failure.
   */
  probeConnection?(endpoint: AdapterEndpoint, signal: AbortSignal): Promise<void>;
  /**
   * Sends a single non-redirect-following HTTP request via the resolved outbound proxy when `proxy` applies
   * to `url`. Returns `null` when `url` should be fetched directly (direct mode, no proxy, or `NO_PROXY` bypass).
   */
  fetchViaProxy?(proxy: EffectiveProxy | undefined, url: string, init?: RequestInit): Promise<Response | null>;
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
