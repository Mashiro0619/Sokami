// Turns one log record into its line in the Host log file: JSON, redacted, with a fixed field order.

import { redact } from "@sokami/contracts";

/** A line longer than this many characters loses its fields. */
export const MAX_LINE_LENGTH = 65_536;

export type Level = "error" | "warn" | "info" | "debug";

/** Cordis's numeric levels. `LoggerLevel` is a const enum, so the numbers are repeated here. */
export const LEVEL_NUMBER: Readonly<Record<Level, number>> = { error: 0, warn: 1, info: 2, debug: 3 };

/** One record on its way to the file. `msg` and `fields` are not redacted yet. */
export interface LineRecord {
  /** When the record was made, in milliseconds. */
  ts: number;
  level: Level;
  src: "host" | "desktop";
  /** Only for `desktop`: the connection the record arrived on. */
  conn?: string;
  name: string;
  msg: string;
  fields?: Record<string, unknown> | undefined;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function safeDate(ts: number): Date {
  const time = Number.isFinite(ts) ? new Date(ts) : new Date();
  return Number.isNaN(time.getTime()) ? new Date() : time;
}

/** `YYYY-MM-DD` in local time. */
export function localDate(ts: number): string {
  const time = safeDate(ts);
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

/** ISO 8601 in local time with milliseconds and the zone offset, e.g. `2026-11-18T14:03:21.123+08:00`. */
export function localIso(ts: number): string {
  const time = safeDate(ts);
  const offset = -time.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
  return `${localDate(time.getTime())}T${clock}${zone}`;
}

/** Formats one record as a line without the trailing newline. Never throws. */
export function formatLine(record: LineRecord): string {
  const msg = redact(record.msg);
  const head: Record<string, unknown> = { time: localIso(record.ts), level: record.level, src: record.src };
  if (record.conn !== undefined) head.conn = record.conn;
  head.name = record.name;
  head.msg = typeof msg === "string" ? msg : record.msg;
  if (record.fields === undefined) return JSON.stringify(head);
  let line: string;
  try {
    line = JSON.stringify({ ...head, fields: redact(record.fields) });
  } catch {
    // Something in the fields cannot be expressed as JSON even after redaction. The record itself is kept.
    return JSON.stringify({ ...head, fields: { unserializable: true } });
  }
  return line.length > MAX_LINE_LENGTH ? JSON.stringify({ ...head, fields: { truncated: true } }) : line;
}
