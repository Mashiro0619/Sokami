// ChangesService (`ctx.changes`): dual-track turn change tracking, on-demand diffs, and conflict-aware reversible Undo/Redo.

import { existsSync, realpathSync } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { ToolExecutionContext, ToolTargetDescriptor } from "@sokami/host-tools";
import { atomicWriteBytes, sha256Hex } from "@sokami/text-io";
import { computeBufferDiff } from "./diff.ts";
import { finishGitTurnSnapshot, type GitTurnScratch, startGitTurnSnapshot } from "./git-snapshot.ts";
import {
  type ChangeActionItemResult,
  type ChangeActionResult,
  type ChangedFileStatus,
  ChangesErrorCode,
  ChangesLimits,
  type ChangeTrackSource,
  type FileDiff,
  type TurnChanges,
  type UnstoredReason,
} from "./protocol.ts";
import { type ChangesStore, OVERRIDE_ABSENT_SENTINEL, type StoredChangeFileRow } from "./store.ts";

/** Canonicalizes a path with `realpathSync.native` (resolving parent dir when the file does not exist yet) and forward slashes. */
export function canonicalChangePath(rawPath: string): string {
  const abs = resolve(rawPath);
  try {
    return realpathSync.native(abs).replaceAll("\\", "/");
  } catch {
    const parent = dirname(abs);
    const leaf = basename(abs);
    try {
      return join(realpathSync.native(parent), leaf).replaceAll("\\", "/");
    } catch {
      return abs.replaceAll("\\", "/");
    }
  }
}

function pathMapKey(canonicalPath: string): string {
  return process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
}

function displayRelative(canonicalPath: string, canonicalCwd: string): string {
  const rel = relative(canonicalCwd, canonicalPath);
  if (rel !== "" && !rel.startsWith("..") && !rel.includes(":")) {
    return rel.replaceAll("\\", "/");
  }
  return canonicalPath;
}

interface ToolCapturedBefore {
  readonly path: string;
  /** `null` means file did not exist prior to the turn. */
  readonly beforeBuf: Uint8Array | null;
  readonly oversized: boolean;
}

interface ActiveTurnTrack {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly cwd: string;
  readonly canonicalCwd: string;
  mutated: boolean;
  shellCalls: number;
  gitStartPromise: Promise<GitTurnScratch | null> | null;
  readonly toolBefores: Map<string, ToolCapturedBefore>;
}

export interface ChangesServiceDeps {
  store: ChangesStore;
  sessions: Pick<SessionService, "getSummary" | "isRunning" | "appendContextMessage">;
  rpc: Pick<RpcService, "notify">;
  scratchBaseDir: string;
  maxFileBytes?: number;
  diffTimeoutMs?: number;
  now?: () => number;
  logWarn?: (message: string, fields: Record<string, unknown>) => void;
}

export class ChangesService extends Service {
  private readonly deps: ChangesServiceDeps;
  private readonly maxFileBytes: number;
  private readonly diffTimeoutMs: number;
  private readonly now: () => number;
  private readonly activeTurns = new Map<string, ActiveTurnTrack>();
  private readonly sessionQueues = new Map<SessionId, Promise<unknown>>();

  constructor(ctx: Context, deps: ChangesServiceDeps) {
    super(ctx, "changes");
    this.deps = deps;
    this.maxFileBytes = deps.maxFileBytes ?? ChangesLimits.maxFileBytes;
    this.diffTimeoutMs = deps.diffTimeoutMs ?? ChangesLimits.diffTimeoutMs;
    this.now = deps.now ?? Date.now;
  }

  private turnKey(sessionId: SessionId, turnId: TurnId): string {
    return `${sessionId}\0${turnId}`;
  }

  /** Serializes mutating operations (undo/redo) per session so concurrent clicks never race on disk. */
  private enqueueSession<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(task);
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (this.sessionQueues.get(sessionId) === tail) {
          this.sessionQueues.delete(sessionId);
        }
      });
    this.sessionQueues.set(sessionId, tail);
    return next;
  }

  /** Called synchronously when a turn starts (`sessions/turnStarted`). */
  onTurnStarted(info: { sessionId: SessionId; turnId: TurnId; cwd: string }): void {
    const canonicalCwd = canonicalChangePath(info.cwd);
    this.activeTurns.set(this.turnKey(info.sessionId, info.turnId), {
      sessionId: info.sessionId,
      turnId: info.turnId,
      cwd: info.cwd,
      canonicalCwd,
      mutated: false,
      shellCalls: 0,
      gitStartPromise: null,
      toolBefores: new Map(),
    });
  }

  /** Called via `ctx.tools.addPreExecuteHook` after guards allow and right before `tool.execute()` runs. */
  async onBeforeToolExecute(input: {
    toolName: string;
    category: "read" | "write" | "execute" | "meta";
    target: ToolTargetDescriptor;
    ctx: ToolExecutionContext;
  }): Promise<void> {
    if (input.category !== "write" && input.category !== "execute") return;
    const key = this.turnKey(input.ctx.sessionId, input.ctx.turnId);
    let track = this.activeTurns.get(key);
    if (track === undefined) {
      this.onTurnStarted({ sessionId: input.ctx.sessionId, turnId: input.ctx.turnId, cwd: input.ctx.cwd });
      track = this.activeTurns.get(key);
    }
    if (track === undefined) return;

    track.mutated = true;
    if (input.toolName === "shell") {
      track.shellCalls += 1;
    }

    // Lazily capture the hardened Git baseline snapshot strictly before the FIRST mutating tool executes.
    if (track.gitStartPromise === null) {
      track.gitStartPromise = startGitTurnSnapshot(track.cwd, this.deps.scratchBaseDir);
    }
    await track.gitStartPromise;

    // Capture file-tool write-before bytes for the first write/edit to each path in this turn.
    if ((input.toolName === "write" || input.toolName === "edit") && input.target.paths !== undefined) {
      for (const rawPath of input.target.paths) {
        const resolved = resolve(input.ctx.cwd, rawPath);
        const canonical = canonicalChangePath(resolved);
        const mapKey = pathMapKey(canonical);
        if (track.toolBefores.has(mapKey)) continue;
        if (!existsSync(resolved)) {
          track.toolBefores.set(mapKey, { path: canonical, beforeBuf: null, oversized: false });
          continue;
        }
        try {
          const info = await stat(resolved);
          if (!info.isFile()) continue;
          if (info.size > this.maxFileBytes) {
            track.toolBefores.set(mapKey, { path: canonical, beforeBuf: null, oversized: true });
          } else {
            const buf = await readFile(resolved);
            track.toolBefores.set(mapKey, { path: canonical, beforeBuf: buf, oversized: false });
          }
        } catch {
          track.toolBefores.set(mapKey, { path: canonical, beforeBuf: null, oversized: false });
        }
      }
    }
  }

  /** Awaited inside `sessions/turnFinishing` before `turn/completed` is broadcast and queued turns auto-start. */
  async onTurnFinishing(info: { sessionId: SessionId; turnId: TurnId; cwd: string }): Promise<void> {
    const key = this.turnKey(info.sessionId, info.turnId);
    const track = this.activeTurns.get(key);
    this.activeTurns.delete(key);
    if (track === undefined || !track.mutated) return;

    const scratch = track.gitStartPromise === null ? null : await track.gitStartPromise;
    let trackedByGit = false;
    const merged = new Map<
      string,
      {
        path: string;
        source: ChangeTrackSource;
        status: ChangedFileStatus;
        beforeBuf: Uint8Array | null;
        afterBuf: Uint8Array | null;
        oversized: boolean;
      }
    >();

    // 1. Collect Git track changes (covers shell commands, formatters, codegens, and file tools inside repo).
    if (scratch !== null) {
      trackedByGit = true;
      const finished = await finishGitTurnSnapshot(scratch);
      try {
        for (const entry of finished.entries) {
          const canonical = canonicalChangePath(entry.absPath);
          const mapKey = pathMapKey(canonical);
          const beforeBuf = entry.beforeOid === null ? null : await finished.readBlob(entry.beforeOid);
          const afterBuf = entry.afterOid === null ? null : await finished.readBlob(entry.afterOid);
          const oversized =
            (beforeBuf !== null && beforeBuf.byteLength > this.maxFileBytes) ||
            (afterBuf !== null && afterBuf.byteLength > this.maxFileBytes);
          merged.set(mapKey, {
            path: canonical,
            source: "git",
            status: entry.status,
            beforeBuf: oversized ? null : beforeBuf,
            afterBuf: oversized ? null : afterBuf,
            oversized,
          });
        }
      } finally {
        await finished.cleanup();
      }
    }

    // 2. Merge file-tool track changes (covers non-Git dirs, ignored files, or paths outside repo root).
    // When a file was captured by BOTH tracks, prefer the raw disk `beforeBuf` from the file-tool track so Windows
    // repos with `core.autocrlf=true` (whose copied `.git/index` points to an LF-normalized blob) still restore exact CRLF bytes.
    for (const [mapKey, captured] of track.toolBefores) {
      const existing = merged.get(mapKey);
      if (existing !== undefined) {
        existing.source = "both";
        if (!captured.oversized && !existing.oversized) {
          existing.beforeBuf = captured.beforeBuf;
        }
        continue;
      }
      let afterBuf: Uint8Array | null = null;
      let afterOversized = false;
      if (existsSync(captured.path)) {
        try {
          const info = await stat(captured.path);
          if (info.isFile()) {
            if (info.size > this.maxFileBytes) {
              afterOversized = true;
            } else {
              afterBuf = await readFile(captured.path);
            }
          }
        } catch {
          // Treat unreadable as absent.
        }
      }

      const oversized = captured.oversized || afterOversized;
      if (!oversized) {
        const beforeHash = captured.beforeBuf === null ? null : sha256Hex(captured.beforeBuf);
        const afterHash = afterBuf === null ? null : sha256Hex(afterBuf);
        if (beforeHash === afterHash) continue;
      }

      const status: ChangedFileStatus =
        captured.beforeBuf === null && !captured.oversized
          ? "added"
          : afterBuf === null && !afterOversized
            ? "deleted"
            : "modified";

      merged.set(mapKey, {
        path: captured.path,
        source: "tool",
        status,
        beforeBuf: oversized ? null : captured.beforeBuf,
        afterBuf: oversized ? null : afterBuf,
        oversized,
      });
    }

    // 3. Persist blobs and compute net diff counts.
    const fileRows: Omit<StoredChangeFileRow, "sessionId" | "turnId" | "updatedAt">[] = [];
    for (const item of merged.values()) {
      const display = displayRelative(item.path, track.canonicalCwd);
      if (item.oversized) {
        fileRows.push({
          path: item.path,
          display,
          status: item.status,
          beforeHash: null,
          afterHash: null,
          overrideHash: null,
          beforeSize: null,
          afterSize: null,
          stored: false,
          unstoredReason: "oversized",
          binary: false,
          additions: null,
          deletions: null,
          source: item.source,
          state: "applied",
        });
        continue;
      }

      let stored = true;
      let unstoredReason: UnstoredReason | null = null;
      let beforeHash: string | null = null;
      let afterHash: string | null = null;
      let beforeSize: number | null = item.beforeBuf === null ? null : item.beforeBuf.byteLength;
      let afterSize: number | null = item.afterBuf === null ? null : item.afterBuf.byteLength;

      if (item.beforeBuf !== null) {
        const saved = await this.deps.store.writeBlob(info.sessionId, item.beforeBuf);
        if (saved.ok) {
          beforeHash = saved.hash;
          beforeSize = saved.size;
        } else {
          stored = false;
          unstoredReason = saved.reason;
        }
      }
      if (stored && item.afterBuf !== null) {
        const saved = await this.deps.store.writeBlob(info.sessionId, item.afterBuf);
        if (saved.ok) {
          afterHash = saved.hash;
          afterSize = saved.size;
        } else {
          stored = false;
          unstoredReason = saved.reason;
        }
      }

      if (stored && beforeHash === afterHash) continue;

      let binary = false;
      let additions: number | null = null;
      let deletions: number | null = null;
      if (stored) {
        const diff = computeBufferDiff(display, item.beforeBuf, item.afterBuf, this.diffTimeoutMs);
        if (diff.binary) {
          binary = true;
        } else {
          additions = diff.additions;
          deletions = diff.deletions;
        }
      }

      fileRows.push({
        path: item.path,
        display,
        status: item.status,
        beforeHash: stored ? beforeHash : null,
        afterHash: stored ? afterHash : null,
        overrideHash: null,
        beforeSize,
        afterSize,
        stored,
        unstoredReason,
        binary,
        additions,
        deletions,
        source: item.source,
        state: "applied",
      });
    }

    if (fileRows.length === 0 && track.shellCalls === 0) return;

    this.deps.store.saveTurnChanges(
      {
        sessionId: info.sessionId,
        turnId: info.turnId,
        cwd: track.cwd,
        trackedByGit,
        shellCalls: track.shellCalls,
        updatedAt: this.now(),
      },
      fileRows,
    );
    this.deps.rpc.notify("changes/updated", { sessionId: info.sessionId, turnId: info.turnId });
  }

  private requireSession(sessionId: SessionId): void {
    if (this.deps.sessions.getSummary(sessionId) === undefined) {
      throw new SokamiError("session.not_found", "the session does not exist", { details: { sessionId } });
    }
  }

  list(sessionId: SessionId, turnId: TurnId): TurnChanges {
    this.requireSession(sessionId);
    return this.deps.store.getTurnChanges(sessionId, turnId);
  }

  listSession(sessionId: SessionId): TurnChanges[] {
    this.requireSession(sessionId);
    return this.deps.store.listSessionTurnChanges(sessionId);
  }

  async diff(sessionId: SessionId, turnId: TurnId, path: string): Promise<FileDiff> {
    this.requireSession(sessionId);
    const row = this.deps.store.getFileRow(sessionId, turnId, path);
    if (row === undefined) {
      throw new SokamiError(ChangesErrorCode.notFound, "no recorded change for this path in the turn", {
        details: { sessionId, turnId, path },
      });
    }
    if (!row.stored) {
      return {
        kind: "unavailable",
        path: row.path,
        display: row.display,
        reason: row.unstoredReason ?? "incomplete",
      };
    }

    const beforeBuf = row.beforeHash === null ? null : await this.deps.store.readBlob(sessionId, row.beforeHash);
    const afterBuf = row.afterHash === null ? null : await this.deps.store.readBlob(sessionId, row.afterHash);
    if ((row.beforeHash !== null && beforeBuf === null) || (row.afterHash !== null && afterBuf === null)) {
      return { kind: "unavailable", path: row.path, display: row.display, reason: "incomplete" };
    }

    const computed = computeBufferDiff(row.display, beforeBuf, afterBuf, this.diffTimeoutMs);
    if (computed.binary) {
      return { kind: "binary", path: row.path, display: row.display, status: row.status };
    }
    return {
      kind: "text",
      path: row.path,
      display: row.display,
      status: row.status,
      before: beforeBuf !== null,
      after: afterBuf !== null,
      hunks: computed.hunks,
      coarse: computed.coarse,
    };
  }

  undo(
    sessionId: SessionId,
    turnId: TurnId,
    options?: { paths?: readonly string[]; force?: boolean },
  ): Promise<ChangeActionResult> {
    return this.applyAction(sessionId, turnId, "undo", options);
  }

  redo(
    sessionId: SessionId,
    turnId: TurnId,
    options?: { paths?: readonly string[]; force?: boolean },
  ): Promise<ChangeActionResult> {
    return this.applyAction(sessionId, turnId, "redo", options);
  }

  private applyAction(
    sessionId: SessionId,
    turnId: TurnId,
    action: "undo" | "redo",
    options?: { paths?: readonly string[]; force?: boolean },
  ): Promise<ChangeActionResult> {
    this.requireSession(sessionId);
    return this.enqueueSession(sessionId, async () => {
      if (this.deps.sessions.isRunning(sessionId)) {
        throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo or redo while a turn is running", {
          details: { sessionId, turnId },
        });
      }

      const force = options?.force === true;
      const allRows = this.deps.store.getFileRows(sessionId, turnId);
      const selected =
        options?.paths === undefined
          ? allRows
          : allRows.filter((row) => options.paths?.includes(row.path) || options.paths?.includes(row.display));

      interface PlannedRow {
        readonly row: StoredChangeFileRow;
        readonly diskBuf: Uint8Array | null;
        readonly hasConflict: boolean;
        readonly targetBytes: Uint8Array | null;
        readonly hadOverrideBackup: boolean;
      }

      const preflightResults: ChangeActionItemResult[] = [];
      const plan: PlannedRow[] = [];

      // Phase 1: Preflight every selected file BEFORE touching disk so `!force` never mutates files prior to confirmation.
      for (const row of selected) {
        if (!row.stored) {
          preflightResults.push({
            path: row.path,
            display: row.display,
            outcome: "unavailable",
            reason: row.unstoredReason ?? "incomplete",
          });
          continue;
        }
        const expectedState = action === "undo" ? "applied" : "reverted";
        if (row.state !== expectedState) {
          preflightResults.push({ path: row.path, display: row.display, outcome: "skipped" });
          continue;
        }

        // Read current disk bytes to detect external edits.
        let diskBuf: Uint8Array | null = null;
        if (existsSync(row.path)) {
          try {
            const info = await stat(row.path);
            if (!info.isFile()) {
              preflightResults.push({
                path: row.path,
                display: row.display,
                outcome: "conflict",
                reason: "path is no longer a regular file",
              });
              continue;
            }
            diskBuf = await readFile(row.path);
          } catch {
            preflightResults.push({
              path: row.path,
              display: row.display,
              outcome: "conflict",
              reason: "unable to read current file",
            });
            continue;
          }
        }
        const diskHash = diskBuf === null ? null : sha256Hex(diskBuf);
        const expectedDiskHash = action === "undo" ? row.afterHash : row.beforeHash;
        const hasConflict = diskHash !== expectedDiskHash;

        if (hasConflict && !force) {
          preflightResults.push({
            path: row.path,
            display: row.display,
            outcome: "conflict",
            reason: diskBuf === null ? "file was deleted externally" : "file was modified externally",
          });
          continue;
        }

        // Determine target bytes to restore onto disk.
        let targetHash: string | null;
        let hadOverrideBackup = false;
        if (action === "undo") {
          targetHash = row.beforeHash;
        } else if (row.overrideHash === OVERRIDE_ABSENT_SENTINEL) {
          targetHash = null;
          hadOverrideBackup = true;
        } else if (row.overrideHash !== null) {
          targetHash = row.overrideHash;
          hadOverrideBackup = true;
        } else {
          targetHash = row.afterHash;
        }

        let targetBytes: Uint8Array | null = null;
        if (targetHash !== null) {
          targetBytes = await this.deps.store.readBlob(sessionId, targetHash);
          if (targetBytes === null) {
            preflightResults.push({
              path: row.path,
              display: row.display,
              outcome: "unavailable",
              reason: "snapshot blob missing",
            });
            continue;
          }
        }

        plan.push({ row, diskBuf, hasConflict, targetBytes, hadOverrideBackup });
      }

      const preflightConflicts = preflightResults.filter((r) => r.outcome === "conflict").length;
      if (!force && preflightConflicts > 0) {
        return {
          results: preflightResults,
          changedCount: 0,
          conflictCount: preflightConflicts,
        };
      }

      // Phase 2: Commit backups & disk writes cleanly.
      const results: ChangeActionItemResult[] = [...preflightResults];
      const updates: { path: string; state: "applied" | "reverted"; overrideHash: string | null }[] = [];
      const changedDisplays: string[] = [];

      for (const item of plan) {
        const { row, diskBuf, hasConflict, targetBytes } = item;
        let nextOverrideHash: string | null = null;
        let hadOverrideBackup = item.hadOverrideBackup;

        // Reversible forced-undo protection: snapshot the externally modified disk bytes BEFORE overwriting!
        if (action === "undo" && hasConflict && force) {
          if (diskBuf === null) {
            nextOverrideHash = OVERRIDE_ABSENT_SENTINEL;
            hadOverrideBackup = true;
          } else {
            const saved = await this.deps.store.writeBlob(sessionId, diskBuf);
            if (saved.ok) {
              nextOverrideHash = saved.hash;
              hadOverrideBackup = true;
            } else {
              this.deps.logWarn?.("failed to backup conflicting disk bytes before forced undo", {
                path: row.path,
                reason: saved.reason,
              });
            }
          }
        }

        try {
          if (targetBytes === null) {
            if (existsSync(row.path)) await unlink(row.path);
          } else {
            await atomicWriteBytes(row.path, targetBytes);
          }
        } catch (error) {
          results.push({
            path: row.path,
            display: row.display,
            outcome: "conflict",
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        const nextState = action === "undo" ? "reverted" : "applied";
        updates.push({
          path: row.path,
          state: nextState,
          overrideHash: action === "undo" ? nextOverrideHash : null,
        });
        changedDisplays.push(row.display);
        results.push({
          path: row.path,
          display: row.display,
          outcome: "done",
          ...(hadOverrideBackup ? { hadOverrideBackup: true } : {}),
        });
      }

      if (updates.length > 0) {
        this.deps.store.recordFileStateUpdates(sessionId, turnId, action, force, updates, this.now());
        const verb = action === "undo" ? "reverted to their pre-turn state" : "re-applied";
        const fileList = changedDisplays
          .slice(0, 50)
          .map((f) => `- ${f}`)
          .join("\n");
        const suffix = changedDisplays.length > 50 ? `\n- ... and ${changedDisplays.length - 50} more files` : "";
        this.deps.sessions.appendContextMessage(sessionId, {
          source: "workspace-changes",
          text: `The user manually ${verb} the following file(s) from turn ${turnId}:\n${fileList}${suffix}\nRe-read these files before making further assumptions or edits.`,
        });
        this.deps.rpc.notify("changes/updated", { sessionId, turnId });
      }

      return {
        results,
        changedCount: updates.length,
        conflictCount: results.filter((r) => r.outcome === "conflict").length,
      };
    });
  }

  deleteSession(sessionId: SessionId): Promise<void> {
    return this.enqueueSession(sessionId, async () => {
      for (const [key, track] of [...this.activeTurns]) {
        if (track.sessionId === sessionId) {
          this.activeTurns.delete(key);
          const scratch = track.gitStartPromise === null ? null : await track.gitStartPromise.catch(() => null);
          if (scratch !== null) {
            const finished = await finishGitTurnSnapshot(scratch).catch(() => null);
            if (finished !== null) await finished.cleanup();
          }
        }
      }
      await this.deps.store.deleteSession(sessionId);
    });
  }
}
