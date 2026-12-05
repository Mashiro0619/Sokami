// The wire error of a connection, the JSON-RPC codes it uses, and the conversion from thrown values.

import type { JsonObject } from "@sokami/contracts";
import { isSokamiError } from "@sokami/contracts";

const RPC_ERROR_BRAND = Symbol.for("sokami.rpcError");

/** The `data` member of an error response. */
export interface RpcErrorData {
  /** Business error code such as `session.not_found`. */
  code?: string;
  details?: JsonObject;
  /** Only present on `-32602`. */
  issues?: { path: string; message: string }[];
}

/** An error response as seen by either end of a connection. Branch on `data.code`, never on the message. */
export class RpcError extends Error {
  readonly [RPC_ERROR_BRAND] = true;
  override readonly name = "RpcError";
  /** The JSON-RPC error code. */
  readonly code: number;
  readonly data: RpcErrorData | undefined;

  constructor(code: number, message: string, data?: RpcErrorData) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Recognizes `RpcError` across module copies and plugin realms via a process-global brand symbol. */
export function isRpcError(value: unknown): value is RpcError {
  if (value instanceof RpcError) return true;
  if (!(value instanceof Error)) return false;
  const candidate = value as Error & { readonly [RPC_ERROR_BRAND]?: unknown; readonly code?: unknown };
  return candidate[RPC_ERROR_BRAND] === true && typeof candidate.code === "number";
}

/** JSON-RPC error codes used on Sokami connections. */
export const RPC_CODE = {
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  application: -32000,
} as const;

/** `data.code` of the local rejection for requests on a connection that has ended. */
export const CONNECTION_CLOSED = "protocol.connection_closed";

/** `data.code` of the local rejection for a request whose signal was already aborted when it was sent. */
export const REQUEST_CANCELLED = "protocol.request_cancelled";

/**
 * Converts a thrown value into the error sent to the peer. `RpcError` passes through, `SokamiError`
 * becomes `-32000` with its code and details, anything else becomes a fixed `-32603` so that internal
 * details never leave the process.
 */
export function toRpcError(error: unknown): RpcError {
  if (isRpcError(error)) {
    return error;
  }
  if (isSokamiError(error)) {
    const data: RpcErrorData = { code: error.code };
    if (error.details !== undefined) {
      data.details = error.details;
    }
    return new RpcError(RPC_CODE.application, error.message, data);
  }
  return new RpcError(RPC_CODE.internalError, "Internal error");
}

/** Returns the business code of an `RpcError`, or `undefined` for anything else. */
export function businessCode(error: unknown): string | undefined {
  return isRpcError(error) ? error.data?.code : undefined;
}

/** Whether a request failed because the connection to the peer closed. */
export function isDisconnectedError(error: unknown): boolean {
  return businessCode(error) === CONNECTION_CLOSED;
}

/** Formats a thrown error for expandable details (`code: message`, plus validation `issues` when `includeIssues` is true). */
export function rpcErrorText(error: unknown, options?: { readonly includeIssues?: boolean }): string {
  const code = businessCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const head = code === undefined ? message : `${code}: ${message}`;
  if (options?.includeIssues !== true || !isRpcError(error)) return head;
  const issues = error.data?.issues;
  if (issues === undefined || issues.length === 0) return head;
  return [head, ...issues.map((issue) => `${issue.path}: ${issue.message}`)].join("\n");
}
