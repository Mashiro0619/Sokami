// The business error thrown by Host plugins and libraries.

import type { JsonObject } from "./index.ts";

/**
 * A business failure with a stable `code` (`domain.reason`), an English message for developers and
 * optional structured `details`. `cause` only reaches the log, never the RPC peer.
 */
export class SokamiError extends Error {
  override readonly name = "SokamiError";
  readonly code: string;
  readonly details: JsonObject | undefined;

  constructor(code: string, message: string, options?: { details?: JsonObject; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = options?.details;
  }
}
