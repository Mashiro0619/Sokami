// Shared WebSocket client Transport factory used by both `@sokami/rpc/browser` and `@sokami/rpc/node`.

import type { AbstractMessageReader, AbstractMessageWriter, DataCallback, Disposable, Message } from "vscode-jsonrpc";
import type { Transport } from "./index.ts";

export interface WsClientTransportOptions {
  /** Maximum accepted incoming UTF-8 message size in bytes (default 16 MiB). */
  readonly maxMessageBytes?: number;
}

export interface WsClientRuntime {
  readonly AbstractMessageReader: typeof AbstractMessageReader;
  readonly AbstractMessageWriter: typeof AbstractMessageWriter;
}

const WS_OPEN = 1;
const DEFAULT_MAX_CLIENT_MESSAGE_BYTES = 16 * 1024 * 1024;
const textEncoder = new TextEncoder();

/** Strictly validates JSON-RPC 2.0 frame shape, including `$/cancelRequest` so `vscode-jsonrpc` never throws synchronously. */
export function isValidJsonRpcFrame(value: unknown): value is Message {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.jsonrpc !== "2.0") return false;
  if (Object.hasOwn(rec, "id")) {
    const id = rec.id;
    if (id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
      return false;
    }
  }
  if (Object.hasOwn(rec, "method")) {
    if (typeof rec.method !== "string" || rec.method.length === 0) return false;
    if (rec.method === "$/cancelRequest") {
      const params = rec.params;
      if (typeof params !== "object" || params === null || Array.isArray(params)) return false;
      const cid = (params as Record<string, unknown>).id;
      if (typeof cid !== "string" && (typeof cid !== "number" || !Number.isFinite(cid))) return false;
    }
  }
  return true;
}

function clampPositiveInt(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.trunc(raw);
}

/** Wraps an already-open standard `WebSocket` (browser or Node 24 global) as a JSON-RPC 2.0 `Transport`. */
export function buildWsClientTransport(
  runtime: WsClientRuntime,
  socket: WebSocket,
  options: WsClientTransportOptions = {},
): Transport {
  const maxMessageBytes = clampPositiveInt(options.maxMessageBytes, DEFAULT_MAX_CLIENT_MESSAGE_BYTES);
  let closed = false;
  const closeWith = (code?: number, reason?: string): void => {
    if (closed) return;
    closed = true;
    try {
      if (socket.readyState === WS_OPEN || socket.readyState === 0) {
        socket.close(code, reason);
      }
    } catch {
      // Ignore already-closed sockets.
    }
  };

  class WsClientReader extends runtime.AbstractMessageReader {
    private readonly handleClose: () => void;
    private readonly handleError: () => void;
    private ended = false;

    constructor() {
      super();
      this.handleClose = () => {
        if (this.ended) return;
        this.ended = true;
        this.detachLifecycle();
        this.fireClose();
      };
      this.handleError = () => {
        if (this.ended) return;
        this.fireError(new Error("WebSocket connection error"));
      };
      socket.addEventListener("close", this.handleClose);
      socket.addEventListener("error", this.handleError);
    }

    private detachLifecycle(): void {
      socket.removeEventListener("close", this.handleClose);
      socket.removeEventListener("error", this.handleError);
    }

    private failFrame(code: number, reason: string, message: string): void {
      this.ended = true;
      closeWith(code, reason);
      this.fireError(new Error(message));
    }

    listen(callback: DataCallback): Disposable {
      const onMessage = (event: MessageEvent): void => {
        if (this.ended) return;
        if (typeof event.data !== "string") {
          this.failFrame(1003, "Unsupported binary frame", "Binary WebSocket frames are not supported");
          return;
        }
        // UTF-8 uses at most 3 bytes per UTF-16 code unit (surrogate pairs: 2 units -> 4 bytes <= 6).
        if (
          event.data.length > maxMessageBytes ||
          (event.data.length * 3 > maxMessageBytes && textEncoder.encode(event.data).byteLength > maxMessageBytes)
        ) {
          this.failFrame(1009, "Message too large", `WebSocket message exceeds ${maxMessageBytes} bytes`);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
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
      socket.addEventListener("message", onMessage);
      return {
        dispose: () => {
          socket.removeEventListener("message", onMessage);
          this.detachLifecycle();
        },
      };
    }
  }

  class WsClientWriter extends runtime.AbstractMessageWriter {
    write(message: Message): Promise<void> {
      if (socket.readyState !== WS_OPEN) {
        const err = new Error("WebSocket is not open");
        this.fireError(err, message, undefined);
        return Promise.reject(err);
      }
      try {
        socket.send(JSON.stringify(message));
        return Promise.resolve();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.fireError(err, message, undefined);
        return Promise.reject(err);
      }
    }

    end(): void {}
  }

  return {
    reader: new WsClientReader(),
    writer: new WsClientWriter(),
    close() {
      closeWith(1000, "Normal closure");
    },
  };
}
