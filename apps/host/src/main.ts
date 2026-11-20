// Host process entry: the only file that touches `process`. Wires the parent port and stdio into runHost().

import { writeSync } from "node:fs";
import { inspect } from "node:util";
import { redact } from "@sokami/contracts";
import hostEntries from "@sokami/profile-desktop/host";
import { portTransport } from "@sokami/rpc/node";
// Type only: it brings in the declaration of `process.parentPort`. The Host never loads Electron's API.
import type { MessagePortMain } from "electron";
import { runHost } from "./host.ts";

function exitWith(headline: string): (error: unknown) => void {
  return (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : inspect(error);
    const text = `sokami-host: ${headline}\n${detail}\n`;
    const safe = redact(text);
    // Synchronous, so the text is out before the process ends. No cleanup: the process state is not trustworthy.
    writeSync(2, typeof safe === "string" ? safe : text);
    process.exit(1);
  };
}

process.on("uncaughtException", exitWith("uncaught exception"));
process.on("unhandledRejection", exitWith("unhandled rejection"));

const parentPort = process.parentPort;
if (parentPort === undefined) {
  throw new Error("sokami-host must be started with utilityProcess.fork()");
}

runHost(
  {
    onMessage(listener) {
      parentPort.on("message", (event) => {
        listener(
          event.data,
          event.ports.map((port: MessagePortMain) => portTransport(port)),
        );
      });
    },
    writeStdout(text) {
      process.stdout.write(text);
    },
  },
  hostEntries,
);
