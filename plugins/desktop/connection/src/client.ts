// The page's end of the GUI connection without Cordis or the DOM: host status, connection attempts, handshake, listeners.

import { PROTOCOL_VERSION } from "@sokami/contracts";
import type { StartFailure } from "@sokami/host-platform/protocol";
import type { InitializeResult } from "@sokami/host-rpc/protocol";
import {
  businessCode,
  CONNECTION_CLOSED,
  type Connection,
  type ConnectionOptions,
  RPC_CODE,
  RpcError,
  type Transport,
} from "@sokami/rpc";
import { createStore, type Source } from "@sokami/store";

/** The state of the Host process as the main process records it. */
export type HostStatus =
  | { state: "starting" }
  /** The process is running; it does not mean the handshake has completed. */
  | { state: "running" }
  /** `failure` is the `host/startFailed` the Host sent before it was ended. */
  | { state: "exited"; code: number | null; failure?: StartFailure };

/** The part of the preload bridge this plugin uses; implemented by `apps/desktop`. */
export interface ConnectionBridge {
  /** Asks for a new GUI connection; the port then arrives as a `message` event on the window. */
  connect(): void;
  status(): Promise<HostStatus>;
  onStatus(listener: (status: HostStatus) => void): () => void;
  /** Asks the main process to start the Host again; only effective once it has exited. */
  restart(): Promise<void>;
}

/** Why there is no usable connection. */
export type DisconnectReason =
  | { kind: "host_exited"; code: number | null; failure?: StartFailure }
  | { kind: "connection_closed" }
  | { kind: "handshake_failed"; code?: string; message: string };

/** The snapshot of `ctx.host.connection`. */
export type ConnectionState =
  | { state: "connected" }
  | { state: "reconnecting" }
  | { state: "disconnected"; reason: DisconnectReason };

/** The part of `ctx.logger` the client writes to. */
export interface ClientLogger {
  debug(message: string, fields?: object): void;
  info(message: string, fields?: object): void;
  warn(message: string, fields?: object): void;
  error(message: string, fields?: object): void;
}

/** What `index.ts` wires into the client. */
export interface ClientOptions {
  /** Sent to the Host as `client.version`. */
  appVersion: string;
  bridge: ConnectionBridge;
  /** Reports each arriving port; the listener returns `false` when nobody is waiting, and the caller closes it. */
  onTransport(listener: (transport: Transport) => boolean): () => void;
  createConnection(transport: Transport, options?: ConnectionOptions): Connection;
  logger: ClientLogger;
}

/** The client behind `ctx.host`. Listener registrations survive reconnects. */
export interface HostClient {
  /** Fulfils when the first handshake succeeds; rejects when it fails, after everything has been released. */
  readonly ready: Promise<void>;
  request(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  /** `owner` is the name of the registering plugin, for the log. Returns the function that removes the listener. */
  onNotification(name: string, listener: (payload: unknown) => void, owner: string): () => void;
  onConnected(listener: () => void | Promise<void>, owner: string): () => void;
  readonly connection: Source<ConnectionState>;
  /** The plugin ids of the latest successful handshake. */
  readonly plugins: readonly string[];
  restart(): Promise<void>;
  /** Removes both listeners and closes the current connection; settles once it has ended. */
  dispose(): Promise<void>;
}

interface Owned<L> {
  readonly listener: L;
  readonly owner: string;
}

function connectionClosed(): RpcError {
  return new RpcError(RPC_CODE.application, "Connection closed", { code: CONNECTION_CLOSED });
}

/** Starts the client: subscribes to the Host status at once and connects as soon as the Host is running. */
export function createClient(options: ClientOptions): HostClient {
  const { bridge, logger } = options;
  const store = createStore<ConnectionState>({ state: "connected" });
  const ready = Promise.withResolvers<void>();
  // Without a handler a failed start would also surface as an unhandled rejection.
  ready.promise.catch(() => {});

  /** `starting` until the first handshake has an outcome. */
  let phase: "starting" | "running" | "failed" | "disposed" = "starting";
  /** Bumped for every attempt and every disconnect, so late handshake results and `closed` can be told apart. */
  let attempt = 0;
  let awaitingPort = false;
  /** The connection of the current attempt, during the handshake and while connected. */
  let current: { readonly id: number; readonly connection: Connection } | undefined;
  let connected = false;
  let plugins: readonly string[] = [];
  let statusReported = false;
  const notificationListeners = new Map<string, Set<Owned<(payload: unknown) => void>>>();
  const connectedListeners = new Set<Owned<() => void | Promise<void>>>();

  const offTransport = options.onTransport(acceptTransport);
  const offStatus = bridge.onStatus((status) => {
    statusReported = true;
    handleStatus(status);
  });
  bridge.status().then(
    (status) => {
      // A report that arrived first is newer than this answer.
      if (!statusReported && phase === "starting") handleStatus(status);
    },
    (error: unknown) => {
      if (phase === "starting") failStart(error);
    },
  );

  function release(): Connection | undefined {
    offTransport();
    offStatus();
    attempt += 1;
    awaitingPort = false;
    connected = false;
    const connection = current?.connection;
    current = undefined;
    connection?.close();
    return connection;
  }

  function failStart(error: unknown): void {
    phase = "failed";
    release();
    ready.reject(error);
  }

  function handleStatus(status: HostStatus): void {
    if (phase === "failed" || phase === "disposed") return;
    if (status.state === "exited") {
      if (phase === "starting") {
        failStart(connectionClosed());
        return;
      }
      const reason: DisconnectReason = { kind: "host_exited", code: status.code };
      if (status.failure !== undefined) reason.failure = status.failure;
      attempt += 1;
      awaitingPort = false;
      connected = false;
      const connection = current?.connection;
      current = undefined;
      // The snapshot first: whoever handles a rejected request already reads `disconnected`.
      store.set({ state: "disconnected", reason });
      connection?.close();
      const fields: Record<string, unknown> = { code: status.code };
      if (status.failure !== undefined) {
        fields.failureKind = status.failure.kind;
        fields.failureMessage = status.failure.message;
      }
      logger.warn("host exited", fields);
      return;
    }
    if (current !== undefined || awaitingPort) return;
    // A new Host is on its way from `starting` on: say so at once, so nobody is offered a restart a second time.
    if (phase === "running" && store.getSnapshot().state !== "reconnecting") store.set({ state: "reconnecting" });
    if (status.state === "running") {
      attempt += 1;
      awaitingPort = true;
      bridge.connect();
    }
  }

  function acceptTransport(transport: Transport): boolean {
    if (!awaitingPort) return false;
    awaitingPort = false;
    const id = attempt;
    const connection = options.createConnection(transport, {
      onNotification: (method, params) => dispatch(id, method, params),
    });
    current = { id, connection };
    void connection.closed.then(() => handleClosed(id));
    connection
      .request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "sokami-desktop", version: options.appVersion },
      })
      .then(
        // Both ends come from the same build, so the result is trusted like any typed call.
        (result) => handleHandshake(id, result as InitializeResult),
        (error: unknown) => handleHandshakeError(id, error),
      );
    return true;
  }

  function handleHandshake(id: number, result: InitializeResult): void {
    if (current?.id !== id) return;
    plugins = Object.freeze([...result.plugins]);
    connected = true;
    logger.info("host connected", {
      hostVersion: result.host.version,
      protocolVersion: result.protocolVersion,
      plugins: plugins.length,
    });
    if (phase === "starting") {
      phase = "running";
      ready.resolve();
      return;
    }
    store.set({ state: "connected" });
    for (const entry of [...connectedListeners]) runConnected(entry);
  }

  function handleHandshakeError(id: number, error: unknown): void {
    if (current?.id !== id) return;
    // The connection ended under the handshake: that is a closed connection, not an answer from the Host.
    if (businessCode(error) === CONNECTION_CLOSED) {
      handleClosed(id);
      return;
    }
    if (phase === "starting") {
      failStart(error);
      return;
    }
    const connection = current.connection;
    current = undefined;
    connection.close();
    const message = error instanceof Error ? error.message : String(error);
    const code = businessCode(error);
    store.set({
      state: "disconnected",
      reason: code === undefined ? { kind: "handshake_failed", message } : { kind: "handshake_failed", code, message },
    });
    logger.error("host handshake failed", { code, message });
  }

  function handleClosed(id: number): void {
    // Not the current attempt: this plugin closed it itself, or it is long gone.
    if (current?.id !== id) return;
    current = undefined;
    connected = false;
    if (phase === "starting") {
      failStart(connectionClosed());
      return;
    }
    store.set({ state: "disconnected", reason: { kind: "connection_closed" } });
    logger.error("host connection closed");
  }

  function dispatch(id: number, method: string, params: unknown): void {
    if (current?.id !== id) return;
    const listeners = notificationListeners.get(method);
    if (listeners === undefined) return;
    for (const entry of [...listeners]) {
      try {
        entry.listener(params);
      } catch (error) {
        logger.error("notification listener failed", { notification: method, plugin: entry.owner, error });
      }
    }
  }

  function runConnected(entry: Owned<() => void | Promise<void>>): void {
    const report = (error: unknown): void => {
      // The connection dropped again while the listener was reading; the state source already says so.
      if (businessCode(error) === CONNECTION_CLOSED) return;
      logger.error("connected listener failed", { plugin: entry.owner, error });
    };
    try {
      const result = entry.listener();
      if (result instanceof Promise) result.catch(report);
    } catch (error) {
      report(error);
    }
  }

  return {
    ready: ready.promise,
    request(method, params, requestOptions) {
      if (!connected || current === undefined) return Promise.reject(connectionClosed());
      return current.connection.request(method, params, requestOptions);
    },
    onNotification(name, listener, owner) {
      const entry = { listener, owner };
      let listeners = notificationListeners.get(name);
      if (listeners === undefined) {
        listeners = new Set();
        notificationListeners.set(name, listeners);
      }
      listeners.add(entry);
      return () => {
        notificationListeners.get(name)?.delete(entry);
      };
    },
    onConnected(listener, owner) {
      const entry = { listener, owner };
      connectedListeners.add(entry);
      if (connected) runConnected(entry);
      return () => {
        connectedListeners.delete(entry);
      };
    },
    connection: store,
    get plugins() {
      return plugins;
    },
    restart: () => bridge.restart(),
    async dispose() {
      if (phase === "disposed" || phase === "failed") return;
      const wasStarting = phase === "starting";
      phase = "disposed";
      const connection = release();
      if (wasStarting) ready.reject(connectionClosed());
      await connection?.closed;
    },
  };
}
