// One lazily started filename worker per Host. No worktree paths or file bodies are sent to the renderer here.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { SokamiError } from "@sokami/contracts";
import { rgPath } from "@vscode/ripgrep";
import { WorkspaceErrorCode, type WorkspaceSearchStatus } from "./protocol.ts";

const ASAR_SEGMENT_RE = /([\\/])app\.asar([\\/])/i;

function resolveRipgrepBinary(): string {
  if (ASAR_SEGMENT_RE.test(rgPath)) {
    const unpacked = rgPath.replace(ASAR_SEGMENT_RE, "$1app.asar.unpacked$2");
    if (existsSync(unpacked)) return unpacked;
    return "rg";
  }
  return existsSync(rgPath) ? rgPath : "rg";
}

export interface FileIndexQuery {
  kind: "quick" | "mention";
  query: string;
  limit: number;
  dirPrefix?: string;
  preview?: boolean;
  refresh?: boolean;
}

export interface IndexedPath {
  kind: "file" | "dir";
  path: string;
}

export interface FileIndexResult extends WorkspaceSearchStatus {
  entries: IndexedPath[];
}

export type IndexMessage =
  | {
      type: "search";
      id: number;
      root: string;
      project: string | null;
      session?: string;
      query: FileIndexQuery;
      cancelled: Int32Array;
    }
  | { type: "invalidate"; root?: string; project?: string; session?: string; removed?: string; added?: string }
  | { type: "cancel"; id: number }
  | { type: "close" };

export type IndexReply = { id: number; result: FileIndexResult } | { id: number; error: string };

interface Pending {
  settle(reply: IndexReply): void;
}

export interface IndexOptions {
  binary: string;
  budgetBytes: number;
  maxRoots: number;
  timeoutMs: number;
  idleMs: number;
}

export class WorkspaceFileIndex {
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  private next = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly options: IndexOptions;

  constructor(limits?: Partial<IndexOptions>) {
    this.options = {
      binary: resolveRipgrepBinary(),
      budgetBytes: 320 * 1024 * 1024,
      maxRoots: 6,
      timeoutMs: 30000,
      idleMs: 30000,
      ...limits,
    };
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    const entry = import.meta.url.endsWith(".ts") ? "./file-index-worker.ts" : "./file-index-worker.js";
    const filename = fileURLToPath(new URL(entry, import.meta.url)).replace(ASAR_SEGMENT_RE, "$1app.asar.unpacked$2");
    const worker = new Worker(filename, {
      workerData: this.options,
      execArgv: [],
    });
    const failed = (error: string) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const [id, call] of this.pending) call.settle({ id, error });
    };
    worker.on("error", (error) => failed(error.message));
    worker.on("exit", (code) => failed(`File index exited (${code})`));
    worker.on("message", (reply: IndexReply) => this.pending.get(reply.id)?.settle(reply));
    this.worker = worker;
    return worker;
  }

  async search(
    root: string,
    scope: { project: string | null; session?: string },
    query: FileIndexQuery,
    signal?: AbortSignal,
  ): Promise<FileIndexResult> {
    signal?.throwIfAborted();
    clearTimeout(this.idle);
    const worker = this.start();
    const id = ++this.next;
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    worker.ref();
    return new Promise<FileIndexResult>((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        if (!this.pending.size && this.worker === worker) {
          worker.unref();
          // Closing a database alone leaves V8's allocated heap in a long-lived worker.
          this.idle = setTimeout(() => {
            if (this.worker !== worker || this.pending.size) return;
            this.worker = undefined;
            worker.postMessage({ type: "close" } satisfies IndexMessage);
          }, this.options.idleMs);
          this.idle.unref();
        }
      };
      const abort = () => {
        Atomics.store(cancelled, 0, 1);
        worker.postMessage({ type: "cancel", id } satisfies IndexMessage);
        finish();
        reject(signal?.reason);
      };
      this.pending.set(id, {
        settle(reply) {
          finish();
          if ("error" in reply) reject(new SokamiError(WorkspaceErrorCode.ioFailed, reply.error));
          else resolve(reply.result);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      worker.postMessage({ type: "search", id, root, ...scope, query, cancelled } satisfies IndexMessage);
    });
  }

  invalidate(target: Omit<Extract<IndexMessage, { type: "invalidate" }>, "type">): void {
    this.worker?.postMessage({ type: "invalidate", ...target } satisfies IndexMessage);
  }

  async dispose(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    if (!worker) return;
    worker.ref();
    const stopped = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
    worker.postMessage({ type: "close" } satisfies IndexMessage);
    await stopped;
  }
}
