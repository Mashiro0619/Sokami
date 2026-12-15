// Managed single PTY session: Windows ConPTY DLL hardening, @xterm/headless snapshot reattach,
// 16ms output coalescing with backpressure, and safe Windows process-tree teardown.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { type ProjectId, type SessionId, SokamiError, type TerminalId } from "@sokami/contracts";
import { attachProcessTreeGuard, type ProcessTreeGuard } from "@sokami/process-tree";
import { SerializeAddon } from "@xterm/addon-serialize";
import xtermHeadless, { type Terminal as HeadlessTerminalType } from "@xterm/headless";
import * as pty from "node-pty";
import { TerminalErrorCode, type TerminalInfo, type TerminalShellKind } from "./protocol.ts";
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
  onData(terminalId: TerminalId, data: string, seq: number): void;
  onUpdated(info: TerminalInfo): void;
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
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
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
  private status: TerminalInfo["status"] = "running";
  private exitCode: number | null = null;
  private exitedAt: number | null = null;
  private readonly ptyProcess: pty.IPty;
  private readonly treeGuard: ProcessTreeGuard;
  private readonly headless: HeadlessTerminalType;
  private readonly serializer: SerializeAddon;
  private readonly options: ManagedPtyOptions;

  private readonly ready = Promise.withResolvers<void>();
  private readonly exited = Promise.withResolvers<void>();
  private readonly pendingSnapshots = new Set<(error: Error) => void>();
  private seq = 0;
  private emitQueue = "";
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private attachedClients = 0;
  private stopping: Promise<boolean> | null = null;
  private ptyKilled = false;
  private disposed = false;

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
    // Answer xterm DSR/DA terminal queries when no GUI client is attached so offscreen TUIs (Vim, etc.) never hang (F-P1-47).
    this.headless.onData((response) => {
      if (this.disposed || this.status !== "running" || this.attachedClients > 0 || response === "") return;
      void this.write(response).catch(() => {});
    });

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
    this.treeGuard = attachProcessTreeGuard(this.ptyProcess.pid > 0 ? this.ptyProcess.pid : undefined, {
      warn: (message, fields) => options.logWarn(message, { terminalId: this.id, ...fields }),
      isExited: () => this.exitedAt !== null,
    });

    // Windows ConPTY datapipe startup guard: queue early writes/resizes until ready_datapipe fires (or 150ms fallback).
    const internalSocket = (this.ptyProcess as unknown as InternalWindowsPty)._socket;
    if (process.platform === "win32" && typeof internalSocket?.once === "function") {
      const fallback = setTimeout(this.ready.resolve, READY_DATAPIPE_FALLBACK_MS);
      fallback.unref?.();
      internalSocket.once("ready_datapipe", () => {
        clearTimeout(fallback);
        this.ready.resolve();
      });
    } else {
      this.ready.resolve();
    }

    this.ptyProcess.onData((chunk) => {
      if (this.disposed) return;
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

  setAttachedClients(count: number): void {
    this.attachedClients = Math.max(0, count);
  }

  async write(data: string): Promise<void> {
    await this.ready.promise;
    if (this.status !== "running") {
      throw new SokamiError(TerminalErrorCode.stopped, "The terminal is no longer accepting input");
    }
    if (data !== "") this.ptyProcess.write(data);
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.ready.promise;
    if (this.disposed) throw new SokamiError(TerminalErrorCode.notFound, "Terminal was closed");
    if (cols === this.cols && rows === this.rows) return;
    if (this.status === "running") this.ptyProcess.resize(cols, rows);
    this.headless.resize(cols, rows);
    this.cols = cols;
    this.rows = rows;
  }

  /** Flush exactly the frames before this parser barrier. Later frames have a higher sequence
   * even if the renderer receives them before the attach response. */
  async serializeSnapshot(): Promise<{ snapshot: string; seq: number }> {
    if (this.disposed) throw new SokamiError(TerminalErrorCode.notFound, "Terminal was closed");
    this.drainEmitQueueNow();
    const seq = this.seq;
    const result = Promise.withResolvers<{ snapshot: string; seq: number }>();
    this.pendingSnapshots.add(result.reject);
    try {
      this.headless.write("", () => {
        if (this.disposed) return;
        try {
          result.resolve({ snapshot: this.serializer.serialize({ scrollback: 2000 }), seq });
        } catch (error) {
          result.reject(error);
        }
      });
      return await result.promise;
    } finally {
      this.pendingSnapshots.delete(result.reject);
    }
  }

  async kill(): Promise<boolean> {
    if (this.status === "exited") return false;
    if (this.stopping === null) {
      this.status = "stopping";
      this.stopping = this.stopAndWait().finally(() => {
        this.stopping = null;
        if (this.status !== "exited") {
          this.status = "unconfirmed";
          this.options.onUpdated(this.getInfo());
        }
      });
      if (this.exitedAt === null) this.options.onUpdated(this.getInfo());
    }
    return this.stopping;
  }

  private async stopAndWait(): Promise<boolean> {
    const pid = this.ptyProcess.pid;
    const windows = process.platform === "win32" && pid > 0;
    const poll = setInterval(() => this.settleExitIfGone(), EXIT_SETTLE_POLL_MS);
    try {
      if (windows) await Promise.race([runTaskkill(pid, false), this.exited.promise]);
      else this.safePtyKill();
      await this.waitForExit(KILL_ESCALATE_MS);
      if (this.exitedAt === null) {
        if (windows) {
          this.treeGuard.terminate();
          this.safePtyKill();
          if (this.exitedAt === null) {
            await Promise.race([runTaskkill(pid, true), this.exited.promise]);
          }
        } else {
          this.safePtyKill("SIGKILL");
        }
        await this.waitForExit(1000);
      }
      if (this.exitedAt === null) {
        throw new SokamiError(TerminalErrorCode.stopUnconfirmed, "Terminal process exit was not confirmed", {
          details: { terminalId: this.id, pid },
        });
      }
      return true;
    } finally {
      clearInterval(poll);
    }
  }

  /** Kills the process if still running and releases headless terminal memory and Windows ConPTY worker threads. */
  async close(): Promise<void> {
    try {
      if (this.status !== "exited") {
        await this.kill();
      }
    } finally {
      this.treeGuard.close();
      this.releaseWindowsHandles();
      this.disposeHeadless();
    }
  }

  private safePtyKill(signal?: string): void {
    const pid = this.ptyProcess.pid;
    if (process.platform === "win32") {
      if (this.ptyKilled) return;
      this.ptyKilled = true;
    } else if (this.exitedAt === null && pid > 0) {
      // Kill the entire POSIX process group (only while shell PID is still un-reaped to avoid recycled-PID kills).
      try {
        process.kill(-pid, (signal ?? "SIGTERM") as NodeJS.Signals);
      } catch {
        // Ignore ESRCH/EPERM; fall through to `ptyProcess.kill()` so master fd closes cleanly.
      }
    }
    try {
      this.ptyProcess.kill(signal);
    } catch (error) {
      if (this.status !== "exited") this.options.logWarn("PTY kill failed", { terminalId: this.id, error });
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

  private async waitForExit(timeoutMs: number): Promise<void> {
    if (this.status === "exited") return;
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, timeoutMs);
    try {
      await Promise.race([this.exited.promise, deadline.promise]);
      this.settleExitIfGone();
    } finally {
      clearTimeout(timer);
    }
  }

  private settleExitIfGone(): void {
    if (this.status === "exited") return;
    if (!isProcessAlive(this.ptyProcess.pid)) {
      this.finishExit(null);
    }
  }

  private emitFrame(): void {
    let end = Math.min(this.emitQueue.length, MAX_EMIT_CHUNK_CHARS);
    if (end < this.emitQueue.length && /[\uD800-\uDBFF]/u.test(this.emitQueue.charAt(end - 1))) end--;
    const data = this.emitQueue.slice(0, end);
    this.emitQueue = this.emitQueue.slice(end);
    this.options.onData(this.id, data, ++this.seq);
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
      this.emitFrame();
    }
    if (this.paused && this.status !== "exited") {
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

    this.emitFrame();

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
    this.ready.resolve();
    this.exited.resolve();
    if (process.platform === "win32") {
      this.safePtyKill();
      this.releaseWindowsHandles();
    }
    this.treeGuard.close();
    this.options.onExit(this.id, this.getInfo());
  }

  private disposeHeadless(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const reject of this.pendingSnapshots)
      reject(new SokamiError(TerminalErrorCode.notFound, "Terminal was closed"));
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
