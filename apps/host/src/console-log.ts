// The development-time log exporter: every Host log record as one readable line on standard output.

import type { Exporter, Message } from "@deepseek-ai/cordis";
import { readLogArgs, redact } from "@sokami/contracts";

function pad(value: number, length: number): string {
  return String(value).padStart(length, "0");
}

/** Formats one record as `<HH:mm:ss.SSS> <LEVEL> <name> <msg> <fields>`, redacted, without a trailing newline. */
export function formatRecord(message: Pick<Message, "ts" | "name" | "type" | "args">): string {
  const time = new Date(message.ts);
  const clock = `${pad(time.getHours(), 2)}:${pad(time.getMinutes(), 2)}:${pad(time.getSeconds(), 2)}.${pad(time.getMilliseconds(), 3)}`;
  const { msg, fields } = readLogArgs(message.args);
  const head = `${clock} ${message.type.toUpperCase().padEnd(5)} ${message.name} ${String(redact(msg))}`;
  if (fields === undefined) return head;
  let json: string;
  try {
    json = JSON.stringify(redact(fields));
  } catch {
    json = '{"unserializable":true}';
  }
  return `${head} ${json}`;
}

/** An exporter that writes every record, `debug` included, through `write`. */
export function consoleExporter(write: (text: string) => void): Exporter {
  return {
    // 3 is LoggerLevel.DEBUG; without it the exporter only receives info and above.
    levels: { default: 3 },
    export(message) {
      write(`${formatRecord(message)}\n`);
    },
  };
}
