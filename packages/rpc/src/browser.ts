// Browser entry: connections over vscode-jsonrpc/browser and transports for MessagePort and WebSocket clients.

import {
  AbstractMessageReader,
  AbstractMessageWriter,
  BrowserMessageReader,
  BrowserMessageWriter,
  CancellationTokenSource,
  createMessageConnection,
  ResponseError,
} from "vscode-jsonrpc/browser";
import { wrapConnection } from "./connection.ts";
import type { Connection, ConnectionOptions, Transport } from "./index.ts";
import { buildWsClientTransport, type WsClientTransportOptions } from "./ws-client.ts";

export type { WsClientTransportOptions } from "./ws-client.ts";

/** Creates a connection over `transport` and starts sending and receiving at once. */
export function createConnection(transport: Transport, options: ConnectionOptions = {}): Connection {
  return wrapConnection({ createMessageConnection, ResponseError, CancellationTokenSource }, transport, options);
}

/**
 * Wraps a browser `MessagePort` into a transport. Messages cross as structured-clone objects.
 * The reader starts the port; create the connection in the same task so no message is missed.
 */
export function portTransport(port: MessagePort): Transport {
  let closed = false;
  return {
    reader: new BrowserMessageReader(port),
    writer: new BrowserMessageWriter(port),
    close() {
      if (closed) {
        return;
      }
      closed = true;
      port.close();
    },
  };
}

/** Wraps an already-open standard `WebSocket` as a JSON-RPC 2.0 `Transport`. */
export function wsClientTransport(socket: WebSocket, options: WsClientTransportOptions = {}): Transport {
  return buildWsClientTransport({ AbstractMessageReader, AbstractMessageWriter }, socket, options);
}
