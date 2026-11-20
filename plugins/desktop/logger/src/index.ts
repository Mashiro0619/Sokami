// Desktop plugin `logger`: prints the page's log records to the console and forwards warnings and errors to the Host.

import type { Context, Message } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.host.
import type {} from "@sokami/desktop-connection";
import { z } from "zod";
import { type RecordParts, readRecord, redactParts, toLogEntry } from "./entry.ts";
import { createForwarder } from "./forwarder.ts";

export const name = "logger";
export const inject = ["host"];

export const Config = z.strictObject({
  /** The lowest level printed to the console. Warnings and errors are forwarded whatever it is. */
  level: z.enum(["error", "warn", "info", "debug"]).default("info"),
});

// Cordis's numeric levels. `LoggerLevel` is a const enum, so the numbers are repeated here.
const LEVEL_NUMBER = { error: 0, warn: 1, info: 2, debug: 3 } as const;

/** Prints what was logged before, then exports every record to the console and the forwarding queue. */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const threshold = LEVEL_NUMBER[config.level];
  const forwarder = createForwarder({
    host: ctx.host,
    setTimer(run, ms) {
      const id = window.setTimeout(run, ms);
      return () => window.clearTimeout(id);
    },
    // Not through ctx.logger: a failure to forward must not produce a record to forward.
    printFailure: (error) => console.warn("[logger] log forwarding failed", error),
  });

  function handle(message: Pick<Message, "ts" | "name" | "type" | "level" | "args">): void {
    try {
      const parts = readRecord(message.args);
      if (message.level <= threshold) print(message.type, message.name, parts);
      if (message.type === "warn" || message.type === "error") {
        forwarder.push(toLogEntry({ ts: message.ts, level: message.type, name: message.name, ...parts }));
      }
    } catch (error) {
      // The caller of ctx.logger must not fail because of its exporter.
      console.error("[logger] exporter failed", error);
    }
  }

  // The browser prints these itself, so they only go to the Host. No preventDefault().
  function forwardUncaught(msg: string, fields: Record<string, unknown>): void {
    try {
      forwarder.push(toLogEntry({ ts: Date.now(), level: "error", name: "window", ...redactParts(msg, fields) }));
    } catch (error) {
      console.error("[logger] window listener failed", error);
    }
  }
  const onError = (event: ErrorEvent): void =>
    forwardUncaught("uncaught error", {
      error: event.error,
      message: event.message,
      source: event.filename,
      line: event.lineno,
      column: event.colno,
    });
  const onRejection = (event: PromiseRejectionEvent): void =>
    forwardUncaught("unhandled rejection", { error: event.reason });

  // Records made before this plugin started are only in Cordis's buffer. Nothing yields between this loop and
  // the registration of the exporter, so no record is lost or handled twice.
  for (const message of ctx.logger.buffer) handle(message);

  // One cleanup, in order: stop receiving, then send what is left.
  ctx.effect(() => {
    // At least `warn`, so that warnings are forwarded when the console only shows errors.
    const offExporter = ctx.logger.exporter({ levels: { default: Math.max(threshold, 1) }, export: handle });
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    // Called right away while connected: the entries of the buffer go out as the first batch.
    const offConnected = ctx.host.onConnected(() => forwarder.connected());
    return async () => {
      offExporter();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      offConnected();
      await forwarder.flush();
    };
  });
}

function print(type: Message["type"], name: string, parts: RecordParts): void {
  const text = `[${name}] ${parts.msg}`;
  if (parts.fields === undefined) console[type](text);
  else console[type](text, parts.fields);
}
