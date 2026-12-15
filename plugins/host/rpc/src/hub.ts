// The hub behind ctx.rpc: GUI connections, the handshake, method dispatch, error conversion and topic subscriptions.

import { isSokamiError, type JsonObject, type JsonValue, PROTOCOL_VERSION, redact } from "@sokami/contracts";
import {
  type Connection,
  type ConnectionOptions,
  isRpcError,
  RPC_CODE,
  RpcError,
  type RpcErrorData,
} from "@sokami/rpc";
import { z } from "zod";
import { type InitializeParams, type InitializeResult, ProtocolErrorCode } from "./protocol.ts";

/** Identifies one GUI connection inside this Host process. Never stored, never sent to the GUI. */
export type ConnectionId = string & { readonly __brand: "ConnectionId" };

/** Trust boundary of a GUI connection: local IPC (`MessagePort`) vs authenticated remote WebSocket. */
export type ConnectionOrigin = "local" | "remote";

/** What a handler learns about the request it is serving. */
export interface RpcCall {
  /** The connection the request arrived on. */
  readonly connection: ConnectionId;
  /** Whether the request came from the local shell/daemon or a remote paired client. */
  readonly origin: ConnectionOrigin;
  /** Aborted when the peer cancels this request, and when the connection ends. */
  readonly signal: AbortSignal;
}

/** One `{ path, message }` entry of a `-32602` response. Never carries the field's value. */
export interface ParamIssue {
  path: string;
  message: string;
}

/** A registered method with its types erased: validates raw params, then hands back the bound handler call. */
export type MethodEntry = (
  params: unknown,
) => { ok: true; run(call: RpcCall): unknown } | { ok: false; issues: ParamIssue[] };

/** The part of `ctx.logger` the hub writes to. */
export interface HubLogger {
  info(message: string, fields?: object): void;
  warn(message: string, fields?: object): void;
  error(message: string, fields?: object): void;
}

/** What the hub needs from the plugin's link. */
export interface HubOptions {
  readonly appVersion: string;
  readonly started: Promise<readonly string[]>;
  readonly closing: AbortSignal;
  readonly logger: HubLogger;
  readonly onDisconnected?: (connection: ConnectionId, origin: ConnectionOrigin) => void;
  /** Optional hook notified around interactive foreground RPC execution so background Host jobs yield. */
  readonly onForegroundCall?: (method: string) => (() => void) | undefined;
  /** Maximum concurrent in-flight RPC requests per remote connection before rejecting with `protocol.overloaded` (F-P1-05). */
  readonly maxRemoteInFlight?: number;
}

/** Default per-connection inbound concurrency limit for remote clients so abusive pipelining cannot starve local desktop IPC. */
export const DEFAULT_MAX_REMOTE_INFLIGHT = 16;

const BACKGROUND_RPC_METHODS: ReadonlySet<string> = new Set([
  "search/rebuild",
  "memory/distillSession",
  "host/activity",
]);

interface Client {
  readonly id: ConnectionId;
  readonly origin: ConnectionOrigin;
  readonly connection: Connection;
  initialized: boolean;
  ended: boolean;
  readonly topics: Set<string>;
  readonly cursors: Map<string, { value: number; methods: ReadonlySet<string> }>;
  /** One controller per request being handled. */
  readonly controllers: Set<AbortController>;
}

const initializeSchema: z.ZodType<InitializeParams> = z.strictObject({
  protocolVersion: z.number().int().positive(),
  client: z.strictObject({ name: z.string().min(1).max(64), version: z.string().min(1).max(32) }),
});

/** Converts Zod issues into the `data.issues` of a `-32602` response. */
export function toParamIssues(error: z.ZodError): ParamIssue[] {
  return error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message }));
}

function protocolError(code: ProtocolErrorCode, message: string, details?: RpcErrorData["details"]): RpcError {
  return new RpcError(RPC_CODE.application, message, details === undefined ? { code } : { code, details });
}

/**
 * Redacts error details and brings them back to plain JSON: a member that is `undefined` is dropped, a number
 * that is not finite becomes `null`. Never throws, because it runs while an error is being answered; details
 * that cannot be serialized at all are `undefined`.
 */
function redactDetails(details: JsonObject): JsonObject | undefined {
  try {
    const plain: JsonValue = JSON.parse(JSON.stringify(redact(details)));
    return plain !== null && typeof plain === "object" && !Array.isArray(plain) ? plain : undefined;
  } catch {
    return undefined;
  }
}

/** Registration options controlling who may invoke an RPC method. */
export interface RegisterMethodOptions {
  /** Whether authenticated remote connections (`origin === "remote"`) may call this method. Defaults to `false`. */
  readonly allowRemote?: boolean;
}

interface RegisteredMethod {
  readonly entry: MethodEntry;
  readonly allowRemote: boolean;
}

/** Owns every GUI connection of the Host and everything registered against them. */
export class RpcHub {
  private readonly options: HubOptions;
  private readonly methods = new Map<string, RegisteredMethod>();
  /** In the order the connections were established: notifications go out in this order. */
  private readonly clients = new Map<ConnectionId, Client>();
  private nextId = 1;
  private closed = false;

  constructor(options: HubOptions) {
    this.options = options;
  }

  /** Registers a method and returns the function that removes it. Throws when the name is taken. */
  register(name: string, entry: MethodEntry, options?: RegisterMethodOptions): () => void {
    if (name === "initialize" || this.methods.has(name)) {
      throw new Error(`RPC method "${name}" is already registered`);
    }
    // External plugin methods (`ext/*`) are strictly local-only and cannot opt into remote exposure.
    if (name.startsWith("ext/") && options?.allowRemote === true) {
      throw new Error(`External RPC method "${name}" cannot set allowRemote: true`);
    }
    const record: RegisteredMethod = { entry, allowRemote: !name.startsWith("ext/") && options?.allowRemote === true };
    this.methods.set(name, record);
    return () => {
      if (this.methods.get(name) === record) this.methods.delete(name);
    };
  }

  /** Takes over a new GUI connection: `open` creates it with the hub's handlers. */
  attach(open: (options: ConnectionOptions) => Connection, origin: ConnectionOrigin = "local"): ConnectionId {
    const id = `con_${this.nextId}` as ConnectionId;
    this.nextId += 1;
    // The handlers only run once messages arrive, after `client` is assigned.
    let client: Client | undefined;
    const connection = open({
      onRequest: (method, params, signal) => {
        if (client === undefined) throw new RpcError(RPC_CODE.internalError, "Internal error");
        return this.handle(client, method, params, signal);
      },
      onNotification: (method) => {
        this.options.logger.warn("unexpected notification", { connection: id, method });
      },
    });
    if (this.closed || (origin === "remote" && this.options.closing.aborted)) {
      connection.close();
      return id;
    }
    const created: Client = {
      id,
      origin,
      connection,
      initialized: false,
      ended: false,
      topics: new Set(),
      cursors: new Map(),
      controllers: new Set(),
    };
    client = created;
    this.clients.set(id, created);
    void connection.closed.then(() => {
      created.ended = true;
      for (const controller of created.controllers) controller.abort();
      created.controllers.clear();
      created.topics.clear();
      created.cursors.clear();
      this.clients.delete(id);
      this.options.onDisconnected?.(id, origin);
      this.options.logger.info("client disconnected", { connection: id, origin });
    });
    return id;
  }

  /** Sends a notification to every connection that completed the handshake. */
  notify(name: string, payload: unknown, filterOrigin?: ConnectionOrigin): void {
    for (const client of this.clients.values()) {
      if (client.initialized && (filterOrigin === undefined || client.origin === filterOrigin)) {
        client.connection.notify(name, payload);
      }
    }
  }

  /** Sends a notification to the connections subscribed to `topic`. */
  notifyTopic(topic: string, name: string, payload: unknown): void {
    for (const client of this.clients.values()) {
      if (!client.topics.has(topic)) continue;
      const cursor = client.cursors.get(topic);
      if (cursor?.methods.has(name) && payload !== null && typeof payload === "object") {
        client.connection.notify(name, { ...payload, subscriptionCursor: ++cursor.value });
      } else client.connection.notify(name, payload);
    }
  }

  /** Subscribes a connection to a topic. `false` when it already was, has ended, or has not shaken hands. */
  subscribe(connection: ConnectionId, topic: string): boolean {
    const client = this.clients.get(connection);
    if (client === undefined || !client.initialized || client.topics.has(topic)) return false;
    client.topics.add(topic);
    return true;
  }

  /** A cursor counts only the selected notifications on this subscription, independently of storage offsets. */
  trackTopic(connection: ConnectionId, topic: string, methods: ReadonlySet<string>): number {
    const client = this.clients.get(connection);
    if (!client?.topics.has(topic)) return 0;
    const value = client.cursors.get(topic)?.value ?? 0;
    client.cursors.set(topic, { value, methods });
    return value;
  }

  /** Removes one subscription. `false` when there was none. */
  unsubscribe(connection: ConnectionId, topic: string): boolean {
    this.clients.get(connection)?.cursors.delete(topic);
    return this.clients.get(connection)?.topics.delete(topic) ?? false;
  }

  /** Removes every connection's subscription to `topic`. */
  clearTopic(topic: string): void {
    for (const client of this.clients.values()) {
      client.topics.delete(topic);
      client.cursors.delete(topic);
    }
  }

  /** Closes a single connection by id (`true` if found and not yet ended). */
  disconnect(connection: ConnectionId): boolean {
    const client = this.clients.get(connection);
    if (client === undefined || client.ended) return false;
    client.connection.close();
    return true;
  }

  /** Closes every connection and settles once all of them have ended. */
  async closeAll(): Promise<void> {
    this.closed = true;
    while (this.clients.size > 0) {
      const clients = [...this.clients.values()];
      for (const client of clients) client.connection.close();
      await Promise.all(clients.map((client) => client.connection.closed));
    }
  }

  // Returns the result itself for a synchronous handler: nothing may be awaited around it, so the response
  // reflects the state at exactly this point of the message sequence.
  private handle(client: Client, method: string, params: unknown, cancelled: AbortSignal): unknown {
    if (this.options.closing.aborted) {
      throw protocolError(ProtocolErrorCode.shuttingDown, "Host is shutting down");
    }
    if (method === "initialize") {
      if (client.initialized) {
        throw protocolError(ProtocolErrorCode.alreadyInitialized, "Connection is already initialized");
      }
      return this.initialize(client, params);
    }
    if (!client.initialized) {
      throw protocolError(ProtocolErrorCode.notInitialized, "Connection is not initialized");
    }
    const record = this.methods.get(method);
    if (record === undefined) {
      this.options.logger.warn("rpc method not found", { method });
      throw new RpcError(RPC_CODE.methodNotFound, `Method not found: ${method}`);
    }
    if (client.origin === "remote" && !record.allowRemote) {
      this.options.logger.warn("remote rpc method denied", { connection: client.id, method });
      throw protocolError(ProtocolErrorCode.forbidden, `Method "${method}" is only permitted from local connections`);
    }
    const remoteLimit = Math.max(1, this.options.maxRemoteInFlight ?? DEFAULT_MAX_REMOTE_INFLIGHT);
    if (client.origin === "remote" && client.controllers.size >= remoteLimit) {
      this.options.logger.warn("remote rpc concurrency limit exceeded", {
        connection: client.id,
        method,
        inFlight: client.controllers.size,
        limit: remoteLimit,
      });
      throw protocolError(ProtocolErrorCode.overloaded, "Too many concurrent requests on this connection", {
        limit: remoteLimit,
      });
    }
    const checked = record.entry(params);
    if (!checked.ok) {
      throw new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues: checked.issues });
    }

    const controller = new AbortController();
    const onCancel = (): void => controller.abort();
    cancelled.addEventListener("abort", onCancel, { once: true });
    client.controllers.add(controller);
    const releaseForeground = BACKGROUND_RPC_METHODS.has(method) ? undefined : this.options.onForegroundCall?.(method);
    const finish = (): void => {
      cancelled.removeEventListener("abort", onCancel);
      client.controllers.delete(controller);
      releaseForeground?.();
    };
    const fail = (error: unknown): never => {
      finish();
      throw this.toResponse(method, error, controller.signal);
    };

    let result: unknown;
    try {
      result = checked.run({ connection: client.id, origin: client.origin, signal: controller.signal });
    } catch (error) {
      return fail(error);
    }
    if (result instanceof Promise) {
      return result.then((value: unknown) => {
        finish();
        return value;
      }, fail);
    }
    finish();
    return result;
  }

  private async initialize(client: Client, params: unknown): Promise<InitializeResult> {
    const parsed = initializeSchema.safeParse(params);
    if (!parsed.success) {
      throw new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues: toParamIssues(parsed.error) });
    }
    // Fulfils once assembly succeeded. On failure it never does: the Host exits and the connection ends.
    const plugins = await this.options.started;
    if (this.options.closing.aborted || this.closed) {
      throw protocolError(ProtocolErrorCode.shuttingDown, "Host is shutting down");
    }
    const { protocolVersion, client: peer } = parsed.data;
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw protocolError(ProtocolErrorCode.versionMismatch, "Protocol version mismatch", {
        hostProtocolVersion: PROTOCOL_VERSION,
        clientProtocolVersion: protocolVersion,
      });
    }
    // A second initialize may have completed while this one was waiting.
    if (client.initialized) {
      throw protocolError(ProtocolErrorCode.alreadyInitialized, "Connection is already initialized");
    }
    if (!client.ended) {
      client.initialized = true;
      this.options.logger.info("client initialized", {
        connection: client.id,
        clientName: peer.name,
        clientVersion: peer.version,
      });
    }
    return { protocolVersion: PROTOCOL_VERSION, host: { version: this.options.appVersion }, plugins: [...plugins] };
  }

  private toResponse(method: string, error: unknown, signal: AbortSignal): RpcError {
    if (isSokamiError(error)) {
      const data: RpcErrorData = { code: error.code };
      const details = this.detailsOf(method, error.code, error.details);
      if (details !== undefined) data.details = details;
      return new RpcError(RPC_CODE.application, redact(error.message), data);
    }
    if (isRpcError(error)) {
      if (error.data?.details === undefined) return new RpcError(error.code, redact(error.message), error.data);
      const { details: raw, ...data } = error.data;
      const details = this.detailsOf(method, data.code, raw);
      return new RpcError(error.code, redact(error.message), details === undefined ? data : { ...data, details });
    }
    if (signal.aborted && error instanceof Error && error.name === "AbortError") {
      return protocolError(ProtocolErrorCode.requestCancelled, "Request cancelled");
    }
    this.options.logger.error("rpc handler failed", { method, error });
    return new RpcError(RPC_CODE.internalError, "Internal error");
  }

  /** The details to send with an error. The error itself goes out either way, with its code. */
  private detailsOf(method: string, code: string | undefined, details: JsonObject | undefined): JsonObject | undefined {
    if (details === undefined) return undefined;
    const plain = redactDetails(details);
    if (plain === undefined) this.options.logger.warn("rpc error details dropped", { method, code });
    return plain;
  }
}
