// Node entry: connections over vscode-jsonrpc/node and the transport for Electron's MessagePortMain.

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

/** Structurally compatible with Electron's `MessagePortMain`, so this package needs no electron types. */
export interface PortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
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
