// The one implementation of the connection wrapper; the node and browser entries hand it their vscode-jsonrpc runtime.

import type {
  CancellationTokenSource,
  MessageConnection,
  MessageReader,
  MessageWriter,
  ResponseError,
} from "vscode-jsonrpc";
import type { Connection, ConnectionOptions, Transport } from "./index.ts";
import {
  CONNECTION_CLOSED,
  REQUEST_CANCELLED,
  RPC_CODE,
  RpcError,
  type RpcErrorData,
  toRpcError,
} from "./rpc-error.ts";

/** The parts of vscode-jsonrpc that differ per runtime entry (`vscode-jsonrpc/node`, `vscode-jsonrpc/browser`). */
export interface JsonRpcRuntime {
  createMessageConnection(reader: MessageReader, writer: MessageWriter): MessageConnection;
  ResponseError: new (code: number, message: string, data?: RpcErrorData) => ResponseError<RpcErrorData | undefined>;
  CancellationTokenSource: new () => CancellationTokenSource;
}

/** Wraps `transport` into a connection and starts listening immediately. */
export function wrapConnection(runtime: JsonRpcRuntime, transport: Transport, options: ConnectionOptions): Connection {
  const inner = runtime.createMessageConnection(transport.reader, transport.writer);
  const pending = new Set<(error: RpcError) => void>();
  let ended = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const end = (): void => {
    if (ended) {
      return;
    }
    ended = true;
    // vscode-jsonrpc leaves pending requests hanging when the port closes, so reject them here.
    for (const reject of pending) {
      reject(connectionClosed());
    }
    pending.clear();
    inner.dispose();
    transport.close();
    resolveClosed();
  };

  const toResponseError = (error: unknown): ResponseError<RpcErrorData | undefined> => {
    const rpcError = toRpcError(error);
    return new runtime.ResponseError(rpcError.code, rpcError.message, rpcError.data);
  };

  // An error response arrives as a ResponseError; any other rejection means the connection is gone.
  const fromPeerError = (error: unknown): RpcError =>
    error instanceof runtime.ResponseError
      ? new RpcError(error.code, error.message, error.data ?? undefined)
      : connectionClosed();

  const { onRequest, onNotification } = options;
  if (onRequest !== undefined) {
    inner.onRequest((method, params, token) => {
      const controller = new AbortController();
      token.onCancellationRequested(() => controller.abort());
      // Plain exceptions must not reach vscode-jsonrpc: it would send their message text to the peer.
      try {
        const result = onRequest(method, params, controller.signal);
        return result instanceof Promise ? result.catch(toResponseError) : result;
      } catch (error) {
        return toResponseError(error);
      }
    });
  }
  if (onNotification !== undefined) {
    inner.onNotification((method, params) => onNotification(method, params));
  }
  inner.onClose(end);
  inner.onError(end);
  inner.listen();

  return {
    request(method, params, requestOptions) {
      const signal = requestOptions?.signal;
      if (ended) {
        return Promise.reject(connectionClosed());
      }
      if (signal?.aborted === true) {
        return Promise.reject(
          new RpcError(RPC_CODE.application, "Request cancelled before it was sent", { code: REQUEST_CANCELLED }),
        );
      }
      return new Promise<unknown>((resolve, reject) => {
        const source = new runtime.CancellationTokenSource();
        const onAbort = (): void => source.cancel();
        const settle = (): void => {
          pending.delete(rejectClosed);
          signal?.removeEventListener("abort", onAbort);
          source.dispose();
        };
        const rejectClosed = (error: RpcError): void => {
          settle();
          reject(error);
        };
        pending.add(rejectClosed);
        signal?.addEventListener("abort", onAbort, { once: true });
        inner.sendRequest(method, params, source.token).then(
          (result) => {
            if (pending.has(rejectClosed)) {
              settle();
              resolve(result);
            }
          },
          (error: unknown) => {
            if (pending.has(rejectClosed)) {
              settle();
              reject(fromPeerError(error));
            }
          },
        );
      });
    },
    notify(method, params) {
      if (ended) {
        return;
      }
      // The write itself happens synchronously inside sendNotification. A failed write is reported
      // through the writer's error event, which ends the connection, so the rejection carries nothing new.
      inner.sendNotification(method, params).catch(() => {});
    },
    closed,
    close: end,
  };
}

function connectionClosed(): RpcError {
  return new RpcError(RPC_CODE.application, "Connection closed", { code: CONNECTION_CLOSED });
}
