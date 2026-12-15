import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
import { FileCatalog, FileNameDecoder } from "./file-index-engine.ts";
import type { FileIndexResult, IndexMessage, IndexOptions, IndexReply } from "./find-files.ts";

type Request = Extract<IndexMessage, { type: "search" }>;
const port = parentPort;
if (!port) throw new Error("A file index must run in a worker");
const limits = workerData as IndexOptions;
const cache = new Map<string, Snapshot>();
const pending = new Map<number, () => void>();
const MAX_AGE_MS = 5 * 60 * 1000;

class Snapshot {
  readonly catalog = new FileCatalog();
  readonly sessions = new Set<string>();
  readonly projects = new Set<string>();
  readonly done = Promise.withResolvers<void>();
  readonly preview = Promise.withResolvers<void>();
  readonly root: string;
  readonly child;
  users = 0;
  expires = 0;
  partial: FileIndexResult["partial"];
  error: string | undefined;
  idle: NodeJS.Timeout | undefined;
  closed = false;

  constructor(root: string) {
    this.root = root;
    const child = spawn(
      limits.binary,
      [
        "--files",
        "--hidden",
        "--null",
        "--no-require-git",
        "--glob",
        "!.git",
        "--glob",
        "!node_modules",
        "--glob",
        "!.references",
        "--color",
        "never",
      ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    this.child = child;
    let stderr = "";
    const decoder = new FileNameDecoder();
    const stop = (reason: "timeout" | "budget") => {
      if (this.closed || this.partial) return;
      this.partial = reason;
      child.kill();
    };
    const timeout = setTimeout(() => stop("timeout"), limits.timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8", 0, 2048 - stderr.length);
    });
    child.on("error", (err) => {
      this.error = err.message;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closed || this.partial || this.error) return;
      try {
        if (!this.catalog.addBatch(decoder.push(chunk), () => makeRoom(this), limits.budgetBytes)) stop("budget");
        if (this.catalog.bytes >= 1024 * 1024) this.preview.resolve();
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
        child.kill();
      }
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (this.closed) return;
      if (!this.partial && !this.error) {
        // rg returns 1 for an empty set of files. No unterminated name ever enters the index.
        if (code !== 0 && code !== 1) this.error = stderr.trim() || `ripgrep failed (${signal ?? code})`;
        else if (!decoder.complete()) this.error = "Incomplete filename from ripgrep";
      }
      this.expires = Date.now() + MAX_AGE_MS;
      this.done.resolve();
      if (this.error) this.drop();
      else if (!this.closed) {
        this.touchIdle();
      }
    });
  }

  touchIdle(): void {
    if (this.closed || !this.expires) return;
    this.expires = Date.now() + MAX_AGE_MS;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.drop(), MAX_AGE_MS);
  }

  drop(): void {
    if (this.closed) return;
    this.closed = true;
    if (cache.get(this.root) === this) cache.delete(this.root);
    clearTimeout(this.idle);
    if (!this.expires) this.child.kill();
    this.catalog.close();
    this.done.resolve();
  }
}

function evictUnused(active: Snapshot | undefined): boolean {
  for (const entry of cache.values()) {
    if (entry !== active && !entry.users) {
      entry.drop();
      return true;
    }
  }
  return false;
}

function makeRoom(active: Snapshot): boolean {
  let bytes = 0;
  for (const entry of cache.values()) bytes += entry.catalog.bytes;
  if (bytes <= limits.budgetBytes) return true;
  return evictUnused(active) && makeRoom(active);
}

function acquire(request: Request): Snapshot {
  const { root, query, project, session } = request;
  let entry = cache.get(root);
  if (entry?.expires && (entry.expires < Date.now() || query.refresh)) {
    entry.drop();
    entry = undefined;
  }
  if (!entry) {
    if (cache.size >= limits.maxRoots && !evictUnused(undefined)) throw new Error("File index is busy. Retry shortly.");
    entry = new Snapshot(root);
  }
  cache.delete(root);
  cache.set(root, entry);
  if (project) entry.projects.add(project);
  if (session) entry.sessions.add(session);
  if (!entry.expires) clearTimeout(entry.idle);
  else entry.touchIdle();
  entry.users++;
  return entry;
}

async function search(request: Request): Promise<FileIndexResult> {
  const { id, cancelled, query } = request;
  const entry = acquire(request);
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!entry.expires) {
      const wait = Promise.withResolvers<void>();
      pending.set(id, wait.resolve);
      if (query.preview) timer = setTimeout(wait.resolve, 75);
      await Promise.race([entry.done.promise, wait.promise, ...(query.preview ? [entry.preview.promise] : [])]);
    }
    if (entry.error) throw new Error(entry.error);
    if (entry.closed) throw new Error("Workspace changed while indexing");
    if (Atomics.load(cancelled, 0)) throw new Error("Query cancelled");
    const ranked = entry.catalog.search(query, cancelled);
    const partial = entry.expires ? entry.partial : "indexing";
    return partial ? { ...ranked, partial, truncated: true } : ranked;
  } finally {
    clearTimeout(timer);
    pending.delete(id);
    entry.users--;
    // Keep a cold scan alive across a debounce interval, but stop abandoned enumeration.
    if (!entry.users && !entry.expires && !entry.closed) entry.idle = setTimeout(() => entry.drop(), 350);
  }
}

port.on("message", (message: IndexMessage) => {
  switch (message.type) {
    case "search": {
      const { id, cancelled } = message;
      if (Atomics.load(cancelled, 0)) return;
      const reply = (result: IndexReply) => {
        if (!Atomics.load(cancelled, 0)) port.postMessage(result);
      };
      void search(message).then(
        (result) => reply({ id, result }),
        (error) => reply({ id, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    case "cancel":
      pending.get(message.id)?.();
      return;
    case "invalidate":
      for (const entry of cache.values()) {
        if (
          message.root !== entry.root &&
          !(message.session && entry.sessions.has(message.session)) &&
          !(message.project && entry.projects.has(message.project))
        )
          continue;
        if (message.removed && entry.expires) {
          entry.catalog.removePath(message.removed);
          entry.touchIdle();
        } else if (message.added && entry.expires) {
          entry.catalog.upsertFile(message.added);
          entry.touchIdle();
        } else {
          entry.drop();
        }
      }
      return;
    case "close":
      for (const entry of cache.values()) entry.drop();
      port.close();
      return;
  }
});
