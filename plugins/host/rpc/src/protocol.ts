// The Host plugin's contract with the GUI: the handshake method and the protocol error codes. Types and constants only.

import { CONNECTION_CLOSED, REQUEST_CANCELLED } from "@sokami/rpc";

/** Parameters of `initialize`, the first request on every GUI connection. */
export interface InitializeParams {
  protocolVersion: number;
  /** Only used for logging. */
  client: { name: string; version: string };
}

/** Result of `initialize`. `plugins` lists the ids of the Host plugins that are ready. */
export interface InitializeResult {
  protocolVersion: number;
  host: { version: string };
  plugins: string[];
}

declare module "@sokami/contracts" {
  interface Methods {
    initialize: { params: InitializeParams; result: InitializeResult };
  }
}

/** `data.code` values of the `protocol.*` errors. */
export const ProtocolErrorCode = {
  versionMismatch: "protocol.version_mismatch",
  notInitialized: "protocol.not_initialized",
  alreadyInitialized: "protocol.already_initialized",
  forbidden: "protocol.forbidden",
  overloaded: "protocol.overloaded",
  requestCancelled: REQUEST_CANCELLED,
  shuttingDown: "protocol.shutting_down",
  connectionClosed: CONNECTION_CLOSED,
} as const;
export type ProtocolErrorCode = (typeof ProtocolErrorCode)[keyof typeof ProtocolErrorCode];
