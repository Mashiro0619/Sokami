import { parentPort } from "node:worker_threads";
import { type ComputedTextDiff, computeBufferDiff } from "./diff.ts";

export interface DiffInput {
  path: string;
  before: Uint8Array | null;
  after: Uint8Array | null;
  timeoutMs: number;
  countsOnly: boolean;
}

export type DiffReply = ComputedTextDiff | { error: string };

parentPort?.on("message", ({ path, before, after, timeoutMs, countsOnly }: DiffInput) => {
  try {
    const result = computeBufferDiff(path, before, after, timeoutMs);
    // A completed turn only needs the totals. Keep the hunk payload out of the Host.
    parentPort?.postMessage(countsOnly ? { ...result, hunks: [] } : result);
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies DiffReply);
  }
});
