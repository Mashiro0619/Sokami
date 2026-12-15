import { setImmediate as yieldToHost } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { SearchIndexDb } from "./index-db.ts";

// Worker threads cannot use Electron's ASAR resolver. The only input is our database path.
// Domain writes stay on the owner connection. This connection only copies committed WAL pages.
const script = `
  const { DatabaseSync } = require("node:sqlite");
  const { parentPort, workerData } = require("node:worker_threads");
  const db = new DatabaseSync(workerData, { allowExtension: false, timeout: 5000 });
  db.exec("PRAGMA synchronous=NORMAL");
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  parentPort.on("message", (msg) => {
    if (msg === "close") {
      try { db.close(); } catch {}
      parentPort.close();
      return;
    }
    parentPort.postMessage(checkpoint.get());
  });
`;

/** Pace long rebuilds. Never let an unbounded WAL accumulate behind a slow checkpoint. */
export class SearchCheckpoint {
  private worker: Worker | undefined;
  private pending: (() => void) | undefined;
  private pages = 0;
  private active = false;
  private disabled = false;
  private readonly db: SearchIndexDb;
  private readonly warn: (message: string, fields: Record<string, unknown>) => void;

  constructor(db: SearchIndexDb, warn: (message: string, fields: Record<string, unknown>) => void) {
    this.db = db;
    this.warn = warn;
  }

  start() {
    if (this.disabled || this.db.dbPath === ":memory:") return;
    this.db.setBackgroundCheckpoint(true);
    this.active = true;
  }

  async pause(): Promise<void> {
    if (!this.active || ++this.pages < 12) return yieldToHost();
    this.pages = 0;
    if (!this.worker) {
      try {
        const worker = new Worker(script, { eval: true, execArgv: [], workerData: this.db.dbPath });
        this.worker = worker;
        worker.on("error", (error) => this.failed(worker, error));
        worker.on("exit", (code) => this.failed(worker, new Error(`Search checkpoint worker exited (${code})`)));
        worker.on("message", () => {
          if (this.worker === worker) this.release();
        });
      } catch (error) {
        this.disabled = true;
        this.stop();
        this.warn("could not start background search checkpoint", { error: String(error) });
        return yieldToHost();
      }
    }
    const worker = this.worker;
    await new Promise<void>((resolve) => {
      this.pending = resolve;
      worker.postMessage(null);
    });
  }

  private release() {
    this.pending?.();
    this.pending = undefined;
  }

  private failed(worker: Worker, error: Error) {
    if (this.worker !== worker) return;
    this.disabled = true;
    this.stop();
    this.warn("background search checkpoint failed, using SQLite automatic checkpoints", { error: String(error) });
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.pages = 0;
    const worker = this.worker;
    this.worker = undefined;
    this.release();
    if (worker) {
      try {
        worker.postMessage("close");
      } catch {
        // Ignore if worker channel is already closed.
      }
      const killTimer = setTimeout(() => {
        void worker.terminate();
      }, 500);
      killTimer.unref?.();
      worker.once("exit", () => clearTimeout(killTimer));
    }
    this.db.setBackgroundCheckpoint(false);
  }
}
