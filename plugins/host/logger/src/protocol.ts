// The Host plugin's contract with the GUI: the method that forwards the page's warnings and errors. Types and constants only.

import type { JsonObject } from "@sokami/contracts";

/** One warning or error the page recorded, as the desktop `logger` forwards it. */
export interface LogEntry {
  /** When the page recorded it, in milliseconds. */
  ts: number;
  level: "warn" | "error";
  /** The logger's name, usually the desktop plugin's name. */
  name: string;
  msg: string;
  fields?: JsonObject;
}

declare module "@sokami/contracts" {
  interface Methods {
    "log/write": { params: { entries: LogEntry[] }; result: Record<string, never> };
  }
}

/** `code` values of the `SokamiError` this plugin throws. */
export const LoggerErrorCode = {
  openFailed: "logger.open_failed",
} as const;
export type LoggerErrorCode = (typeof LoggerErrorCode)[keyof typeof LoggerErrorCode];
