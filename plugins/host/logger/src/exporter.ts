// Starts the plugin: opens the file, writes the buffered records, registers the exporter and `log/write`.

import type { Context } from "@deepseek-ai/cordis";
import { readLogArgs, SokamiError } from "@sokami/contracts";
// Type only: they bring in the declarations of ctx.platform and ctx.rpc.
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import { formatLine, LEVEL_NUMBER, type Level, type LineRecord } from "./line.ts";
import { type LogFile, openLogFile } from "./log-file.ts";
import { LoggerErrorCode } from "./protocol.ts";
import { registerRpc } from "./rpc.ts";

/** The plugin's config after defaults. */
export interface LoggerConfig {
  level: Level;
  retentionDays: number;
}

/** The clocks, replaced in tests. */
export interface LoggerClocks {
  /** The wall clock, in milliseconds. */
  now: () => number;
  /** The monotonic clock of the rate limit, in milliseconds. */
  clock: () => number;
}

/** Everything `apply` does. Throws `logger.open_failed` when the directory or today's file cannot be opened. */
export function startLogger(ctx: Context, config: LoggerConfig, clocks: LoggerClocks): void {
  const directory = ctx.platform.paths().logs;
  let file: LogFile;
  try {
    file = openLogFile({ directory, retentionDays: config.retentionDays, now: clocks.now });
  } catch (error) {
    throw new SokamiError(LoggerErrorCode.openFailed, "cannot open the log file", {
      details: { path: directory },
      cause: error,
    });
  }
  const threshold = LEVEL_NUMBER[config.level];

  // Records made before this plugin started are only in Cordis's buffer. Nothing yields between this loop and
  // the registration of the exporter, so no record is lost or written twice.
  for (const message of ctx.logger.buffer) {
    if (message.level <= threshold) file.write(formatLine(hostRecord(message)));
  }

  // One cleanup, in order: stop exporting, then close the file.
  ctx.effect(() => {
    const off = ctx.logger.exporter({
      levels: { default: threshold },
      export: (message) => file.write(formatLine(hostRecord(message))),
    });
    return () => {
      off();
      file.close();
    };
  });

  registerRpc(ctx, { write: (line) => file.write(line), threshold, now: clocks.now, clock: clocks.clock });
}

function hostRecord(message: { ts: number; name: string; type: Level; args: unknown[] }): LineRecord {
  const { msg, fields } = readLogArgs(message.args);
  return { ts: message.ts, level: message.type, src: "host", name: message.name, msg, fields };
}
