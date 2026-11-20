// Host plugin `logger`: the exporter that writes every Host log record to the day's file, and `log/write`.

import type { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import { startLogger } from "./exporter.ts";

export const name = "logger";
export const inject = ["platform", "rpc"];

export const Config = z.strictObject({
  /** The lowest level written to the file. */
  level: z.enum(["error", "warn", "info", "debug"]).default("info"),
  /** How many days a log file is kept. */
  retentionDays: z.number().int().min(1).max(365).default(14),
});

/** Opens the log file, writes what was logged before, and starts exporting. Throws `logger.open_failed`. */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  startLogger(ctx, config, { now: Date.now, clock: () => performance.now() });
}
