// ChangesService (`ctx.changes`): dual-track turn change tracking, on-demand diffs, and conflict-aware reversible Undo/Redo.

import type { Stats } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { KeyedMutex, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { ToolExecutionContext, ToolTargetDescriptor } from "@sokami/host-tools";
import { runWithFileLocks, sha256Hex } from "@sokami/text-io";
import { type BeforeImage, BeforeImages, readSnapshotBytes } from "./before-images.ts";
import { Checkpoints, publishChange, readVersion, rejectedBeforePublish } from "./checkpoints.ts";
import { ChangesDiffQueue } from "./diff-queue.ts";
import {
  finishGitTurnSnapshot,
  type GitTurnScratch,
  isGitLfsPointerBytes,
  startGitTurnSnapshot,
} from "./git-snapshot.ts";
import {
  canonicalChangePath,
  canonicalRepoEntryPath,
  canonicalWorkspaceRoot,
  displayRelative,
  hasSymlinkInRelativePath,
  isMissingFsError,
  normalizeRecordedRoot,
  pathMapKey,
  relativeInsideRoot,
  stripWindowsExtendedPrefix,
  verifyUndoBoundary,
} from "./paths.ts";
import {
  type ChangeActionItemResult,
  type ChangeActionResult,
  type ChangedFileStatus,
  type ChangeOrigin,
  ChangesErrorCode,
  ChangesLimits,
  type ChangeTrackSource,
  type FileDiff,
  type TurnChanges,
  type UnstoredReason,
} from "./protocol.ts";
import type { RecoveryFile } from "./restore-store.ts";
import { type ChangesStore, OVERRIDE_ABSENT_SENTINEL, type StoredChangeFileRow } from "./store.ts";

export { canonicalChangePath } from "./paths.ts";

interface ToolCapturedBefore {
  readonly path: string;
  /** null = absent, undefined = unavailable. Never delete a file whose original was lost. */
  readonly original: BeforeImage | null | undefined;
  readonly oversized: boolean;
  readonly overBudget?: boolean;
  /** `true` only when captured strictly before any non-`write`/`edit` mutating tool (e.g. `shell`) ran in this turn. */
  readonly beforeExternalMutation: boolean;
}

interface ActiveTurnTrack {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly cwd: string;
  readonly canonicalCwd: string;
  mutated: boolean;
  externalMutated: boolean;
  shellCalls: number;
  gitStartPromise: Promise<GitTurnScratch | null> | null;
  trackingFailure?: "baseline" | "comparison";
  readonly toolBefores: Map<string, ToolCapturedBefore>;
  readonly images: BeforeImages;
  capturedBytes: number;
  readonly writes: Map<string, { origin: ChangeOrigin; initialHash: string | null; hash: string }>;
}

export interface ChangesServiceDeps {
  store: ChangesStore;
  sessions: Pick<
    SessionService,
    "getSummary" | "isRunning" | "appendContextMessage" | "resolveCwd" | "previewRewind" | "withCheckpointLock"
  >;
  rpc: Pick<RpcService, "notify">;
  scratchBaseDir: string;
  maxFileBytes?: number;
  diffTimeoutMs?: number;
  now?: () => number;
  logWarn?: (message: string, fields: Record<string, unknown>) => void;
}

export class ChangesService extends Service {
  private readonly deps: ChangesServiceDeps;
  private readonly checkpoints: Checkpoints;
  private readonly maxFileBytes: number;
  private readonly diffs: ChangesDiffQueue;
  private readonly now: () => number;
  private readonly activeTurns = new Map<string, ActiveTurnTrack>();
  private readonly sessionQueues = new KeyedMutex();

  constructor(ctx: Context, deps: ChangesServiceDeps) {
    super(ctx, "changes");
    this.deps = deps;
    this.maxFileBytes = deps.maxFileBytes ?? ChangesLimits.maxFileBytes;
    this.diffs = new ChangesDiffQueue(deps.diffTimeoutMs ?? ChangesLimits.diffTimeoutMs);
    this.now = deps.now ?? Date.now;
    this.checkpoints = new Checkpoints(deps, this.maxFileBytes, this.now);
  }

  private turnKey(sessionId: SessionId, turnId: TurnId): string {
    return `${sessionId}\0${turnId}`;
  }

  /** Serializes mutating operations (undo/redo) per session so concurrent clicks never race on disk. */
  private enqueueSession<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
    return this.sessionQueues.run(sessionId, task);
  }

  /** Called synchronously when a turn starts (`sessions/turnStarted`). */
  onTurnStarted(info: { sessionId: SessionId; turnId: TurnId; cwd: string }): void {
    const canonicalCwd = canonicalWorkspaceRoot(info.cwd);
    this.activeTurns.set(this.turnKey(info.sessionId, info.turnId), {
      sessionId: info.sessionId,
      turnId: info.turnId,
      cwd: info.cwd,
      canonicalCwd,
      mutated: false,
      externalMutated: false,
      shellCalls: 0,
      gitStartPromise: null,
      toolBefores: new Map(),
      images: new BeforeImages(this.deps.scratchBaseDir),
      capturedBytes: 0,
      writes: new Map(),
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
    const isFileTool = input.toolName === "write" || input.toolName === "edit";
    if (input.toolName === "shell") {
      track.shellCalls += 1;
    }
    if (!isFileTool) {
      track.externalMutated = true;
    }

    // Lazily capture the hardened Git baseline snapshot strictly before the FIRST mutating tool executes.
    if (track.gitStartPromise === null) {
      const active = track;
      track.gitStartPromise = startGitTurnSnapshot(track.cwd, this.deps.scratchBaseDir, () => {
        active.trackingFailure = "baseline";
      }).catch((error) => {
        active.trackingFailure = "baseline";
        this.deps.logWarn?.("failed to initialize Git snapshot", {
          error,
          sessionId: active.sessionId,
          turnId: active.turnId,
        });
        return null;
      });
    }
    await track.gitStartPromise;

    // Capture file-tool write-before bytes for the first write/edit to each path in this turn.
    if (isFileTool && input.target.paths !== undefined) {
      const normalizedRawCwd = normalizeRecordedRoot(stripWindowsExtendedPrefix(track.cwd));
      const cleanCtxCwd = stripWindowsExtendedPrefix(input.ctx.cwd);
      const beforeExternalMutation = !track.externalMutated;
      for (const rawPath of input.target.paths) {
        const resolvedRaw = resolve(cleanCtxCwd, stripWindowsExtendedPrefix(rawPath));
        const relToCwd =
          relativeInsideRoot(track.canonicalCwd, resolvedRaw) ?? relativeInsideRoot(normalizedRawCwd, resolvedRaw);
        if (relToCwd !== null && (await hasSymlinkInRelativePath(track.canonicalCwd, relToCwd))) {
          continue;
        }
        let canonical =
          relToCwd !== null ? canonicalRepoEntryPath(track.canonicalCwd, relToCwd) : canonicalChangePath(resolvedRaw);
        // On Windows, expand 8.3 short names (e.g. `LONGDI~1/sub/foo.txt`) only AFTER confirming zero symlinks along
        // `relToCwd` so tool-track rows merge seamlessly with Git's canonical long filenames.
        if (process.platform === "win32" && relToCwd !== null && relToCwd.includes("~")) {
          const expanded = canonicalChangePath(canonical);
          if (relativeInsideRoot(track.canonicalCwd, expanded) !== null) {
            canonical = expanded;
          }
        }
        const mapKey = pathMapKey(canonical);
        if (track.toolBefores.has(mapKey)) continue;
        const inspectTarget = relToCwd !== null ? canonical : resolvedRaw;
        const capture = { path: canonical, beforeExternalMutation, oversized: false };
        let info: Stats;
        try {
          info = await lstat(inspectTarget);
        } catch (error) {
          track.toolBefores.set(mapKey, { ...capture, original: isMissingFsError(error) ? null : undefined });
          continue;
        }
        if (info.isSymbolicLink() || !info.isFile()) continue;
        if (info.size > this.maxFileBytes) {
          track.toolBefores.set(mapKey, { ...capture, original: undefined, oversized: true });
        } else if (info.size + track.capturedBytes > this.deps.store.remainingBytes(input.ctx.sessionId)) {
          track.toolBefores.set(mapKey, { ...capture, original: undefined, overBudget: true });
        } else {
          track.capturedBytes += info.size;
          try {
            const original = await track.images.keep(await readSnapshotBytes(inspectTarget, info.size));
            track.toolBefores.set(mapKey, { ...capture, original });
          } catch (error) {
            this.deps.logWarn?.("could not retain tool input", { sessionId: track.sessionId, error });
            track.toolBefores.set(mapKey, { ...capture, original: undefined });
          }
        }
      }
    }
  }

  private async readOriginal(track: ActiveTurnTrack, captured: ToolCapturedBefore) {
    if (captured.original === null || captured.original === undefined) return captured.original;
    try {
      return await track.images.read(captured.original);
    } catch (error) {
      this.deps.logWarn?.("could not read tool input", { sessionId: track.sessionId, error });
      return undefined;
    }
  }

  /** Compare versions observed under the file lock. A gap in the chain remains mixed even
   * when the final bytes match the final tool result. */
  onToolWritten(ctx: ToolExecutionContext, toolName: string, path: string, before: string | null, hash: string) {
    const track = this.activeTurns.get(this.turnKey(ctx.sessionId, ctx.turnId));
    if (!track) return;
    const key = pathMapKey(canonicalChangePath(resolve(ctx.cwd, path)));
    const prior = track.writes.get(key);
    const mixed = prior !== undefined && (prior.origin === "unknown" || prior.hash !== before);
    const command = prior?.origin === "command" || (toolName !== "write" && toolName !== "edit");
    track.writes.set(key, {
      initialHash: prior === undefined ? before : prior.initialHash,
      origin: mixed ? "unknown" : command ? "command" : "fileTool",
      hash,
    });
  }

  /** Awaited inside `sessions/turnFinishing` before `turn/completed` is broadcast and queued turns auto-start. */
  async onTurnFinishing(info: { sessionId: SessionId; turnId: TurnId; cwd: string }): Promise<void> {
    const key = this.turnKey(info.sessionId, info.turnId);
    const track = this.activeTurns.get(key);
    this.activeTurns.delete(key);
    if (track === undefined || !track.mutated) return;

    const scratch = track.gitStartPromise === null ? null : await track.gitStartPromise;
    const persistTurn = this.enqueueSession(info.sessionId, async () => {
      if (this.deps.sessions.getSummary(info.sessionId) === undefined) {
        if (scratch) await this.cleanupActiveTurn(track);
        return;
      }
      let trackedByGit = false;
      const fileRows: Omit<StoredChangeFileRow, "sessionId" | "turnId" | "updatedAt">[] = [];
      // Persist one file before reading the next. The per-session lock keeps GC from crossing the final SQL commit.
      const persist = async (
        mapKey: string,
        item: {
          path: string;
          source: ChangeTrackSource;
          status: ChangedFileStatus;
          beforeBuf: Uint8Array | null;
          afterBuf: Uint8Array | null;
          unstoredReason?: UnstoredReason;
        },
      ) => {
        const captured = track.toolBefores.get(mapKey);
        if (captured) {
          if (item.source === "git") item.source = "both";
          track.toolBefores.delete(mapKey);
        }
        if (!item.unstoredReason && !this.deps.store.canFitPair(info.sessionId, item.beforeBuf, item.afterBuf)) {
          item.unstoredReason = "budget";
        }
        const display = displayRelative(item.path, track.canonicalCwd);
        const write = track.writes.get(pathMapKey(item.path));
        if (item.unstoredReason !== undefined) {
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
            unstoredReason: item.unstoredReason,
            binary: false,
            additions: null,
            deletions: null,
            source: item.source,
            origin: "unknown",
            state: "applied",
          });
          return;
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

        if (stored && beforeHash === afterHash) return;

        let binary = false;
        let additions: number | null = null;
        let deletions: number | null = null;
        if (stored) {
          try {
            const diff = await this.diffs.compute(
              display,
              async () => ({ before: item.beforeBuf, after: item.afterBuf }),
              true,
            );
            if (diff?.binary) {
              binary = true;
            } else if (diff) {
              additions = diff.additions;
              deletions = diff.deletions;
            }
          } catch (error) {
            // A failed summary must never throw away snapshots that are already persisted.
            this.deps.logWarn?.("could not count changed lines", {
              sessionId: info.sessionId,
              turnId: info.turnId,
              path: display,
              error,
            });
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
          origin:
            stored && write && write.initialHash === beforeHash && write.hash === afterHash ? write.origin : "unknown",
          state: "applied",
        });
      };
      // 1. Collect Git track changes (covers shell commands, formatters, codegens, and file tools inside repo).
      // Preserve worktree-formatted bytes (e.g. `.gitattributes` `eol=crlf` / `core.autocrlf=true`) for undo hash verification & restoration:
      // - `beforeBuf`: materialize via `git --attr-source=<startTree> cat-file --filters --path=<relPath>` (or raw disk capture when merged with file-tool track below).
      // - `afterBuf`: read exact raw bytes of the regular file on disk via `lstat` (never following symlinks!).
      if (scratch !== null) {
        trackedByGit = true;
        const finished = await finishGitTurnSnapshot(scratch, {
          maxFileBytes: this.maxFileBytes,
          remainingBytes: () => this.deps.store.remainingBytes(info.sessionId),
        });
        if (finished.comparisonFailed) track.trackingFailure = "comparison";
        try {
          const canonicalRepoRoot = canonicalWorkspaceRoot(finished.repoTopLevel);
          for (const entry of finished.entries) {
            // Keep the link's own repo-relative path; never resolve a symlink to an outside target path!
            const canonical = canonicalRepoEntryPath(canonicalRepoRoot, entry.relPath);
            const mapKey = pathMapKey(canonical);
            const involvesSymlink =
              entry.oldMode === "120000" ||
              entry.newMode === "120000" ||
              (await hasSymlinkInRelativePath(canonicalRepoRoot, entry.relPath));
            if (involvesSymlink) {
              await persist(mapKey, {
                path: canonical,
                source: "git",
                status: entry.status,
                beforeBuf: null,
                afterBuf: null,
                unstoredReason: "incomplete",
              });
              continue;
            }

            const rawToolBefore = track.toolBefores.get(mapKey);
            const trustedToolBefore = rawToolBefore?.beforeExternalMutation ? rawToolBefore : undefined;
            const beforeFiltered =
              entry.beforeOid !== null &&
              finished.isFromBaseIndex(entry.relPath, entry.beforeOid) &&
              finished.filteredBeforePaths.has(entry.relPath);
            const beforeSize = entry.beforeOid !== null ? await finished.readBlobSize(entry.beforeOid) : 0;
            if (
              rawToolBefore?.overBudget ||
              (trustedToolBefore?.original &&
                trustedToolBefore.original.byteLength > this.deps.store.remainingBytes(info.sessionId)) ||
              (!trustedToolBefore &&
                beforeSize !== null &&
                beforeSize <= this.maxFileBytes &&
                beforeSize > this.deps.store.remainingBytes(info.sessionId))
            ) {
              await persist(mapKey, {
                path: canonical,
                source: "git",
                status: entry.status,
                beforeBuf: null,
                afterBuf: null,
                unstoredReason: "budget",
              });
              continue;
            }
            let beforeBuf: Uint8Array | null = null;
            let beforeOversized = false;
            let beforeIncomplete = false;
            const original = trustedToolBefore ? await this.readOriginal(track, trustedToolBefore) : undefined;
            if (trustedToolBefore && (trustedToolBefore.oversized || original === undefined)) {
              beforeOversized = trustedToolBefore.oversized;
              beforeIncomplete = !beforeOversized;
            } else if (original !== undefined && original !== null) {
              // A file created after the Git baseline may already contain a user's work.
              beforeBuf = original;
            } else if (entry.beforeOid !== null) {
              if (beforeFiltered) {
                // A filtered index entry has no recoverable original without a trusted direct tool capture.
                beforeIncomplete = true;
              } else {
                if (beforeSize === null) {
                  beforeIncomplete = true;
                } else if (beforeSize > this.maxFileBytes) {
                  beforeOversized = true;
                } else {
                  beforeBuf = await finished.readWorktreeBlob(entry.beforeOid, entry.relPath, "before");
                  if (beforeBuf === null) {
                    // Fail closed: NEVER persist `beforeBuf: null` with `stored: true` when `beforeOid !== null`,
                    // or Undo would unlink and permanently delete the pre-existing file!
                    beforeIncomplete = true;
                  } else if (beforeBuf.byteLength > this.maxFileBytes) {
                    beforeOversized = true;
                  }
                }
              }
              if (!beforeOversized && beforeBuf === null) {
                beforeIncomplete = true;
              }
            }

            let afterBuf: Uint8Array | null = null;
            let afterOversized = false;
            let afterIsSymlink = false;
            let afterIncomplete = false;
            if (entry.afterOid !== null) {
              try {
                const diskInfo = await lstat(entry.absPath);
                if (diskInfo.isSymbolicLink()) {
                  afterIsSymlink = true;
                } else if (diskInfo.isFile()) {
                  if (diskInfo.size > this.maxFileBytes) {
                    afterOversized = true;
                  } else if (diskInfo.size > this.deps.store.remainingBytes(info.sessionId)) {
                    await persist(mapKey, {
                      path: canonical,
                      source: "git",
                      status: entry.status,
                      beforeBuf: null,
                      afterBuf: null,
                      unstoredReason: "budget",
                    });
                    continue;
                  } else {
                    afterBuf = await readSnapshotBytes(entry.absPath, diskInfo.size);
                  }
                } else {
                  afterIncomplete = true;
                }
              } catch {
                const afterFiltered =
                  finished.isFromBaseIndex(entry.relPath, entry.afterOid) &&
                  finished.filteredAfterPaths.has(entry.relPath);
                if (afterFiltered) {
                  afterIncomplete = true;
                } else {
                  const afterSize = await finished.readBlobSize(entry.afterOid);
                  if (afterSize !== null && afterSize > this.maxFileBytes) {
                    afterOversized = true;
                  } else {
                    afterBuf = await finished.readWorktreeBlob(entry.afterOid, entry.relPath, "after");
                    if (afterBuf === null) {
                      afterIncomplete = true;
                    } else if (afterBuf.byteLength > this.maxFileBytes) {
                      afterOversized = true;
                    }
                  }
                }
              }
            }

            // Defense-in-depth for LFS pointers even if `.gitattributes` was edited or absent:
            // if `beforeBuf` came from `.git/index` as an LFS pointer while real disk bytes are non-pointer, refuse storing pointer!
            if (
              !beforeIncomplete &&
              !beforeOversized &&
              (trustedToolBefore === undefined || trustedToolBefore.oversized) &&
              entry.beforeOid !== null &&
              beforeBuf !== null &&
              finished.isFromBaseIndex(entry.relPath, entry.beforeOid) &&
              isGitLfsPointerBytes(beforeBuf) &&
              afterBuf !== null &&
              !isGitLfsPointerBytes(afterBuf)
            ) {
              beforeIncomplete = true;
            }

            if (afterIsSymlink || beforeIncomplete || afterIncomplete) {
              await persist(mapKey, {
                path: canonical,
                source: "git",
                status: entry.status,
                beforeBuf: null,
                afterBuf: null,
                unstoredReason: "incomplete",
              });
              continue;
            }
            const oversized = beforeOversized || afterOversized;
            await persist(mapKey, {
              path: canonical,
              source: "git",
              status: entry.status === "added" && beforeBuf !== null ? "modified" : entry.status,
              beforeBuf: oversized ? null : beforeBuf,
              afterBuf: oversized ? null : afterBuf,
              ...(oversized ? { unstoredReason: "oversized" as const } : {}),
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
        if (
          captured.overBudget ||
          (captured.original && captured.original.byteLength > this.deps.store.remainingBytes(info.sessionId))
        ) {
          await persist(mapKey, {
            path: captured.path,
            source: "tool",
            status: "modified",
            beforeBuf: null,
            afterBuf: null,
            unstoredReason: "budget",
          });
          continue;
        }
        const relToCwd = displayRelative(captured.path, track.canonicalCwd);
        const traversesSymlink =
          relToCwd !== captured.path && (await hasSymlinkInRelativePath(track.canonicalCwd, relToCwd));
        if (traversesSymlink) {
          await persist(mapKey, {
            path: captured.path,
            source: "tool",
            status: captured.original === null ? "added" : "modified",
            beforeBuf: null,
            afterBuf: null,
            unstoredReason: "incomplete",
          });
          continue;
        }

        let afterBuf: Uint8Array | null = null;
        let afterOversized = false;
        let afterIsSymlink = false;
        let afterUnreadable = false;
        try {
          const diskInfo = await lstat(captured.path);
          if (diskInfo.isSymbolicLink()) {
            afterIsSymlink = true;
          } else if (diskInfo.isFile()) {
            if (diskInfo.size > this.maxFileBytes) {
              afterOversized = true;
            } else {
              afterBuf = await readSnapshotBytes(captured.path, diskInfo.size);
            }
          } else {
            afterUnreadable = true;
          }
        } catch (error) {
          if (!isMissingFsError(error)) {
            afterUnreadable = true;
          }
        }

        const original = await this.readOriginal(track, captured);
        if (afterIsSymlink || afterUnreadable || (!captured.oversized && original === undefined)) {
          await persist(mapKey, {
            path: captured.path,
            source: "tool",
            status: captured.original === null ? "added" : "modified",
            beforeBuf: null,
            afterBuf: null,
            unstoredReason: "incomplete",
          });
          continue;
        }

        const oversized = captured.oversized || afterOversized;
        if (!oversized) {
          const beforeHash = original ? sha256Hex(original) : null;
          const afterHash = afterBuf === null ? null : sha256Hex(afterBuf);
          if (beforeHash === afterHash) continue;
        }

        const status: ChangedFileStatus =
          captured.original === null && !captured.oversized
            ? "added"
            : afterBuf === null && !afterOversized
              ? "deleted"
              : "modified";

        await persist(mapKey, {
          path: captured.path,
          source: "tool",
          status,
          beforeBuf: oversized ? null : (original ?? null),
          afterBuf: oversized ? null : afterBuf,
          ...(oversized ? { unstoredReason: "oversized" as const } : {}),
        });
      }

      if (fileRows.length === 0 && track.shellCalls === 0 && !track.trackingFailure) return;

      this.deps.store.saveTurnChanges(
        {
          sessionId: info.sessionId,
          turnId: info.turnId,
          cwd: track.canonicalCwd,
          trackedByGit,
          ...(track.trackingFailure ? { trackingFailure: track.trackingFailure } : {}),
          shellCalls: track.shellCalls,
          updatedAt: this.now(),
        },
        fileRows,
      );
      this.deps.rpc.notify("changes/updated", { sessionId: info.sessionId, turnId: info.turnId });
    });
    await persistTurn.finally(() => track.images.close());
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

  async diff(sessionId: SessionId, turnId: TurnId, path: string, signal?: AbortSignal): Promise<FileDiff> {
    signal?.throwIfAborted();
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

    const computed = await this.diffs.compute(
      row.display,
      async () => {
        const before = row.beforeHash === null ? null : await this.deps.store.readBlob(sessionId, row.beforeHash);
        signal?.throwIfAborted();
        const after = row.afterHash === null ? null : await this.deps.store.readBlob(sessionId, row.afterHash);
        if ((row.beforeHash !== null && before === null) || (row.afterHash !== null && after === null)) return null;
        return { before, after };
      },
      false,
      signal,
    );
    if (computed === null) {
      return { kind: "unavailable", path: row.path, display: row.display, reason: "incomplete" };
    }
    if (computed.binary) {
      return { kind: "binary", path: row.path, display: row.display, status: row.status };
    }
    return {
      kind: "text",
      path: row.path,
      display: row.display,
      status: row.status,
      before: row.beforeHash !== null,
      after: row.afterHash !== null,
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

  prepareRestore(sessionId: SessionId, throughTurnId: TurnId, includeUnknown = false) {
    this.requireSession(sessionId);
    return this.enqueueSession(sessionId, () => this.checkpoints.prepare(sessionId, throughTurnId, includeUnknown));
  }

  restoreCheckpoint(
    sessionId: SessionId,
    throughTurnId: TurnId,
    revision: string,
    force = false,
    includeUnknown = false,
  ) {
    this.requireSession(sessionId);
    return this.enqueueSession(sessionId, () =>
      this.checkpoints.restore(sessionId, throughTurnId, revision, force, includeUnknown),
    );
  }

  getRestoreStatus(sessionId: SessionId) {
    this.requireSession(sessionId);
    return this.deps.store.restore.list(sessionId);
  }

  recoverPreviousFiles(sessionId: SessionId, id: string) {
    this.requireSession(sessionId);
    return this.enqueueSession(sessionId, () => this.checkpoints.recover(sessionId, id));
  }

  private withActionLocks(sessionId: SessionId, paths: string[], task: () => Promise<ChangeActionResult>) {
    return this.deps.sessions.withCheckpointLock(sessionId, () => runWithFileLocks(paths, task));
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
      const turnRow = this.deps.store.getTurnRow(sessionId, turnId);
      // Keep recorded `turn.cwd` lexical (never resolve live junctions here!) so `verifyRootIsNotRedirected`
      // can detect if the workspace root itself or an ancestor above it was later replaced by a junction/symlink.
      const recordedTurnCwd = turnRow === undefined ? null : normalizeRecordedRoot(turnRow.cwd);
      const allRows = this.deps.store.getFileRows(sessionId, turnId);
      const selected =
        options?.paths === undefined
          ? allRows
          : allRows.filter((row) => options.paths?.includes(row.path) || options.paths?.includes(row.display));

      return this.withActionLocks(
        sessionId,
        selected.map((row) => row.path),
        async () => {
          interface PlannedRow {
            readonly row: StoredChangeFileRow;
            readonly diskBuf: Uint8Array | null;
            readonly hasConflict: boolean;
            readonly targetBytes: Uint8Array | null;
            readonly targetHash: string | null;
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

            // Enforce strict workspace containment & reject symbolic links (and legacy outside-project snapshots) before reading!
            const boundary = await verifyUndoBoundary(row, recordedTurnCwd);
            if (!boundary.ok) {
              preflightResults.push({
                path: row.path,
                display: row.display,
                outcome: boundary.outcome,
                reason: boundary.reason,
              });
              continue;
            }

            // Read current regular-file bytes via `lstat` (never follow symlinks, including dangling symlinks).
            let diskBuf: Uint8Array | null = null;
            try {
              const info = await lstat(row.path);
              if (info.isSymbolicLink()) {
                preflightResults.push({
                  path: row.path,
                  display: row.display,
                  outcome: "conflict",
                  reason: "path is a symbolic link",
                });
                continue;
              }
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
            } catch (error) {
              if (!isMissingFsError(error)) {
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

            plan.push({ row, diskBuf, hasConflict, targetBytes, targetHash, hadOverrideBackup });
          }

          const preflightConflicts = preflightResults.filter((r) => r.outcome === "conflict").length;
          if (!force && preflightConflicts > 0) {
            return {
              results: preflightResults,
              changedCount: 0,
              conflictCount: preflightConflicts,
            };
          }

          // Phase 2: Re-verify turn state before committing backups & disk writes cleanly.
          if (this.deps.sessions.isRunning(sessionId)) {
            throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo or redo while a turn is running", {
              details: { sessionId, turnId },
            });
          }
          const results: ChangeActionItemResult[] = [...preflightResults];
          const updates: {
            path: string;
            state: "applied" | "reverted";
            overrideHash: string | null;
            retainBackup: boolean;
          }[] = [];
          const changedDisplays: string[] = [];

          // Back up the entire set of conflicts before changing the first file. The journal
          // remains authoritative if the process exits before the per-turn states commit.
          const backups: RecoveryFile[] = [];
          for (const { row, diskBuf, hasConflict, targetHash } of plan) {
            // A clean existing file already has a snapshot, but also needs a journal
            // entry if the Host exits between parking it and linking the new version.
            if (!hasConflict && diskBuf === null) continue;
            try {
              let previousHash: string | null = null;
              if (diskBuf !== null) {
                const saved = hasConflict
                  ? await this.deps.store.writeBlob(sessionId, diskBuf)
                  : { ok: true as const, hash: sha256Hex(diskBuf) };
                if (!saved.ok) throw new Error(saved.reason);
                if (saved.hash !== sha256Hex(diskBuf) || !(await this.deps.store.readBlob(sessionId, saved.hash))) {
                  throw new Error("could not verify the saved contents");
                }
                previousHash = saved.hash;
              }
              backups.push({ path: row.path, display: row.display, previousHash, targetHash });
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              this.deps.logWarn?.("failed to preserve conflicting disk edit", { action, path: row.path, reason });
              await this.deps.store.gcUnreferencedBlobs(sessionId);
              results.push({
                path: row.path,
                display: row.display,
                outcome: "unavailable",
                reason: `backup failed: ${reason}`,
              });
              return { results, changedCount: 0, conflictCount: preflightConflicts };
            }
          }
          let recoveryId: string | undefined;
          if (backups.length) {
            try {
              if (!recordedTurnCwd) throw new Error("Missing original working directory");
              recoveryId = this.deps.store.restore.begin(sessionId, turnId, recordedTurnCwd, backups, this.now());
            } catch (error) {
              await this.deps.store.gcUnreferencedBlobs(sessionId);
              throw new SokamiError(ChangesErrorCode.backupFailed, "could not commit recovery backups", {
                cause: error,
              });
            }
          }

          try {
            for (const item of plan) {
              const { row, diskBuf, hasConflict, targetBytes } = item;
              const nextOverrideHash =
                hasConflict && action === "undo"
                  ? diskBuf === null
                    ? OVERRIDE_ABSENT_SENTINEL
                    : sha256Hex(diskBuf)
                  : null;
              const hadOverrideBackup = item.hadOverrideBackup || hasConflict;

              // Re-verify workspace & symlink boundary right before disk write/unlink so neither legacy rows nor late symlink swaps can write outside.
              const boundary = await verifyUndoBoundary(row, recordedTurnCwd);
              if (!boundary.ok) {
                results.push({
                  path: row.path,
                  display: row.display,
                  outcome: boundary.outcome,
                  reason: boundary.reason,
                });
                continue;
              }
              const expectedHash = diskBuf === null ? null : sha256Hex(diskBuf);
              const verifyBeforePublish = async () => {
                const currentBoundary = await verifyUndoBoundary(row, recordedTurnCwd);
                if (!currentBoundary.ok) throw new Error(currentBoundary.reason);
                const disk = await readVersion(row.path, this.maxFileBytes);
                if (disk.hash !== expectedHash) throw new Error("file changed before write");
                if (recoveryId) this.deps.store.restore.markAttempt(recoveryId, row.path);
              };
              try {
                await publishChange(
                  row.path,
                  expectedHash,
                  targetBytes,
                  this.maxFileBytes,
                  verifyBeforePublish,
                  recoveryId,
                );
              } catch (error) {
                if (recoveryId && rejectedBeforePublish(error))
                  this.deps.store.restore.discardAttempt(recoveryId, row.path);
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
                retainBackup: action === "redo" && hasConflict,
              });
              changedDisplays.push(row.display);
              results.push({
                path: row.path,
                display: row.display,
                outcome: "done",
                ...(hadOverrideBackup ? { hadOverrideBackup: true } : {}),
              });
            }
          } finally {
            if (updates.length || recoveryId) {
              this.deps.store.recordFileStateUpdates(sessionId, turnId, action, force, updates, this.now(), recoveryId);
            }
            if (updates.length > 0) {
              const verb = action === "undo" ? "reverted to their pre-turn state" : "re-applied";
              const fileList = changedDisplays
                .slice(0, 50)
                .map((f) => `- ${f}`)
                .join("\n");
              const suffix = changedDisplays.length > 50 ? `\n- ... and ${changedDisplays.length - 50} more files` : "";
              try {
                this.deps.sessions.appendContextMessage(sessionId, {
                  source: "workspace-changes",
                  text: `The user manually ${verb} the following file(s) from turn ${turnId}:\n${fileList}${suffix}\nRe-read these files before making further assumptions or edits.`,
                });
              } finally {
                this.deps.rpc.notify("changes/updated", { sessionId, turnId });
              }
            }
          }

          return {
            results,
            changedCount: updates.length,
            conflictCount: results.filter((r) => r.outcome === "conflict").length,
          };
        },
      );
    });
  }

  private async cleanupActiveTurn(track: ActiveTurnTrack): Promise<void> {
    await track.images.close();
    const scratch = await track.gitStartPromise;
    if (scratch) await rm(scratch.scratchDir, { recursive: true, force: true });
  }

  async closeCaptures() {
    const pending = Array.from(this.activeTurns.values());
    this.activeTurns.clear();
    await Promise.all([this.diffs.close(), ...pending.map((track) => this.cleanupActiveTurn(track))]);
  }

  deleteTurns(sessionId: SessionId, turnIds: readonly TurnId[], anchorId?: TurnId): Promise<readonly TurnId[]> {
    if (turnIds.length === 0) return Promise.resolve([]);
    return this.enqueueSession(sessionId, async () => {
      for (const turnId of turnIds) {
        const key = this.turnKey(sessionId, turnId);
        const track = this.activeTurns.get(key);
        if (track !== undefined) {
          this.activeTurns.delete(key);
          await this.cleanupActiveTurn(track);
        }
      }
      return this.deps.store.deleteTurns(sessionId, turnIds, anchorId);
    });
  }

  deleteSession(sessionId: SessionId): Promise<void> {
    return this.enqueueSession(sessionId, async () => {
      for (const [key, track] of [...this.activeTurns]) {
        if (track.sessionId === sessionId) {
          this.activeTurns.delete(key);
          await this.cleanupActiveTurn(track);
        }
      }
      await this.deps.store.deleteSession(sessionId);
    });
  }
}
