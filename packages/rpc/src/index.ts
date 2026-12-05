// Package entry shared by both TypeScript programs: connection types and the error codec, no runtime connection.

import type { MessageReader, MessageWriter } from "vscode-jsonrpc";

/** One end of a message channel, as the reader and writer vscode-jsonrpc consumes. */
export interface Transport {
  readonly reader: MessageReader;
  readonly writer: MessageWriter;
  /** Closes the underlying port. Calling it again has no effect. */
  close(): void;
}

/** Handles every request received on a connection; the owner dispatches by method name. */
export type RequestHandler = (method: string, params: unknown, signal: AbortSignal) => unknown;

/** Handles every notification received on a connection. */
export type NotificationHandler = (method: string, params: unknown) => void;

/** A JSON-RPC connection over one transport. It never reconnects. */
export interface Connection {
  /**
   * Sends a request. Never throws synchronously. Rejects with `RpcError`: the peer's error, or a local
   * `protocol.connection_closed` / `protocol.request_cancelled`. Aborting `signal` only asks the peer
   * to cancel; the promise still settles with whatever the peer answers.
   */
  request(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  /** Sends a notification synchronously. Does nothing once the connection has ended. */
  notify(method: string, params: unknown): void;
  /** Fulfils once, when the connection ends for any reason. */
  readonly closed: Promise<void>;
  /** Ends the connection and closes the transport. */
  close(): void;
}

/** Options for `createConnection`. */
export interface ConnectionOptions {
  /** Without it every received request is answered with `-32601`. */
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;
}

export type { RpcErrorData } from "./rpc-error.ts";
export {
  businessCode,
  CONNECTION_CLOSED,
  isDisconnectedError,
  isRpcError,
  REQUEST_CANCELLED,
  RPC_CODE,
  RpcError,
  rpcErrorText,
  toRpcError,
} from "./rpc-error.ts";
