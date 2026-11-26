// The business error thrown by Host plugins and libraries.

import type { JsonObject } from "./index.ts";

const SOKAMI_ERROR_BRAND = Symbol.for("sokami.error");

/**
 * A business failure with a stable `code` (`domain.reason`), an English message for developers and
 * optional structured `details`. `cause` only reaches the log, never the RPC peer.
 */
export class SokamiError extends Error {
  readonly [SOKAMI_ERROR_BRAND] = true;
  override readonly name = "SokamiError";
  readonly code: string;
  readonly details: JsonObject | undefined;

  constructor(code: string, message: string, options?: { details?: JsonObject; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = options?.details;
  }
}

/** Recognizes `SokamiError` across module copies and plugin realms via a process-global brand symbol. */
export function isSokamiError(value: unknown): value is SokamiError {
  if (value instanceof SokamiError) return true;
  if (!(value instanceof Error)) return false;
  const candidate = value as Error & { readonly [SOKAMI_ERROR_BRAND]?: unknown; readonly code?: unknown };
  return candidate[SOKAMI_ERROR_BRAND] === true && typeof candidate.code === "string";
}
