// The day file of the Host log: synchronous appends, the date change, the size limit, lost writes, retention.

import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { formatLine, localDate } from "./line.ts";

/** The size limit of one day's file; the rest of that day's records are dropped once it is reached. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** After a failed write the file is left alone for this long before the next record tries to open it again. */
export const REOPEN_DELAY_MS = 30_000;

export interface LogFileOptions {
  /** The logs directory. It is created when it does not exist. */
  directory: string;
  /** Files of days earlier than today minus this many days are deleted. */
  retentionDays: number;
  /** The wall clock, in milliseconds. */
  now: () => number;
  /** Replaces `fs.writeSync` in tests, to make a write fail. */
  writeSync?: (fd: number, text: string) => number;
}

/** The open log file. Lines go to the file of the day they are written on. */
export interface LogFile {
  /** Appends one formatted line. Never throws: a line that cannot be written is counted and dropped. */
  write(line: string): void;
  /** Closes the file. Lines written afterwards are ignored. */
  close(): void;
}

const FILE_PATTERN = /^host-(\d{4})-(\d{2})-(\d{2})\.log$/;

/** Returns the names in `files` that are Host log files of days earlier than `today` minus `retentionDays`. */
export function expiredLogFiles(files: readonly string[], today: number, retentionDays: number): string[] {
  const now = new Date(today);
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays);
  return files.filter((file) => {
    const match = FILE_PATTERN.exec(file);
    if (match === null) return false;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) < cutoff;
  });
}

/**
 * Creates the directory, opens today's file and deletes the expired ones. Throws when the directory cannot be
 * created or the file cannot be opened; after that nothing it does throws.
 */
export function openLogFile(options: LogFileOptions): LogFile {
  const { directory, retentionDays, now } = options;
  const writeOut = options.writeSync ?? writeSync;
  let fd: number | undefined;
  let date = "";
  let lastPrunedDate = "";
  let bytes = 0;
  let full = false;
  let closed = false;
  // Set while writes are being dropped: when it began, how many records were lost, and the error's code.
  let lost: { at: number; dropped: number; code: string } | undefined;

  function release(): void {
    if (fd === undefined) return;
    try {
      closeSync(fd);
    } catch {
      // The descriptor is already unusable.
    }
    fd = undefined;
  }

  function open(time: number): void {
    release();
    date = localDate(time);
    full = false;
    const path = join(directory, `host-${date}.log`);
    fd = openSync(path, "a");
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      // On Windows a directory opens without an error and only the writes fail.
      release();
      throw Object.assign(new Error(`not a regular file: ${path}`), { code: "EISDIR" });
    }
    bytes = stat.size;
  }

  function append(line: string): void {
    if (fd !== undefined) bytes += writeOut(fd, `${line}\n`);
  }

  // The file's own records. They do not go through ctx.logger: that would re-enter the exporter.
  function notice(time: number, msg: string, fields?: Record<string, unknown>): void {
    append(formatLine({ ts: time, level: "warn", src: "host", name: "logger", msg, fields }));
  }

  function prune(time: number): void {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch (error) {
      notice(time, "log retention failed", { code: errorCode(error) });
      return;
    }
    for (const file of expiredLogFiles(names, time, retentionDays)) {
      try {
        unlinkSync(join(directory, file));
      } catch (error) {
        // The next date change, or the next start, tries again.
        notice(time, "old log file not removed", { file, code: errorCode(error) });
      }
    }
  }

  function write(line: string): void {
    if (closed) return;
    const time = now();
    if (lost !== undefined && time - lost.at < REOPEN_DELAY_MS) {
      lost.dropped += 1;
      return;
    }
    try {
      const today = localDate(time);
      if (fd === undefined || today !== date) {
        open(time);
        if (today !== lastPrunedDate) {
          prune(time);
          lastPrunedDate = today;
        }
      }
      if (lost !== undefined) {
        if (lost.dropped > 0) notice(time, "log records were dropped", { dropped: lost.dropped, code: lost.code });
        lost = undefined;
      }
      if (full) return;
      if (bytes + Buffer.byteLength(line) + 1 > MAX_FILE_BYTES) {
        full = true;
        notice(time, "log file size limit reached");
        return;
      }
      append(line);
    } catch (error) {
      // The caller of ctx.logger must not fail because the log cannot be written.
      release();
      lost = { at: time, dropped: (lost?.dropped ?? 0) + 1, code: errorCode(error) };
    }
  }

  mkdirSync(directory, { recursive: true });
  const started = now();
  open(started);
  try {
    prune(started);
    lastPrunedDate = date;
  } catch (error) {
    release();
    lost = { at: started, dropped: 0, code: errorCode(error) };
  }

  return {
    write,
    close() {
      closed = true;
      release();
    },
  };
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown";
}
