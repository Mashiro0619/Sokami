import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { isLikelyBinary } from "@sokami/text-io";
import type { DiffInput, DiffReply } from "./changes-diff-worker.ts";
import type { ComputedTextDiff } from "./diff.ts";

type ReadPair = () => Promise<Pick<DiffInput, "before" | "after"> | null>;
type Outcome = ({ binary: false } & ComputedTextDiff) | { binary: true } | null;
interface Request {
  path: string;
  countsOnly: boolean;
  read: ReadPair;
  resolve: (value: Outcome) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

// Transfer just the bytes in this view. A git batch may have other files in the same backing buffer.
function isolated(bytes: Uint8Array | null, transfers: ArrayBuffer[]): Uint8Array | null {
  if (!bytes) return null;
  const copy = new Uint8Array(bytes);
  transfers.push(copy.buffer);
  return copy;
}

/** One Worker per Host, with one active request. Queue blob reads, not decoded file bodies. */
export class ChangesDiffQueue {
  private readonly timeoutMs: number;
  private readonly foreground: Request[] = [];
  private readonly totals: Request[] = [];
  private active: Request | undefined;
  private sent = false;
  private interactive = 0;
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  private closed = false;
  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }

  compute(path: string, read: ReadPair, countsOnly: boolean, signal?: AbortSignal): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      if (this.closed) throw new Error("Changes service closed");
      signal?.throwIfAborted();
      const queue = countsOnly ? this.totals : this.foreground;
      const cancel = () => {
        if (this.active === request) {
          if (this.sent) void this.dropWorker();
          this.finish(request, null, signal?.reason);
        } else {
          const at = queue.indexOf(request);
          if (at >= 0) queue.splice(at, 1);
          reject(signal?.reason);
        }
      };
      const request: Request = {
        path,
        countsOnly,
        read,
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", cancel),
      };
      signal?.addEventListener("abort", cancel, { once: true });
      queue.push(request);
      this.pump();
    });
  }

  private pump() {
    if (this.closed || this.active) return;
    // One turn summary every four visible files keeps long reviews from starving turn completion.
    const next =
      this.interactive >= 4 && this.totals.length
        ? this.totals.shift()
        : (this.foreground.shift() ?? this.totals.shift());
    if (!next) {
      if (this.worker) this.idle = setTimeout(() => this.dropWorker(), 15_000).unref();
      return;
    }
    clearTimeout(this.idle);
    this.interactive = next.countsOnly ? 0 : this.interactive + 1;
    this.active = next;
    void this.start(next).catch((error: unknown) => this.finish(next, null, error));
  }

  private async start(request: Request) {
    const pair = await request.read();
    if (this.active !== request) return;
    if (pair === null) return this.finish(request, null);
    const { before, after } = pair;
    if ((before && isLikelyBinary(before)) || (after && isLikelyBinary(after))) {
      return this.finish(request, { binary: true });
    }
    const transfers: ArrayBuffer[] = [];
    const input: DiffInput = {
      path: request.path,
      countsOnly: request.countsOnly,
      timeoutMs: this.timeoutMs,
      before: isolated(before, transfers),
      after: isolated(after, transfers),
    };
    const worker = this.worker ?? this.open();
    worker.ref();
    worker.postMessage(input, transfers);
    this.sent = true;
  }

  private open() {
    const entry = import.meta.url.endsWith(".ts") ? "./changes-diff-worker.ts" : "./changes-diff-worker.js";
    const filename = fileURLToPath(new URL(entry, import.meta.url)).replace(
      /([\\/])app\.asar([\\/])/i,
      "$1app.asar.unpacked$2",
    );
    const worker = new Worker(filename, { execArgv: [] });
    const failed = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      if (this.active) this.finish(this.active, null, error);
    };
    worker.on("error", failed);
    worker.on("exit", (code) => failed(new Error(`Diff worker exited (${code})`)));
    worker.on("message", (reply: DiffReply) => {
      if (this.worker !== worker || !this.active) return;
      if ("error" in reply) this.finish(this.active, null, new Error(reply.error));
      else this.finish(this.active, { binary: false, ...reply });
    });
    this.worker = worker;
    return worker;
  }

  private finish(request: Request, result: Outcome, error?: unknown) {
    if (this.active !== request) return;
    this.active = undefined;
    this.sent = false;
    this.worker?.unref();
    request.cleanup();
    if (error !== undefined) request.reject(error);
    else request.resolve(result);
    this.pump();
  }

  private dropWorker() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    return worker?.terminate();
  }

  async close() {
    this.closed = true;
    const error = new Error("Changes service closed");
    if (this.active) this.finish(this.active, null, error);
    for (const request of [...this.foreground.splice(0), ...this.totals.splice(0)]) {
      request.cleanup();
      request.reject(error);
    }
    await this.dropWorker();
  }
}
