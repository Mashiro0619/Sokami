// ChangesService (`ctx.changes`): dual-track turn change tracking, on-demand diffs, and conflict-aware reversible Undo/Redo.

import { lstatSync, realpathSync } from "node:fs";
import { lstat, readFile, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { KeyedMutex, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { ToolExecutionContext, ToolTargetDescriptor } from "@sokami/host-tools";
import { atomicWriteBytes, sha256Hex } from "@sokami/text-io";
import { computeBufferDiff } from "./diff.ts";
import {
  finishGitTurnSnapshot,
  type GitTurnScratch,
  isGitLfsPointerBytes,
  startGitTurnSnapshot,
} from "./git-snapshot.ts";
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

/**
 * Strips Windows `\\?\<drive>:\` and `\\?\UNC\` extended-length path prefixes (case-insensitive) without turning
 * `\\?\Volume{...}\` or `\\?\GLOBALROOT\...` device paths into fake relative paths.
 */
function stripWindowsExtendedPrefix(rawPath: string): string {
  if (process.platform !== "win32") return rawPath;
  if (/^[\\/]{2}\?[\\/]unc[\\/]/i.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`;
  }
  if (/^[\\/]{2}\?[\\/][a-z]:(?:[\\/]|$)/i.test(rawPath)) {
    return rawPath.slice(4);
  }
  return rawPath;
}

/**
 * Canonicalizes a path with forward slashes without dereferencing a symbolic link leaf.
 * Walks up to the nearest existing ancestor so Windows 8.3 short names expand even when 2+ nested subdirs do not exist yet.
 */
export function canonicalChangePath(rawPath: string): string {
  const abs = resolve(stripWindowsExtendedPrefix(rawPath));
  try {
    if (!lstatSync(abs).isSymbolicLink()) {
      return stripWindowsExtendedPrefix(realpathSync.native(abs)).replaceAll("\\", "/");
    }
  } catch {
    // Missing or unreadable leaf; walk up to the nearest existing ancestor.
  }
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = dirname(cursor);
    const leaf = basename(cursor);
    if (parent === cursor) {
      return abs.replaceAll("\\", "/");
    }
    missingTail.unshift(leaf);
    cursor = parent;
    try {
      const st = lstatSync(cursor);
      const base = st.isSymbolicLink() ? cursor : stripWindowsExtendedPrefix(realpathSync.native(cursor));
      return join(base, ...missingTail).replaceAll("\\", "/");
    } catch {
      // Keep walking upward until an existing ancestor is found.
    }
  }
}

/** Joins a repo-relative POSIX path onto a canonical root without resolving symlink components inside `relPath`. */
function canonicalRepoEntryPath(canonicalRepoRoot: string, relPosixPath: string): string {
  const segments = relPosixPath.split("/").filter((s) => s !== "");
  return join(canonicalRepoRoot, ...segments).replaceAll("\\", "/");
}

/** Normalizes a recorded directory path lexically without following any live symlink or junction on disk. */
function normalizeRecordedRoot(rawCwd: string): string {
  const normalized = resolve(stripWindowsExtendedPrefix(rawCwd)).replaceAll("\\", "/");
  if (normalized === "/" || /^[a-zA-Z]:\/$/.test(normalized)) return normalized;
  if (/^[a-zA-Z]:$/.test(normalized)) return `${normalized}/`;
  return normalized.replace(/\/+$/, "");
}

/**
 * Resolves the real canonical directory path of a workspace root at turn capture time.
 * Unlike `canonicalChangePath` (which never dereferences file symlinks), a workspace opened via a pre-existing
 * user junction/symlink alias resolves once to its real directory at capture time, and undo/redo enforces that
 * this recorded real root has not been subsequently redirected.
 */
function canonicalWorkspaceRoot(rawCwd: string): string {
  const abs = resolve(stripWindowsExtendedPrefix(rawCwd));
  try {
    return normalizeRecordedRoot(realpathSync.native(abs));
  } catch {
    return normalizeRecordedRoot(abs);
  }
}

/**
 * Returns the normalized POSIX relative path of `targetPath` strictly inside `rootDir`, or `null` if equal or outside.
 * Validates full path segments (`seg === "."` / `seg === ".."`) rather than string prefixes so legitimate workspace
 * filenames starting with two dots (such as `..notes.txt`) are never misclassified as parent traversal.
 */
function relativeInsideRoot(rootDir: string, targetPath: string): string | null {
  const rel = relative(stripWindowsExtendedPrefix(rootDir), stripWindowsExtendedPrefix(targetPath)).replaceAll(
    "\\",
    "/",
  );
  if (rel === "" || isAbsolute(rel) || (process.platform === "win32" && rel.includes(":"))) {
    return null;
  }
  const segments = rel.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return rel;
}

/** Verifies that `expectedCanonicalRoot` itself exists as a real directory and neither it nor any ancestor is redirected by a symlink/junction. */
async function verifyRootIsNotRedirected(
  expectedCanonicalRoot: string,
): Promise<{ ok: true } | { ok: false; outcome: "conflict"; reason: string }> {
  try {
    const rootInfo = await lstat(expectedCanonicalRoot);
    if (rootInfo.isSymbolicLink()) {
      return { ok: false, outcome: "conflict", reason: "workspace root is a symbolic link or junction" };
    }
    if (!rootInfo.isDirectory()) {
      return { ok: false, outcome: "conflict", reason: "workspace root is no longer a directory" };
    }
    const liveRealRoot = normalizeRecordedRoot(realpathSync.native(expectedCanonicalRoot));
    if (pathMapKey(liveRealRoot) !== pathMapKey(expectedCanonicalRoot)) {
      return {
        ok: false,
        outcome: "conflict",
        reason: "workspace root is redirected by a symbolic link or junction",
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      outcome: "conflict",
      reason: isMissingFsError(error) ? "workspace root no longer exists" : "unable to verify workspace root",
    };
  }
}

/** Returns true if `baseDir` itself or any existing segment along `relPosixPath` under `baseDir` is a symbolic link or junction. */
async function hasSymlinkInRelativePath(baseDir: string, relPosixPath: string): Promise<boolean> {
  try {
    const baseInfo = await lstat(baseDir);
    if (baseInfo.isSymbolicLink()) return true;
  } catch (error) {
    if (!isMissingFsError(error)) return true;
  }
  const segments = relPosixPath.split("/").filter((s) => s !== "");
  let current = baseDir;
  for (const seg of segments) {
    current = join(current, seg);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      return true;
    }
  }
  return false;
}

/** Recovers the canonical workspace root prefix for a row whose `display` is workspace-relative. */
function deriveWorkspaceRoot(row: Pick<StoredChangeFileRow, "path" | "display">): string | null {
  if (row.display === "" || row.display === row.path || isAbsolute(row.display)) return null;
  if (process.platform === "win32" && row.display.includes(":")) return null;
  const parts = row.display.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  const suffix = `/${row.display}`;
  const pathKey = pathMapKey(row.path);
  const suffixKey = pathMapKey(suffix);
  if (!pathKey.endsWith(suffixKey)) return null;
  const rootLen = row.path.length - suffix.length;
  if (rootLen < 0) return null;
  const rawRoot = rootLen === 0 ? "/" : row.path.slice(0, rootLen);
  return /^[a-zA-Z]:$/.test(rawRoot) ? `${rawRoot}/` : rawRoot;
}

/**
 * Verifies that `row.path` provably lies inside the turn's recorded workspace root, that the workspace root itself
 * (and its ancestors) has not been redirected via a junction or symlink, and that no segment under the root is a
 * symbolic link. Fail-closed against legacy outside-project snapshots (`display === path` outside `turn.cwd`).
 */
async function verifyUndoBoundary(
  row: Pick<StoredChangeFileRow, "path" | "display" | "source">,
  recordedTurnCwd: string | null,
): Promise<{ ok: true } | { ok: false; outcome: "unavailable" | "conflict"; reason: string }> {
  const workspaceRoot = deriveWorkspaceRoot(row);
  let effectiveRoot: string;
  let effectiveRel: string;

  if (workspaceRoot === null) {
    if (recordedTurnCwd === null) {
      return {
        ok: false,
        outcome: "unavailable",
        reason: "snapshot path is outside workspace boundary",
      };
    }
    const rel = relativeInsideRoot(recordedTurnCwd, row.path);
    if (rel === null) {
      return {
        ok: false,
        outcome: "unavailable",
        reason: "snapshot path is outside workspace boundary",
      };
    }
    effectiveRoot = recordedTurnCwd;
    effectiveRel = rel;
  } else {
    if (recordedTurnCwd !== null && pathMapKey(workspaceRoot) !== pathMapKey(recordedTurnCwd)) {
      return {
        ok: false,
        outcome: "unavailable",
        reason: "snapshot path is outside workspace boundary",
      };
    }
    effectiveRoot = workspaceRoot;
    effectiveRel = row.display;
  }

  const rootCheck = await verifyRootIsNotRedirected(effectiveRoot);
  if (!rootCheck.ok) return rootCheck;

  if (await hasSymlinkInRelativePath(effectiveRoot, effectiveRel)) {
    return {
      ok: false,
      outcome: "conflict",
      reason: "path traverses a symbolic link",
    };
  }
  return { ok: true };
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function pathMapKey(canonicalPath: string): string {
  return process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
}

function displayRelative(canonicalPath: string, canonicalCwd: string): string {
  return relativeInsideRoot(canonicalCwd, canonicalPath) ?? canonicalPath;
}

interface ToolCapturedBefore {
  readonly path: string;
  /** `null` means file did not exist prior to the turn. */
  readonly beforeBuf: Uint8Array | null;
  readonly oversized: boolean;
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
  readonly toolBefores: Map<string, ToolCapturedBefore>;
}

export interface ChangesServiceDeps {
  store: ChangesStore;
  sessions: Pick<SessionService, "getSummary" | "isRunning" | "appendContextMessage">;
  rpc: Pick<RpcService, "notifyOrigin">;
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
  private readonly sessionQueues = new KeyedMutex();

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
      track.gitStartPromise = startGitTurnSnapshot(track.cwd, this.deps.scratchBaseDir);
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
        try {
          const info = await lstat(inspectTarget);
          if (info.isSymbolicLink() || !info.isFile()) continue;
          if (info.size > this.maxFileBytes) {
            track.toolBefores.set(mapKey, {
              path: canonical,
              beforeBuf: null,
              oversized: true,
              beforeExternalMutation,
            });
          } else {
            const buf = await readFile(inspectTarget);
            track.toolBefores.set(mapKey, {
              path: canonical,
              beforeBuf: buf,
              oversized: false,
              beforeExternalMutation,
            });
          }
        } catch (error) {
          if (isMissingFsError(error)) {
            track.toolBefores.set(mapKey, {
              path: canonical,
              beforeBuf: null,
              oversized: false,
              beforeExternalMutation,
            });
          }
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
        unstoredReason?: UnstoredReason;
      }
    >();

    // 1. Collect Git track changes (covers shell commands, formatters, codegens, and file tools inside repo).
    // Preserve worktree-formatted bytes (e.g. `.gitattributes` `eol=crlf` / `core.autocrlf=true`) for undo hash verification & restoration:
    // - `beforeBuf`: materialize via `git --attr-source=<startTree> cat-file --filters --path=<relPath>` (or raw disk capture when merged with file-tool track below).
    // - `afterBuf`: read exact raw bytes of the regular file on disk via `lstat` (never following symlinks!).
    if (scratch !== null) {
      trackedByGit = true;
      const finished = await finishGitTurnSnapshot(scratch);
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
            merged.set(mapKey, {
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
          let beforeBuf: Uint8Array | null = null;
          let beforeOversized = false;
          let beforeIncomplete = false;
          if (entry.beforeOid !== null) {
            if (trustedToolBefore?.oversized) {
              // File on disk before the turn exceeded `maxFileBytes` (e.g. smudged LFS binary whose index blob is 130B).
              beforeOversized = true;
            } else if (beforeFiltered) {
              // Base index holds a cleaned/LFS pointer blob; raw pre-turn bytes are only recoverable if file-tool track
              // captured them strictly BEFORE any shell/external mutation in this turn!
              if (trustedToolBefore === undefined || trustedToolBefore.beforeBuf === null) {
                beforeIncomplete = true;
              } else {
                beforeBuf = trustedToolBefore.beforeBuf;
              }
            } else {
              const beforeSize = await finished.readBlobSize(entry.beforeOid);
              if (beforeSize !== null && beforeSize > this.maxFileBytes) {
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
                } else {
                  afterBuf = await readFile(entry.absPath);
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
            merged.set(mapKey, {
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
          merged.set(mapKey, {
            path: canonical,
            source: "git",
            status: entry.status,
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
      const existing = merged.get(mapKey);
      if (existing !== undefined) {
        existing.source = "both";
        if (
          captured.beforeExternalMutation &&
          !captured.oversized &&
          existing.unstoredReason === undefined &&
          !(existing.beforeBuf !== null && captured.beforeBuf === null)
        ) {
          existing.beforeBuf = captured.beforeBuf;
        }
        continue;
      }
      const relToCwd = displayRelative(captured.path, track.canonicalCwd);
      const traversesSymlink =
        relToCwd !== captured.path && (await hasSymlinkInRelativePath(track.canonicalCwd, relToCwd));
      if (traversesSymlink) {
        merged.set(mapKey, {
          path: captured.path,
          source: "tool",
          status: captured.beforeBuf === null ? "added" : "modified",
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
            afterBuf = await readFile(captured.path);
          }
        } else {
          afterUnreadable = true;
        }
      } catch (error) {
        if (!isMissingFsError(error)) {
          afterUnreadable = true;
        }
      }

      if (afterIsSymlink || afterUnreadable) {
        merged.set(mapKey, {
          path: captured.path,
          source: "tool",
          status: captured.beforeBuf === null ? "added" : "modified",
          beforeBuf: null,
          afterBuf: null,
          unstoredReason: "incomplete",
        });
        continue;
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
        ...(oversized ? { unstoredReason: "oversized" as const } : {}),
      });
    }

    // 3. Persist blobs and compute net diff counts inside the per-session queue so concurrent
    //    `session.rewound` / `deleteTurns` blob GC cannot race between `writeBlob` and `saveTurnChanges`.
    await this.enqueueSession(info.sessionId, async () => {
      if (this.deps.sessions.getSummary(info.sessionId) === undefined) return;
      const fileRows: Omit<StoredChangeFileRow, "sessionId" | "turnId" | "updatedAt">[] = [];
      for (const item of merged.values()) {
        const display = displayRelative(item.path, track.canonicalCwd);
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
          cwd: track.canonicalCwd,
          trackedByGit,
          shellCalls: track.shellCalls,
          updatedAt: this.now(),
        },
        fileRows,
      );
      this.deps.rpc.notifyOrigin("local", "changes/updated", { sessionId: info.sessionId, turnId: info.turnId });
    });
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

  /**
   * Atomically preflights and reverts the net file edits across `turnIds` (used before `session/rewind` so disk
   * snapshots are restored with zero partial reverts before `session.rewound` prunes those turns).
   * Detects both live external modifications AND inter-turn manual edits (`prev.afterHash !== next.beforeHash`).
   */
  undoAfterTurn(
    sessionId: SessionId,
    turnIds: readonly TurnId[],
    options?: { force?: boolean; skipContextNote?: boolean },
  ): Promise<ChangeActionResult> {
    this.requireSession(sessionId);
    const uniqueIds = Array.from(new Set(turnIds));
    if (uniqueIds.length === 0) {
      return Promise.resolve({ results: [], changedCount: 0, conflictCount: 0 });
    }
    return this.enqueueSession(sessionId, async () => {
      if (this.deps.sessions.isRunning(sessionId)) {
        throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo while a turn is running", {
          details: { sessionId },
        });
      }
      const force = options?.force === true;
      const wanted = new Set<TurnId>(uniqueIds);
      // Order turns strictly chronologically via persisted store ordering so hash chains stay exact regardless of caller ordering.
      const sessionOrder = this.deps.store
        .listSessionTurnChanges(sessionId)
        .map((t) => t.turnId)
        .filter((id) => wanted.has(id));
      for (const id of uniqueIds) {
        if (!sessionOrder.includes(id)) sessionOrder.push(id);
      }

      interface ChainLink {
        readonly turnId: TurnId;
        readonly recordedTurnCwd: string | null;
        readonly row: StoredChangeFileRow;
      }

      const chains = new Map<string, ChainLink[]>();
      const preflightResults: ChangeActionItemResult[] = [];
      const unavailablePaths = new Set<string>();

      for (const turnId of sessionOrder) {
        const turnRow = this.deps.store.getTurnRow(sessionId, turnId);
        const recordedTurnCwd = turnRow === undefined ? null : normalizeRecordedRoot(turnRow.cwd);
        const rows = this.deps.store.getFileRows(sessionId, turnId);
        for (const row of rows) {
          const key = pathMapKey(row.path);
          if (!row.stored) {
            if (!unavailablePaths.has(key)) {
              unavailablePaths.add(key);
              preflightResults.push({
                path: row.path,
                display: row.display,
                outcome: "unavailable",
                reason: row.unstoredReason ?? "incomplete",
              });
            }
            continue;
          }
          if (row.state !== "applied") continue;
          const list = chains.get(key) ?? [];
          list.push({ turnId, recordedTurnCwd, row });
          chains.set(key, list);
        }
      }

      interface PlannedChain {
        readonly earliest: ChainLink;
        readonly latest: ChainLink;
        readonly chain: readonly ChainLink[];
        readonly diskBuf: Uint8Array | null;
        readonly hasConflict: boolean;
        readonly targetBytes: Uint8Array | null;
      }

      const plan: PlannedChain[] = [];

      // Phase 1: Preflight every unique canonical file path BEFORE mutating a single byte on disk.
      for (const [key, chain] of chains) {
        if (unavailablePaths.has(key)) continue;
        const earliest = chain[0];
        const latest = chain.at(-1);
        if (earliest === undefined || latest === undefined) continue;

        let boundaryFail: { outcome: "unavailable" | "conflict"; reason: string } | null = null;
        for (const link of chain) {
          const check = await verifyUndoBoundary(link.row, link.recordedTurnCwd);
          if (!check.ok) {
            boundaryFail = { outcome: check.outcome, reason: check.reason };
            break;
          }
        }
        if (boundaryFail !== null) {
          preflightResults.push({
            path: latest.row.path,
            display: latest.row.display,
            outcome: boundaryFail.outcome,
            reason: boundaryFail.reason,
          });
          continue;
        }

        let interTurnModified = false;
        for (let i = 0; i < chain.length - 1; i += 1) {
          const prev = chain[i]?.row;
          const next = chain[i + 1]?.row;
          if (prev !== undefined && next !== undefined && prev.afterHash !== next.beforeHash) {
            interTurnModified = true;
            break;
          }
        }

        let diskBuf: Uint8Array | null = null;
        let readFailed = false;
        try {
          const info = await lstat(latest.row.path);
          if (info.isSymbolicLink() || !info.isFile()) {
            preflightResults.push({
              path: latest.row.path,
              display: latest.row.display,
              outcome: "conflict",
              reason: info.isSymbolicLink() ? "path is a symbolic link" : "path is no longer a regular file",
            });
            readFailed = true;
          } else {
            diskBuf = await readFile(latest.row.path);
          }
        } catch (error) {
          if (!isMissingFsError(error)) {
            preflightResults.push({
              path: latest.row.path,
              display: latest.row.display,
              outcome: "conflict",
              reason: "unable to read current file",
            });
            readFailed = true;
          }
        }
        if (readFailed) continue;

        const diskHash = diskBuf === null ? null : sha256Hex(diskBuf);
        const diskMismatch = diskHash !== latest.row.afterHash;
        const hasConflict = diskMismatch || interTurnModified;

        if (hasConflict && !force) {
          preflightResults.push({
            path: latest.row.path,
            display: latest.row.display,
            outcome: "conflict",
            reason: diskMismatch
              ? diskBuf === null
                ? "file was deleted externally"
                : "file was modified externally"
              : "file was modified externally between turns",
          });
          continue;
        }

        let targetBytes: Uint8Array | null = null;
        if (earliest.row.beforeHash !== null) {
          targetBytes = await this.deps.store.readBlob(sessionId, earliest.row.beforeHash);
          if (targetBytes === null) {
            preflightResults.push({
              path: latest.row.path,
              display: latest.row.display,
              outcome: "unavailable",
              reason: "snapshot blob missing",
            });
            continue;
          }
        }

        plan.push({ earliest, latest, chain, diskBuf, hasConflict, targetBytes });
      }

      const preflightConflicts = preflightResults.filter((r) => r.outcome === "conflict").length;
      if (!force && preflightConflicts > 0) {
        return {
          results: preflightResults,
          changedCount: 0,
          conflictCount: preflightConflicts,
        };
      }

      // Phase 2: Re-verify turn state & symlink boundaries and write/unlink net pre-range bytes atomically.
      if (this.deps.sessions.isRunning(sessionId)) {
        throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo while a turn is running", {
          details: { sessionId },
        });
      }
      const results: ChangeActionItemResult[] = [...preflightResults];
      const updatesByTurn = new Map<
        TurnId,
        { path: string; state: "applied" | "reverted"; overrideHash: string | null }[]
      >();
      const changedDisplays: string[] = [];
      let changedCount = 0;

      try {
        for (const item of plan) {
          const { latest, chain, diskBuf, hasConflict, targetBytes } = item;
          let nextOverrideHash: string | null = null;
          let hadOverrideBackup = false;

          if (hasConflict && force) {
            if (diskBuf === null) {
              nextOverrideHash = OVERRIDE_ABSENT_SENTINEL;
              hadOverrideBackup = true;
            } else {
              try {
                const saved = await this.deps.store.writeBlob(sessionId, diskBuf);
                if (!saved.ok) {
                  results.push({
                    path: latest.row.path,
                    display: latest.row.display,
                    outcome: "unavailable",
                    reason:
                      saved.reason === "oversized"
                        ? "backup failed: current file exceeds single-file snapshot limit"
                        : "backup failed: session snapshot budget exceeded",
                  });
                  continue;
                }
                nextOverrideHash = saved.hash;
                hadOverrideBackup = true;
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                results.push({
                  path: latest.row.path,
                  display: latest.row.display,
                  outcome: "unavailable",
                  reason: `backup failed: ${msg}`,
                });
                continue;
              }
            }
          }

          const boundary = await verifyUndoBoundary(latest.row, latest.recordedTurnCwd);
          if (!boundary.ok) {
            results.push({
              path: latest.row.path,
              display: latest.row.display,
              outcome: boundary.outcome,
              reason: boundary.reason,
            });
            continue;
          }

          let targetExists = false;
          try {
            const liveInfo = await lstat(latest.row.path);
            if (liveInfo.isSymbolicLink() || !liveInfo.isFile()) {
              results.push({
                path: latest.row.path,
                display: latest.row.display,
                outcome: "conflict",
                reason: liveInfo.isSymbolicLink() ? "path is a symbolic link" : "path is no longer a regular file",
              });
              continue;
            }
            targetExists = true;
          } catch (error) {
            if (!isMissingFsError(error)) {
              results.push({
                path: latest.row.path,
                display: latest.row.display,
                outcome: "conflict",
                reason: "unable to inspect target path",
              });
              continue;
            }
          }

          if (this.deps.sessions.isRunning(sessionId)) {
            throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo while a turn is running", {
              details: { sessionId },
            });
          }

          try {
            if (targetBytes === null) {
              if (targetExists) await unlink(latest.row.path);
            } else {
              await atomicWriteBytes(latest.row.path, targetBytes);
            }
          } catch (error) {
            results.push({
              path: latest.row.path,
              display: latest.row.display,
              outcome: "conflict",
              reason: error instanceof Error ? error.message : String(error),
            });
            continue;
          }

          for (const link of chain) {
            const list = updatesByTurn.get(link.turnId) ?? [];
            list.push({
              path: link.row.path,
              state: "reverted",
              overrideHash: link === latest ? nextOverrideHash : null,
            });
            updatesByTurn.set(link.turnId, list);
          }
          changedCount += 1;
          changedDisplays.push(latest.row.display);
          results.push({
            path: latest.row.path,
            display: latest.row.display,
            outcome: "done",
            ...(hadOverrideBackup ? { hadOverrideBackup: true } : {}),
          });
        }
      } finally {
        const now = this.now();
        for (const [turnId, updates] of updatesByTurn) {
          this.deps.store.recordFileStateUpdates(sessionId, turnId, "undo", force, updates, now);
          this.deps.rpc.notifyOrigin("local", "changes/updated", { sessionId, turnId });
        }
        if (changedDisplays.length > 0 && options?.skipContextNote !== true) {
          const fileList = changedDisplays
            .slice(0, 50)
            .map((f) => `- ${f}`)
            .join("\n");
          const suffix = changedDisplays.length > 50 ? `\n- ... and ${changedDisplays.length - 50} more files` : "";
          this.deps.sessions.appendContextMessage(sessionId, {
            source: "workspace-changes",
            text: `The user restored a checkpoint and reverted the following file(s):\n${fileList}${suffix}\nRe-read these files before making further assumptions or edits.`,
          });
        }
      }

      return {
        results,
        changedCount,
        conflictCount: results.filter((r) => r.outcome === "conflict").length,
      };
    });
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

      // Phase 2: Re-verify turn state before committing backups & disk writes cleanly.
      if (this.deps.sessions.isRunning(sessionId)) {
        throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo or redo while a turn is running", {
          details: { sessionId, turnId },
        });
      }
      const results: ChangeActionItemResult[] = [...preflightResults];
      const updates: { path: string; state: "applied" | "reverted"; overrideHash: string | null }[] = [];
      const changedDisplays: string[] = [];

      try {
        for (const item of plan) {
          const { row, diskBuf, hasConflict, targetBytes } = item;
          let nextOverrideHash: string | null = null;
          let hadOverrideBackup = item.hadOverrideBackup;

          // Reversible forced-undo protection: snapshot the externally modified disk bytes BEFORE overwriting!
          // Fail closed: if backup fails (limit, budget, or disk I/O error), abort overwriting this file cleanly.
          if (action === "undo" && hasConflict && force) {
            if (diskBuf === null) {
              nextOverrideHash = OVERRIDE_ABSENT_SENTINEL;
              hadOverrideBackup = true;
            } else {
              let saved: Awaited<ReturnType<ChangesStore["writeBlob"]>>;
              try {
                saved = await this.deps.store.writeBlob(sessionId, diskBuf);
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.deps.logWarn?.("failed to persist conflicting disk backup before forced undo", {
                  path: row.path,
                  error: msg,
                });
                results.push({
                  path: row.path,
                  display: row.display,
                  outcome: "unavailable",
                  reason: `backup failed: ${msg}`,
                });
                continue;
              }
              if (saved.ok) {
                nextOverrideHash = saved.hash;
                hadOverrideBackup = true;
              } else {
                this.deps.logWarn?.("failed to backup conflicting disk bytes before forced undo", {
                  path: row.path,
                  reason: saved.reason,
                });
                results.push({
                  path: row.path,
                  display: row.display,
                  outcome: "unavailable",
                  reason:
                    saved.reason === "oversized"
                      ? "backup failed: current file exceeds single-file snapshot limit"
                      : "backup failed: session snapshot budget exceeded",
                });
                continue;
              }
            }
          }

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
          let targetExists = false;
          try {
            const liveInfo = await lstat(row.path);
            if (liveInfo.isSymbolicLink() || !liveInfo.isFile()) {
              results.push({
                path: row.path,
                display: row.display,
                outcome: "conflict",
                reason: liveInfo.isSymbolicLink() ? "path is a symbolic link" : "path is no longer a regular file",
              });
              continue;
            }
            targetExists = true;
          } catch (error) {
            if (!isMissingFsError(error)) {
              results.push({
                path: row.path,
                display: row.display,
                outcome: "conflict",
                reason: "unable to inspect target path",
              });
              continue;
            }
          }

          if (this.deps.sessions.isRunning(sessionId)) {
            throw new SokamiError(ChangesErrorCode.turnRunning, "cannot undo or redo while a turn is running", {
              details: { sessionId, turnId },
            });
          }

          try {
            if (targetBytes === null) {
              if (targetExists) await unlink(row.path);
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
      } finally {
        if (updates.length > 0) {
          this.deps.store.recordFileStateUpdates(sessionId, turnId, action, force, updates, this.now());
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
            this.deps.rpc.notifyOrigin("local", "changes/updated", { sessionId, turnId });
          }
        }
      }

      return {
        results,
        changedCount: updates.length,
        conflictCount: results.filter((r) => r.outcome === "conflict").length,
      };
    });
  }

  private async cleanupActiveTurn(track: ActiveTurnTrack): Promise<void> {
    const scratch = track.gitStartPromise === null ? null : await track.gitStartPromise.catch(() => null);
    if (scratch !== null) {
      const finished = await finishGitTurnSnapshot(scratch).catch(() => null);
      if (finished !== null) await finished.cleanup();
    }
  }

  deleteTurns(sessionId: SessionId, turnIds: readonly TurnId[]): Promise<readonly TurnId[]> {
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
      return this.deps.store.deleteTurns(sessionId, turnIds);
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
