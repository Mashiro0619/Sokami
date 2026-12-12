// Managed single PTY session: Windows ConPTY DLL hardening, @xterm/headless snapshot reattach,
// 16ms output coalescing with backpressure, and safe Windows process-tree teardown.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ProjectId, SessionId, TerminalId } from "@sokami/contracts";
import { SerializeAddon } from "@xterm/addon-serialize";
import xtermHeadless, { type Terminal as HeadlessTerminalType } from "@xterm/headless";
import * as pty from "node-pty";
import type { TerminalInfo, TerminalShellKind } from "./protocol.ts";
import { buildCleanPtyEnv, type ResolvedTerminalShell } from "./shells.ts";

const HeadlessTerminal = xtermHeadless.Terminal;

const COALESCE_MS = 16;
const MAX_EMIT_CHUNK_CHARS = 64 * 1024;
const HIGH_WATER_CHARS = 256 * 1024;
const LOW_WATER_CHARS = 64 * 1024;
const READY_DATAPIPE_FALLBACK_MS = 150;
const KILL_ESCALATE_MS = 1500;
const EXIT_SETTLE_POLL_MS = 200;

export interface ManagedPtyOptions {
  readonly id: TerminalId;
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly title: string;
  readonly shell: ResolvedTerminalShell;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly now: () => number;
  onData(terminalId: TerminalId, data: string): void;
  onExit(terminalId: TerminalId, info: TerminalInfo): void;
  logWarn(message: string, fields?: Record<string, unknown>): void;
}

interface InternalWindowsPty {
  _socket?: {
    once?(event: string, listener: () => void): void;
    destroy?(): void;
  };
  _agent?: {
    _inSocket?: { destroy?(): void };
    _outSocket?: { destroy?(): void };
    _conoutSocketWorker?: { dispose?(): void };
  };
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function runTaskkill(pid: number, force: boolean): Promise<void> {
  return new Promise((resolve) => {
    const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
    execFile("taskkill.exe", args, { windowsHide: true, timeout: 4000 }, () => resolve());
  });
}

let darwinSpawnHelperChecked = false;

/**
 * Upstream `node-pty@1.1.0` ships `prebuilds/darwin-{arm64,x64}/spawn-helper` as `0644`, which pnpm preserves verbatim.
 * Ensure the executable bit is present before spawning on macOS so `posix_spawnp` does not fail with EACCES.
 */
function ensureDarwinSpawnHelperExecutable(): void {
  if (darwinSpawnHelperChecked || process.platform !== "darwin") return;
  darwinSpawnHelperChecked = true;
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("node-pty/package.json");
    const pkgDir = dirname(pkgPath).replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked");
    const candidates = [
      join(pkgDir, "prebuilds", `darwin-${process.arch}`, "spawn-helper"),
      join(pkgDir, "build", "Release", "spawn-helper"),
    ];
    for (const helper of candidates) {
      if (!existsSync(helper)) continue;
      const mode = statSync(helper).mode;
      if ((mode & 0o111) === 0) {
        chmodSync(helper, 0o755);
      }
    }
  } catch {
    // Packaged read-only mounts rely on the `afterPack` hook setting 0o755 at build time.
  }
}

export class ManagedPtySession {
  readonly id: TerminalId;
  readonly projectId: ProjectId | null;
  readonly sessionId: SessionId | undefined;
  readonly title: string;
  readonly shellKind: TerminalShellKind;
  readonly shellLabel: string;
  readonly cwd: string;
  readonly createdAt: number;

  private cols: number;
  private rows: number;
  private status: "running" | "exited" = "running";
  private exitCode: number | null = null;
  private exitedAt: number | null = null;
  private readonly ptyProcess: pty.IPty;
  private readonly headless: HeadlessTerminalType;
  private readonly serializer: SerializeAddon;
  private readonly options: ManagedPtyOptions;

  private dataPipeReady = false;
  private pendingInput: string[] = [];
  private pendingResize: { cols: number; rows: number } | null = null;
  private emitQueue = "";
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private killRequested = false;
  private exitResolvers: (() => void)[] = [];
  private disposed = false;
  private dataGen = 0;

  constructor(options: ManagedPtyOptions) {
    this.options = options;
    this.id = options.id;
    this.projectId = options.projectId;
    this.sessionId = options.sessionId;
    this.title = options.title;
    this.shellKind = options.shell.kind;
    this.shellLabel = options.shell.label;
    this.cwd = options.cwd;
    this.cols = options.cols;
    this.rows = options.rows;
    this.createdAt = options.now();

    this.headless = new HeadlessTerminal({
      cols: options.cols,
      rows: options.rows,
      scrollback: 2000,
      allowProposedApi: true,
    });
    this.serializer = new SerializeAddon();
    this.headless.loadAddon(this.serializer);

    const spawnOpts: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions = {
      name: "xterm-256color",
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: buildCleanPtyEnv(),
      ...(process.platform === "win32"
        ? {
            useConpty: true,
            useConptyDll: true,
            conptyInheritCursor: false,
          }
        : {}),
    };

    ensureDarwinSpawnHelperExecutable();
    this.ptyProcess = pty.spawn(options.shell.executable, [...options.shell.args], spawnOpts);

    // Windows ConPTY datapipe startup guard: queue early writes/resizes until ready_datapipe fires (or 150ms fallback).
    const markReady = (): void => {
      if (this.dataPipeReady) return;
      this.dataPipeReady = true;
      if (this.status !== "running") return;
      if (this.pendingResize !== null) {
        const next = this.pendingResize;
        this.pendingResize = null;
        this.applyResizeNow(next.cols, next.rows);
      }
      if (this.pendingInput.length > 0) {
        const queued = this.pendingInput.splice(0, this.pendingInput.length);
        for (const chunk of queued) {
          this.writeNow(chunk);
        }
      }
    };

    const internalSocket = (this.ptyProcess as unknown as InternalWindowsPty)._socket;
    if (process.platform === "win32" && typeof internalSocket?.once === "function") {
      const fallback = setTimeout(markReady, READY_DATAPIPE_FALLBACK_MS);
      fallback.unref?.();
      internalSocket.once("ready_datapipe", () => {
        clearTimeout(fallback);
        markReady();
      });
    } else {
      markReady();
    }

    this.ptyProcess.onData((chunk) => {
      if (this.disposed) return;
      this.dataGen += 1;
      this.headless.write(chunk);
      this.enqueueOutput(chunk);
    });

    this.ptyProcess.onExit(({ exitCode }) => {
      this.finishExit(typeof exitCode === "number" ? exitCode : null);
    });
  }

  getInfo(): TerminalInfo {
    return {
      id: this.id,
      projectId: this.projectId,
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      title: this.title,
      shell: this.shellKind,
      shellLabel: this.shellLabel,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      pid: this.ptyProcess.pid,
      status: this.status,
      exitCode: this.exitCode,
      createdAt: this.createdAt,
      exitedAt: this.exitedAt,
    };
  }

  write(data: string): void {
    if (this.status !== "running" || data === "") return;
    if (!this.dataPipeReady) {
      this.pendingInput.push(data);
      return;
    }
    this.writeNow(data);
  }

  resize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    if (!this.disposed) {
      try {
        this.headless.resize(cols, rows);
      } catch {
        // Ignore resize on closing terminal.
      }
    }
    if (this.status !== "running") return;
    if (!this.dataPipeReady) {
      this.pendingResize = { cols, rows };
      return;
    }
    this.applyResizeNow(cols, rows);
  }

  /**
   * Synchronizes headless screen state with pending output and flushes all already-captured frames onto the ordered
   * RPC stream BEFORE returning the serialized snapshot — eliminating attach-time duplicate or dropped frames.
   */
  async serializeSnapshot(): Promise<string> {
    if (this.disposed) return "";
    let temporarilyPaused = false;
    try {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (attempt === 5 && !this.paused && this.status === "running") {
          temporarilyPaused = true;
          try {
            this.ptyProcess.pause();
          } catch {
            // ignore
          }
        }
        const gen = this.dataGen;
        await new Promise<void>((resolve) => {
          try {
            this.headless.write("", () => resolve());
          } catch {
            resolve();
          }
        });
        if (this.disposed) return "";
        if (this.dataGen === gen || attempt === 5) {
          this.drainEmitQueueNow();
          try {
            return this.serializer.serialize({ scrollback: 1000 });
          } catch {
            return "";
          }
        }
      }
      return "";
    } finally {
      if (temporarilyPaused && !this.paused && this.status === "running") {
        try {
          this.ptyProcess.resume();
        } catch {
          // ignore
        }
      }
    }
  }

  /** Gracefully terminates the PTY process tree on Windows, escalating to `/F` and releasing ConPTY worker handles. */
  async kill(): Promise<boolean> {
    if (this.status === "exited") {
      this.releaseWindowsHandles();
      return false;
    }
    const pid = this.ptyProcess.pid;
    if (!this.killRequested) {
      this.killRequested = true;
      if (process.platform === "win32" && pid > 0) {
        void runTaskkill(pid, false).then(() => {
          if (this.status === "running" && isProcessAlive(pid)) {
            const escalate = setTimeout(() => {
              if (this.status === "running") {
                void runTaskkill(pid, true).finally(() => {
                  this.safePtyKill();
                  this.settleExitIfGone();
                });
              }
            }, KILL_ESCALATE_MS);
            escalate.unref?.();
          } else {
            this.safePtyKill();
            this.settleExitIfGone();
          }
        });
      } else {
        this.safePtyKill();
      }

      // Poll settleExitIfGone in case Windows ConPTY drops the final exit event during abrupt teardown.
      const poll = setInterval(() => {
        if (this.status === "exited") {
          clearInterval(poll);
          return;
        }
        this.settleExitIfGone();
      }, EXIT_SETTLE_POLL_MS);
      poll.unref?.();
      this.waitForExit().finally(() => clearInterval(poll));
    }

    await Promise.race([
      this.waitForExit(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, KILL_ESCALATE_MS + 1000);
        timer.unref?.();
      }),
    ]);
    if (this.status === "running") {
      this.safePtyKill();
      this.finishExit(null);
    }
    this.releaseWindowsHandles();
    return true;
  }

  /** Kills the process if still running and releases headless terminal memory and Windows ConPTY worker threads. */
  async close(): Promise<void> {
    if (this.status === "running") {
      await this.kill();
    } else {
      this.safePtyKill();
      this.releaseWindowsHandles();
    }
    this.disposeHeadless();
  }

  private safePtyKill(): void {
    try {
      this.ptyProcess.kill();
    } catch {
      // Ignore already-closed socket/handle.
    }
  }

  /**
   * Workaround for upstream `node-pty@1.1.0` `useConptyDll: true`: `WindowsPtyAgent.kill()` only calls
   * `_conoutSocketWorker.dispose()` inside `_outSocket.on('data')`, so if the shell already exited with no trailing
   * output, the ConPTY worker thread and pipe sockets stay ref'd forever. Explicitly releasing them after exit
   * guarantees clean Host shutdown and zero leaked handles.
   */
  private releaseWindowsHandles(): void {
    if (process.platform !== "win32") return;
    const internal = this.ptyProcess as unknown as InternalWindowsPty;
    try {
      internal._agent?._conoutSocketWorker?.dispose?.();
    } catch {
      // Ignore already disposed worker.
    }
    try {
      internal._agent?._inSocket?.destroy?.();
    } catch {
      // Ignore.
    }
    try {
      internal._agent?._outSocket?.destroy?.();
    } catch {
      // Ignore.
    }
    try {
      internal._socket?.destroy?.();
    } catch {
      // Ignore.
    }
  }

  private waitForExit(): Promise<void> {
    if (this.status === "exited") return Promise.resolve();
    return new Promise((resolve) => {
      this.exitResolvers.push(resolve);
    });
  }

  private settleExitIfGone(): void {
    if (this.status === "exited") return;
    if (!isProcessAlive(this.ptyProcess.pid)) {
      this.finishExit(null);
    }
  }

  private writeNow(data: string): void {
    try {
      this.ptyProcess.write(data);
    } catch (error) {
      this.options.logWarn("pty write failed", { terminalId: this.id, error });
    }
  }

  private applyResizeNow(cols: number, rows: number): void {
    try {
      this.ptyProcess.resize(cols, rows);
    } catch (error) {
      this.options.logWarn("pty resize failed", { terminalId: this.id, cols, rows, error });
    }
  }

  private enqueueOutput(chunk: string): void {
    this.emitQueue += chunk;
    if (!this.paused && this.emitQueue.length >= HIGH_WATER_CHARS) {
      this.paused = true;
      try {
        this.ptyProcess.pause();
      } catch {
        // Ignore if already exiting.
      }
    }
    if (this.emitTimer !== null) return;
    this.emitTimer = setTimeout(() => this.flushOutput(), COALESCE_MS);
    this.emitTimer.unref?.();
  }

  /** Synchronously drains all buffered `emitQueue` frames immediately (used before attach snapshot and exit). */
  private drainEmitQueueNow(): void {
    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    while (this.emitQueue.length > 0) {
      const slice = this.emitQueue.slice(0, MAX_EMIT_CHUNK_CHARS);
      this.emitQueue = this.emitQueue.slice(slice.length);
      this.options.onData(this.id, slice);
    }
    if (this.paused && this.status === "running") {
      this.paused = false;
      try {
        this.ptyProcess.resume();
      } catch {
        // Ignore if exited.
      }
    }
  }

  private flushOutput(): void {
    this.emitTimer = null;
    if (this.emitQueue.length === 0) return;

    const slice =
      this.emitQueue.length > MAX_EMIT_CHUNK_CHARS ? this.emitQueue.slice(0, MAX_EMIT_CHUNK_CHARS) : this.emitQueue;
    this.emitQueue = this.emitQueue.slice(slice.length);
    this.options.onData(this.id, slice);

    if (this.paused && this.emitQueue.length <= LOW_WATER_CHARS) {
      this.paused = false;
      try {
        this.ptyProcess.resume();
      } catch {
        // Ignore if exited.
      }
    }
    if (this.emitQueue.length > 0) {
      this.emitTimer = setTimeout(() => this.flushOutput(), COALESCE_MS);
      this.emitTimer.unref?.();
    }
  }

  private finishExit(exitCode: number | null): void {
    if (this.status === "exited") return;
    this.status = "exited";
    this.exitCode = exitCode;
    this.exitedAt = this.options.now();
    // Drain any buffered output BEFORE notifying exit so the client receives the final prompt/error lines.
    this.drainEmitQueueNow();
    this.pendingInput.length = 0;

    const resolvers = this.exitResolvers.splice(0, this.exitResolvers.length);
    for (const resolve of resolvers) resolve();
    this.releaseWindowsHandles();
    this.options.onExit(this.id, this.getInfo());
  }

  private disposeHeadless(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    try {
      this.serializer.dispose();
    } catch {
      // Ignore.
    }
    try {
      this.headless.dispose();
    } catch {
      // Ignore.
    }
  }
}
