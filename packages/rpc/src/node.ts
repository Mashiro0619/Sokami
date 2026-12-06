// Node entry: connections over vscode-jsonrpc/node and transports for MessagePortMain and WebSocket servers.

import {
  AbstractMessageReader,
  AbstractMessageWriter,
  CancellationTokenSource,
  createMessageConnection,
  type DataCallback,
  type Disposable,
  type Message,
  ResponseError,
} from "vscode-jsonrpc/node";
import { wrapConnection } from "./connection.ts";
import type { Connection, ConnectionOptions, Transport } from "./index.ts";
import { buildWsClientTransport, isValidJsonRpcFrame, type WsClientTransportOptions } from "./ws-client.ts";

export type { WsClientTransportOptions } from "./ws-client.ts";

/** Structurally compatible with Electron's `MessagePortMain`, so this package needs no electron types. */
export interface PortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

/** Raw payload delivered by `ws` server sockets on the `"message"` event. */
export type WsRawData = Buffer | ArrayBuffer | readonly Buffer[] | string;

/** Structurally compatible with `ws` `WebSocket` so `@sokami/rpc` stays independent of `@types/ws`. */
export interface WebSocketServerLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: "message", listener: (data: WsRawData, isBinary: boolean) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "pong", listener: () => void): unknown;
  off(event: "message", listener: (data: WsRawData, isBinary: boolean) => void): unknown;
  off(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "pong", listener: () => void): unknown;
  send(data: string, callback?: (error?: Error | null) => void): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

export interface WsServerTransportOptions {
  /** Maximum accepted incoming UTF-8 message size in bytes (default 4 MiB). */
  readonly maxMessageBytes?: number;
  /** Maximum queued outgoing send buffer in bytes before terminating a slow client (default 16 MiB). */
  readonly maxBufferedBytes?: number;
  /** Ping/pong keepalive interval in ms; set to `0` to disable (default 30_000). */
  readonly heartbeatMs?: number;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MAX_HEARTBEAT_MS = 2_147_483_647;

function finitePositiveInt(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.trunc(raw);
}

function finiteHeartbeatMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_HEARTBEAT_MS;
  if (raw === 0) return 0;
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_HEARTBEAT_MS;
  return Math.min(MAX_HEARTBEAT_MS, Math.trunc(raw));
}

/** Wraps an already-open Node global `WebSocket` as a JSON-RPC 2.0 `Transport`. */
export function wsClientTransport(socket: WebSocket, options: WsClientTransportOptions = {}): Transport {
  return buildWsClientTransport({ AbstractMessageReader, AbstractMessageWriter }, socket, options);
}

/** Creates a connection over `transport` and starts sending and receiving at once. */
export function createConnection(transport: Transport, options: ConnectionOptions = {}): Connection {
  return wrapConnection({ createMessageConnection, ResponseError, CancellationTokenSource }, transport, options);
}

/**
 * Wraps a port into a transport. Messages cross as structured-clone objects, without text framing.
 * The port must not be started by the caller: the reader starts it once its listener is attached.
 */
export function portTransport(port: PortLike): Transport {
  let closed = false;
  return {
    reader: new PortReader(port),
    writer: new PortWriter(port),
    close() {
      if (closed) {
        return;
      }
      closed = true;
      port.close();
    },
  };
}

/**
 * Wraps a Node `ws` server socket as a JSON-RPC 2.0 text-frame `Transport` with size cap,
 * outgoing backpressure protection, CLOSING-phase error guard, and optional ping/pong keepalive heartbeat.
 */
export function wsServerTransport(socket: WebSocketServerLike, options: WsServerTransportOptions = {}): Transport {
  const maxMessageBytes = finitePositiveInt(options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES);
  const maxBufferedBytes = finitePositiveInt(options.maxBufferedBytes, DEFAULT_MAX_BUFFERED_BYTES);
  const heartbeatMs = finiteHeartbeatMs(options.heartbeatMs);
  let softClosed = false;
  let terminated = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let alive = true;

  // Keep a dedicated `'error'` guard attached until the socket reaches `close`, so errors while `CLOSING`
  // (after `WsServerReader.dispose()` detaches its listener) can never trigger `uncaughtException`.
  const guardError = (): void => {};
  socket.on("error", guardError);

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const onPong = (): void => {
    alive = true;
  };

  const closeWith = (code?: number, reason?: string, force = false): void => {
    if (force) {
      if (terminated) return;
      terminated = true;
      softClosed = true;
      stopHeartbeat();
      socket.off("pong", onPong);
      if (socket.readyState !== WS_CLOSED) {
        try {
          socket.terminate();
        } catch {
          // Socket is already torn down.
        }
      }
      return;
    }
    if (softClosed) return;
    softClosed = true;
    stopHeartbeat();
    socket.off("pong", onPong);
    try {
      if (socket.readyState === WS_OPEN || socket.readyState === WS_CONNECTING) {
        socket.close(code, reason);
      }
    } catch {
      closeWith(undefined, undefined, true);
    }
  };

  if (heartbeatMs > 0) {
    socket.on("pong", onPong);
    heartbeatTimer = setInterval(() => {
      if (softClosed || socket.readyState !== WS_OPEN) {
        stopHeartbeat();
        return;
      }
      if (!alive) {
        closeWith(undefined, undefined, true);
        return;
      }
      alive = false;
      try {
        socket.ping();
      } catch {
        closeWith(undefined, undefined, true);
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  const reader = new WsServerReader(socket, maxMessageBytes, (code, reason) => {
    closeWith(code, reason, false);
  });
  const writer = new WsServerWriter(socket, maxBufferedBytes, () => {
    closeWith(undefined, undefined, true);
  });

  const onSocketClose = (): void => {
    softClosed = true;
    terminated = true;
    stopHeartbeat();
    socket.off("pong", onPong);
    socket.off("error", guardError);
    socket.off("close", onSocketClose);
  };
  socket.on("close", onSocketClose);

  return {
    reader,
    writer,
    close() {
      closeWith(1000, "Normal closure", false);
    },
  };
}

function measureAndDecodeWsData(data: WsRawData, maxBytes: number): string | null {
  if (typeof data === "string") {
    return Buffer.byteLength(data, "utf8") <= maxBytes ? data : null;
  }
  if (Buffer.isBuffer(data)) {
    return data.byteLength <= maxBytes ? data.toString("utf8") : null;
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength <= maxBytes ? Buffer.from(data).toString("utf8") : null;
  }
  let total = 0;
  for (const chunk of data) {
    total += chunk.byteLength;
    if (total > maxBytes) return null;
  }
  return Buffer.concat(data, total).toString("utf8");
}

class WsServerReader extends AbstractMessageReader {
  private readonly socket: WebSocketServerLike;
  private readonly maxMessageBytes: number;
  private readonly failClose: (code: number, reason: string) => void;
  private readonly handleClose: () => void;
  private readonly handleError: (error: Error) => void;
  private ended = false;

  constructor(socket: WebSocketServerLike, maxMessageBytes: number, failClose: (code: number, reason: string) => void) {
    super();
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    this.failClose = failClose;
    this.handleClose = () => {
      if (this.ended) return;
      this.ended = true;
      this.detachLifecycle();
      this.fireClose();
    };
    this.handleError = (error: Error) => {
      if (this.ended) return;
      this.fireError(error);
    };
    socket.on("close", this.handleClose);
    socket.on("error", this.handleError);
  }

  private detachLifecycle(): void {
    this.socket.off("close", this.handleClose);
    this.socket.off("error", this.handleError);
  }

  private failFrame(code: number, reason: string, message: string): void {
    this.ended = true;
    this.failClose(code, reason);
    this.fireError(new Error(message));
  }

  listen(callback: DataCallback): Disposable {
    const onMessage = (data: WsRawData, isBinary: boolean): void => {
      if (this.ended) return;
      if (isBinary) {
        this.failFrame(1003, "Unsupported binary frame", "Binary WebSocket frames are not supported");
        return;
      }
      const text = measureAndDecodeWsData(data, this.maxMessageBytes);
      if (text === null) {
        this.failFrame(1009, "Message too large", `WebSocket message exceeds ${this.maxMessageBytes} bytes`);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.failFrame(1003, "Invalid JSON", "Malformed JSON in WebSocket message");
        return;
      }
      if (!isValidJsonRpcFrame(parsed)) {
        this.failFrame(1003, "Invalid JSON-RPC frame", "Invalid JSON-RPC 2.0 frame");
        return;
      }
      try {
        callback(parsed);
      } catch (error) {
        this.failFrame(
          1003,
          "Invalid JSON-RPC frame",
          error instanceof Error ? error.message : "Failed to dispatch JSON-RPC frame",
        );
      }
    };
    this.socket.on("message", onMessage);
    return {
      dispose: () => {
        this.socket.off("message", onMessage);
        this.detachLifecycle();
      },
    };
  }
}

class WsServerWriter extends AbstractMessageWriter {
  private readonly socket: WebSocketServerLike;
  private readonly maxBufferedBytes: number;
  private readonly onOverflow: () => void;

  constructor(socket: WebSocketServerLike, maxBufferedBytes: number, onOverflow: () => void) {
    super();
    this.socket = socket;
    this.maxBufferedBytes = maxBufferedBytes;
    this.onOverflow = onOverflow;
  }

  write(message: Message): Promise<void> {
    if (this.socket.readyState !== WS_OPEN) {
      const err = new Error("WebSocket is not open");
      this.fireError(err, message, undefined);
      return Promise.reject(err);
    }
    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.fireError(err, message, undefined);
      return Promise.reject(err);
    }
    const byteLength = Buffer.byteLength(payload, "utf8");
    if (this.socket.bufferedAmount + byteLength > this.maxBufferedBytes) {
      const err = new Error("WebSocket send buffer limit exceeded");
      this.onOverflow();
      this.fireError(err, message, undefined);
      return Promise.reject(err);
    }
    return new Promise<void>((resolve, reject) => {
      try {
        this.socket.send(payload, (error) => {
          if (error !== undefined && error !== null) {
            this.fireError(error, message, undefined);
            reject(error);
            return;
          }
          resolve();
        });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.fireError(err, message, undefined);
        reject(err);
      }
    });
  }

  end(): void {}
}

class PortReader extends AbstractMessageReader {
  private readonly port: PortLike;

  constructor(port: PortLike) {
    super();
    this.port = port;
    port.on("close", () => this.fireClose());
  }

  listen(callback: DataCallback): Disposable {
    const listener = (event: { data: unknown }): void => callback(event.data as Message);
    this.port.on("message", listener);
    this.port.start();
    return { dispose: () => void this.port.off("message", listener) };
  }
}

class PortWriter extends AbstractMessageWriter {
  private readonly port: PortLike;

  constructor(port: PortLike) {
    super();
    this.port = port;
  }

  write(message: Message): Promise<void> {
    try {
      this.port.postMessage(message);
      return Promise.resolve();
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.fireError(err, message, undefined);
      return Promise.reject(err);
    }
  }

  // The port is closed by Transport.close(), which owns it.
  end(): void {}
}
