// The main process's own log: logs/main-<date>.log, JSON Lines, written synchronously.

import { closeSync, fstatSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { redact } from "@sokami/contracts";

/** Files older than this many days are deleted at start and when the date changes. */
export const MAIN_LOG_RETENTION_DAYS = 14;

/** The size limit of one day's file; the rest of that day's records are dropped once it is reached. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

export type LogLevel = "info" | "warn" | "error";

/** The log of the main process. `fields` are redacted before they are written. */
export interface MainLog {
  info(name: string, msg: string, fields?: Record<string, unknown>): void;
  warn(name: string, msg: string, fields?: Record<string, unknown>): void;
  error(name: string, msg: string, fields?: Record<string, unknown>): void;
  close(): void;
}

export interface ManagedMainLog extends MainLog {
  pause(): void;
  reopen(): void;
}

export interface MainLogOptions {
  /** The logs directory; it must exist. */
  directory: string;
  now?: () => Date;
  /** When given, every record is also written through it as one readable line. */
  writeConsole?: (text: string) => void;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

/** `YYYY-MM-DD` in local time. */
export function localDate(time: Date): string {
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

/** ISO 8601 in local time with milliseconds and the zone offset, e.g. `2026-11-18T14:03:20.412+08:00`. */
export function localIso(time: Date): string {
  const offset = -time.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
  return `${localDate(time)}T${clock}${zone}`;
}

function serializeFields(fields: Record<string, unknown> | undefined): string | undefined {
  if (fields === undefined) return undefined;
  try {
    return JSON.stringify(redact(fields));
  } catch {
    return '{"unserializable":true}';
  }
}

/** Turns one record into its line in the file, without the trailing newline. */
export function formatLine(
  time: Date,
  level: LogLevel,
  name: string,
  msg: string,
  fields?: Record<string, unknown>,
): string {
  const head = `{"time":${JSON.stringify(localIso(time))},"level":"${level}","src":"main","name":${JSON.stringify(name)},"msg":${JSON.stringify(msg)}`;
  const json = serializeFields(fields);
  return json === undefined ? `${head}}` : `${head},"fields":${json}}`;
}

/** Turns one record into the readable line for standard output, in the shape of the Host's lines with `main:` added. */
export function formatConsoleLine(
  time: Date,
  level: LogLevel,
  name: string,
  msg: string,
  fields?: Record<string, unknown>,
): string {
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
  const json = serializeFields(fields);
  const head = `${clock} ${level.toUpperCase().padEnd(5)} main:${name} ${msg}`;
  return json === undefined ? head : `${head} ${json}`;
}

const FILE_PATTERN = /^main-(\d{4})-(\d{2})-(\d{2})\.log$/;

/** Returns the names in `files` that are main log files older than the retention period. */
export function expiredLogFiles(files: readonly string[], today: Date): string[] {
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - MAIN_LOG_RETENTION_DAYS);
  return files.filter((file) => {
    const match = FILE_PATTERN.exec(file);
    if (match === null) return false;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) < cutoff;
  });
}

/** Opens the log. Throws when today's file cannot be opened; after that a failed write only drops its record. */
export function openMainLog(options: MainLogOptions): ManagedMainLog {
  const now = options.now ?? (() => new Date());
  let date = "";
  let fd: number | undefined;
  let bytes = 0;
  let full = false;
  let paused = false;
  let closed = false;

  function prune(today: Date): void {
    try {
      for (const file of expiredLogFiles(readdirSync(options.directory), today)) {
        unlinkSync(join(options.directory, file));
      }
    } catch {
      // Retention is housekeeping: a failure here must not stop the log.
    }
  }

  function open(time: Date): void {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
    date = localDate(time);
    full = false;
    const path = join(options.directory, `main-${date}.log`);
    const opened = openSync(path, "a");
    const stat = fstatSync(opened);
    if (!stat.isFile()) {
      // On Windows a directory opens without an error and only the writes fail.
      closeSync(opened);
      throw new Error(`not a regular file: ${path}`);
    }
    fd = opened;
    bytes = stat.size;
    prune(time);
  }

  function append(line: string): void {
    if (fd === undefined) return;
    bytes += writeSync(fd, `${line}\n`);
  }

  function write(level: LogLevel, name: string, msg: string, fields?: Record<string, unknown>): void {
    if (closed || paused) return;
    const time = now();
    options.writeConsole?.(`${formatConsoleLine(time, level, name, msg, fields)}\n`);
    try {
      if (fd === undefined || localDate(time) !== date) open(time);
      if (full) return;
      const line = formatLine(time, level, name, msg, fields);
      if (bytes + Buffer.byteLength(line) + 1 > MAX_FILE_BYTES) {
        full = true;
        append(formatLine(time, "warn", "main", "log file size limit reached"));
        return;
      }
      append(line);
    } catch {
      // Drop this record; the next one tries again, reopening the file if it was lost.
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // The descriptor is already unusable.
        }
        fd = undefined;
      }
    }
  }

  open(now());

  return {
    info: (name, msg, fields) => write("info", name, msg, fields),
    warn: (name, msg, fields) => write("warn", name, msg, fields),
    error: (name, msg, fields) => write("error", name, msg, fields),
    pause() {
      paused = true;
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Descriptor already closed or unusable.
        }
        fd = undefined;
      }
    },
    reopen() {
      if (closed) return;
      paused = false;
      open(now());
    },
    close() {
      closed = true;
      paused = false;
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}
