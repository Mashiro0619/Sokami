// Turns one page log record into what the console shows and into the entry forwarded to the Host.

import { type JsonObject, readLogArgs, redact } from "@sokami/contracts";
import type { LogEntry } from "@sokami/host-logger/protocol";

const MAX_NAME_LENGTH = 64;
const MAX_MSG_LENGTH = 2000;
const MAX_FIELDS_LENGTH = 8192;

/** The redacted message and fields of one record. */
export interface RecordParts {
  msg: string;
  fields: Record<string, unknown> | undefined;
}

/** Redacts a message and its fields. Errors among the fields come out as plain objects. */
export function redactParts(msg: string, fields: Record<string, unknown> | undefined): RecordParts {
  const safeMsg = redact(msg);
  const safeFields = fields === undefined ? undefined : redact(fields);
  return {
    msg: typeof safeMsg === "string" ? safeMsg : msg,
    fields: isRecord(safeFields) ? safeFields : undefined,
  };
}

/** Reads the arguments of one `ctx.logger` call by the calling convention and redacts the result. */
export function readRecord(args: readonly unknown[]): RecordParts {
  const { msg, fields } = readLogArgs(args);
  return redactParts(msg, fields);
}

/**
 * Builds the entry for `log/write` from redacted parts, cut down to the limits of the Host's schema: one entry
 * beyond them would make the Host refuse the whole batch. The fields are sent as what their JSON text parses
 * back to, so what was measured is what is sent, and it survives the structured clone of the connection.
 */
export function toLogEntry(record: { ts: number; level: "warn" | "error"; name: string } & RecordParts): LogEntry {
  const entry: LogEntry = {
    ts: record.ts,
    level: record.level,
    name: record.name === "" ? "unknown" : record.name.slice(0, MAX_NAME_LENGTH),
    msg: record.msg === "" ? "(empty)" : record.msg.slice(0, MAX_MSG_LENGTH),
  };
  if (record.fields !== undefined) entry.fields = limitFields(record.fields);
  return entry;
}

function limitFields(fields: Record<string, unknown>): JsonObject {
  try {
    const text = JSON.stringify(fields);
    if (text.length > MAX_FIELDS_LENGTH) return { truncated: true };
    const plain: unknown = JSON.parse(text);
    if (isJsonObject(plain)) return plain;
  } catch {
    // Falls through: a cycle, or a toJSON that throws.
  }
  return { unserializable: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// What JSON.parse returns is JSON by construction; only "is it an object" is left to check.
function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value);
}
