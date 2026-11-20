// `log/write`: the params schema, the per-connection rate limit, and the handler that writes the page's entries.

import type { Context } from "@deepseek-ai/cordis";
import type { ParamsOf } from "@sokami/contracts";
import { z } from "zod";
import { formatLine, LEVEL_NUMBER } from "./line.ts";

/** The length of one rate-limit window. */
export const RATE_WINDOW_MS = 10_000;

/** How many entries one connection may have written per window. */
export const RATE_LIMIT = 200;

const MAX_FIELDS_LENGTH = 8192;

const entrySchema = z.strictObject({
  ts: z.number().int().positive(),
  level: z.enum(["warn", "error"]),
  name: z.string().min(1).max(64),
  msg: z.string().min(1).max(2000),
  fields: z
    .record(z.string(), z.json())
    .refine((fields) => JSON.stringify(fields).length <= MAX_FIELDS_LENGTH, "serialized fields are too long")
    .exactOptional(),
});

/** The params schema of `log/write`. */
export const logWriteSchema: z.ZodType<ParamsOf<"log/write">> = z.strictObject({
  entries: z.array(entrySchema).min(1).max(50),
});

/** Decides, entry by entry, whether a connection is still within its rate limit. */
export interface RateLimiter {
  /** `true` when the entry may be written. */
  take(connection: string): boolean;
}

/**
 * A fixed window per connection: the first accepted entry opens it, `RATE_LIMIT` entries fit into it, and the
 * first entry after its end opens the next one. `onDropped` reports how many entries a connection lost, right
 * before that connection's next accepted entry; a connection that sent nothing more is reported when another
 * one opens a window, so that no count is kept forever.
 */
export function createRateLimiter(
  clock: () => number,
  onDropped: (connection: string, dropped: number) => void,
): RateLimiter {
  const windows = new Map<string, { start: number; accepted: number; dropped: number }>();
  return {
    take(connection) {
      const time = clock();
      const current = windows.get(connection);
      if (current !== undefined && time - current.start < RATE_WINDOW_MS) {
        if (current.accepted >= RATE_LIMIT) {
          current.dropped += 1;
          return false;
        }
        current.accepted += 1;
        return true;
      }
      for (const [id, window] of windows) {
        if (time - window.start < RATE_WINDOW_MS) continue;
        windows.delete(id);
        if (window.dropped > 0) onDropped(id, window.dropped);
      }
      windows.set(connection, { start: time, accepted: 1, dropped: 0 });
      return true;
    },
  };
}

export interface LogWriteOptions {
  /** Appends one formatted line to the log file. */
  write(line: string): void;
  /** The numeric level of the plugin's `level`: entries above it are not written. */
  threshold: number;
  /** The wall clock, in milliseconds. */
  now: () => number;
  /** The monotonic clock of the rate limit, in milliseconds. */
  clock: () => number;
}

/** Registers `log/write`. The handler is synchronous: when it returns, the accepted entries are written. */
export function registerRpc(ctx: Context, options: LogWriteOptions): void {
  const { write, threshold, now } = options;
  const limiter = createRateLimiter(options.clock, (connection, dropped) => {
    write(
      formatLine({
        ts: now(),
        level: "warn",
        src: "host",
        name: "logger",
        msg: "desktop log entries dropped",
        fields: { connection, dropped },
      }),
    );
  });
  ctx.rpc.method("log/write", {
    params: logWriteSchema,
    handler: ({ entries }, call) => {
      for (const entry of entries) {
        if (LEVEL_NUMBER[entry.level] > threshold) continue;
        if (!limiter.take(call.connection)) continue;
        // What the page sent is data: it is redacted like any record and marked with where it came from.
        write(formatLine({ ...entry, src: "desktop", conn: call.connection }));
      }
      return {};
    },
  });
}
