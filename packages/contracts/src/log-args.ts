// Reads the arguments of one ctx.logger call by the calling convention shared by every log exporter.

import { redact } from "./redact.ts";

/** The fixed message and the structured fields of one log record. Neither is redacted yet, except a lone error. */
export interface LogArgs {
  msg: string;
  fields: Record<string, unknown> | undefined;
}

/**
 * Splits the arguments of `ctx.logger.info("fixed english message", { fields })` into message and fields.
 * A lone `Error` is what Cordis and third-party code pass; any other shape keeps its arguments under `args`.
 * Placeholders such as `%s` are not expanded.
 */
export function readLogArgs(args: readonly unknown[]): LogArgs {
  const [first, second] = args;
  if (args.length === 1 && typeof first === "string") {
    return { msg: first, fields: undefined };
  }
  if (args.length === 2 && typeof first === "string" && isPlainObject(second)) {
    return { msg: first, fields: second };
  }
  if (args.length === 1 && first instanceof Error) {
    // Cordis hands over the cause as a record of its own, so it is not repeated here.
    const { cause: _cause, ...error } = toPlain(first);
    return { msg: first.message, fields: { error } };
  }
  return typeof first === "string" ? { msg: first, fields: { args: args.slice(1) } } : { msg: "", fields: { args } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function toPlain(error: Error): Record<string, unknown> {
  const plain = redact(error);
  return isPlainObject(plain) ? plain : { message: error.message };
}
