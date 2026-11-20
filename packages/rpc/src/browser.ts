// Browser entry: connections over vscode-jsonrpc/browser and the transport for a page's MessagePort.

import {
  BrowserMessageReader,
  BrowserMessageWriter,
  CancellationTokenSource,
  createMessageConnection,
  ResponseError,
} from "vscode-jsonrpc/browser";
import { wrapConnection } from "./connection.ts";
import type { Connection, ConnectionOptions, Transport } from "./index.ts";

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
