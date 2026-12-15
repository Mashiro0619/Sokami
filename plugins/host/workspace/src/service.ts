// WorkspaceService: safe project-confined directory listing, optimistic-lock text I/O, ripgrep search, shallow watch.

import { isUtf8 } from "node:buffer";
import { constants as fsConstants, mkdirSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import type { ToolService } from "@sokami/host-tools";
import {
  atomicWriteBytes,
  detectTextFormat,
  encodeTextWithFormat,
  isLikelyBinary,
  runWithFileLocks,
  sha256Hex,
} from "@sokami/text-io";
import { publishWorkspace } from "./export-workspace.ts";
import { type FileIndexQuery, WorkspaceFileIndex } from "./find-files.ts";
import {
  type DirectoryCursor,
  type DocumentFormat,
  type DocumentVersion,
  type WorkspaceEntry,
  WorkspaceErrorCode,
  type WorkspaceFindFilesResult,
  WorkspaceLimits,
  type WorkspaceListResult,
  type WorkspaceReadFileResult,
  type WorkspaceWatchResult,
  type WorkspaceWriteFileResult,
  type WorkspaceWriteIssue,
} from "./protocol.ts";
import type { WatchManager } from "./watcher.ts";

function fileWriteIssue(error: unknown): WorkspaceWriteIssue | undefined {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOSPC":
    case "EDQUOT":
      return "diskFull";
    case "EACCES":
    case "EBUSY":
    case "EPERM":
    case "EROFS":
      return "blocked";
  }
}

async function directoryVersion(path: string): Promise<string | null> {
  const info = await stat(path, { bigint: true }).catch(() => null);
  if (!info?.isDirectory()) return null;
  return sha256Hex(Buffer.from([path, info.dev, info.ino, info.mtimeNs, info.ctimeNs].join("\0")));
}

const READ_CHUNK_BYTES = 64 * 1024;

type BoundedReadResult =
  | { readonly tooLarge: true; readonly sizeBytes: number }
  | { readonly tooLarge: false; readonly bytes: Buffer; readonly mtimeMs: number };

/** Reads at most `maxBytes` from an already-canonicalized regular file without following a swapped symlink leaf. */
async function readBoundedRegularFile(realPath: string, relPath: string, maxBytes: number): Promise<BoundedReadResult> {
  const linkInfo = await lstat(realPath).catch(() => null);
  if (linkInfo === null || linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
    throw new SokamiError(WorkspaceErrorCode.notFile, `"${relPath}" is not a regular file`);
  }
  if (linkInfo.size > maxBytes) {
    return { tooLarge: true, sizeBytes: linkInfo.size };
  }
  const noFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(realPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new SokamiError(WorkspaceErrorCode.notFile, `"${relPath}" is not a regular file`, { cause: error });
    }
    throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to read "${relPath}"`, { cause: error });
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new SokamiError(WorkspaceErrorCode.notFile, `"${relPath}" is not a regular file`);
    }
    if (fdStat.size > maxBytes) {
      return { tooLarge: true, sizeBytes: fdStat.size };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = maxBytes + 1;
    while (total < limit) {
      const toRead = Math.min(READ_CHUNK_BYTES, limit - total);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { tooLarge: true, sizeBytes: total };
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    return { tooLarge: false, bytes: Buffer.concat(chunks, total), mtimeMs: fdStat.mtimeMs };
  } catch (error) {
    if (error instanceof SokamiError) throw error;
    throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to read "${relPath}"`, { cause: error });
  } finally {
    await handle.close();
  }
}

const DIMMED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
]);

export interface ResolvedSessionWorkspace {
  readonly path: string;
  readonly projectId: ProjectId | null;
  /** True for standalone projectless sessions whose scratch folder should be created lazily on first open. */
  readonly ensureDir: boolean;
  /** True when the session has its own dedicated root (worktree or standalone scratch folder). */
  readonly isolated: boolean;
}

export interface WorkspaceServiceDeps {
  projects: Pick<ProjectService, "get">;
  tools: Pick<ToolService, "validatePath" | "isWithinRoot">;
  watcher: WatchManager;
  resolveSessionWorkspace?(sessionId: SessionId): ResolvedSessionWorkspace | undefined;
  maxReadBytes?: number;
}

function normalizeRelInput(relPath?: string): string {
  if (relPath === undefined || relPath === "" || relPath === ".") return "";
  return relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

function toForwardSlashes(p: string): string {
  return p.replaceAll("\\", "/");
}

type ListingEntry = Pick<WorkspaceEntry, "kind" | "name">;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const MAX_CACHED_NAMES = 500_000;

function compareEntries(a: ListingEntry, b: ListingEntry): number {
  const aDir = a.kind === "dir" ? 0 : 1;
  const bDir = b.kind === "dir" ? 0 : 1;
  if (aDir !== bDir) return aDir - bDir;
  return collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export class WorkspaceService extends Service {
  private readonly deps: WorkspaceServiceDeps;
  private readonly maxReadBytes: number;
  private readonly listings = new Map<string, ListingEntry[]>();
  private cachedNames = 0;
  private readonly index = new WorkspaceFileIndex();

  constructor(ctx: Context, deps: WorkspaceServiceDeps) {
    super(ctx, "workspace");
    this.deps = deps;
    this.maxReadBytes = deps.maxReadBytes ?? WorkspaceLimits.maxReadBytes;
  }

  private resolveWorkspaceRoot(
    projectId: ProjectId | null | undefined,
    sessionId?: SessionId,
    options?: { readonly allowCreate?: boolean },
  ): {
    readonly lexicalRoot: string;
    readonly realRoot: string;
    readonly effectiveProjectId: ProjectId | null;
    readonly watchSessionId?: SessionId;
  } {
    const normalizedProjectId = projectId ?? null;
    if (sessionId !== undefined) {
      const sessionWs = this.deps.resolveSessionWorkspace?.(sessionId);
      if (sessionWs !== undefined && (sessionWs.isolated || normalizedProjectId === null)) {
        if (sessionWs.ensureDir && options?.allowCreate === true) {
          mkdirSync(sessionWs.path, { recursive: true });
        }
        const validated = this.deps.tools.validatePath(sessionWs.path, sessionWs.path);
        if (!validated.ok || !validated.exists) {
          throw new SokamiError(WorkspaceErrorCode.notFound, `Workspace folder "${sessionWs.path}" is not accessible`, {
            details: { projectId: sessionWs.projectId, sessionId, path: sessionWs.path },
          });
        }
        return {
          lexicalRoot: validated.lexicalPath,
          realRoot: validated.realPath,
          effectiveProjectId: sessionWs.projectId,
          ...(sessionWs.isolated ? { watchSessionId: sessionId } : {}),
        };
      }
    }
    if (normalizedProjectId === null) {
      throw new SokamiError(WorkspaceErrorCode.projectNotFound, "Workspace requires a valid projectId or sessionId", {
        details: { ...(sessionId !== undefined ? { sessionId } : {}) },
      });
    }
    const project = this.deps.projects.get(normalizedProjectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError(WorkspaceErrorCode.projectNotFound, `Project "${normalizedProjectId}" does not exist`, {
        details: { projectId: normalizedProjectId },
      });
    }
    const validated = this.deps.tools.validatePath(project.path, project.path);
    if (!validated.ok || !validated.exists) {
      throw new SokamiError(WorkspaceErrorCode.notFound, `Project folder "${project.path}" is not accessible`, {
        details: { projectId: normalizedProjectId, path: project.path },
      });
    }
    return {
      lexicalRoot: validated.lexicalPath,
      realRoot: validated.realPath,
      effectiveProjectId: normalizedProjectId,
    };
  }

  private resolveInsideProject(
    projectId: ProjectId | null | undefined,
    relPath?: string,
    sessionId?: SessionId,
    options?: { readonly allowCreate?: boolean },
  ): {
    readonly realRoot: string;
    readonly relPath: string;
    readonly lexicalPath: string;
    readonly realPath: string;
    readonly exists: boolean;
    readonly effectiveProjectId: ProjectId | null;
    readonly watchSessionId?: SessionId;
  } {
    const { lexicalRoot, realRoot, effectiveProjectId, watchSessionId } = this.resolveWorkspaceRoot(
      projectId,
      sessionId,
      options,
    );
    const cleanRel = normalizeRelInput(relPath);
    if (cleanRel.includes("..") && cleanRel.split("/").includes("..")) {
      throw new SokamiError(WorkspaceErrorCode.outsideProject, `Path "${relPath ?? ""}" escapes the project root`, {
        details: {
          projectId: effectiveProjectId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          relPath: cleanRel,
        },
      });
    }
    const candidate = cleanRel === "" ? lexicalRoot : join(lexicalRoot, cleanRel);
    const validated = this.deps.tools.validatePath(candidate, lexicalRoot);
    if (!validated.ok) {
      throw new SokamiError(WorkspaceErrorCode.invalidPath, validated.message, {
        details: {
          projectId: effectiveProjectId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          relPath: cleanRel,
          reason: validated.reason,
        },
      });
    }
    if (!this.deps.tools.isWithinRoot(validated.realPath, realRoot)) {
      throw new SokamiError(WorkspaceErrorCode.outsideProject, `Path "${relPath ?? ""}" is outside the project root`, {
        details: {
          projectId: effectiveProjectId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          relPath: cleanRel,
        },
      });
    }
    const computedRel = toForwardSlashes(relative(realRoot, validated.realPath));
    return {
      realRoot,
      relPath: computedRel === "." ? "" : computedRel,
      lexicalPath: validated.lexicalPath,
      realPath: validated.realPath,
      exists: validated.exists,
      effectiveProjectId,
      ...(watchSessionId !== undefined ? { watchSessionId } : {}),
    };
  }

  async list(
    projectId: ProjectId | null | undefined,
    relPath?: string,
    showHidden = false,
    sessionId?: SessionId,
    cursor?: DirectoryCursor,
  ): Promise<WorkspaceListResult> {
    const target = this.resolveInsideProject(projectId, relPath, sessionId, { allowCreate: true });
    if (!target.exists) {
      throw new SokamiError(WorkspaceErrorCode.notFound, `Directory "${target.relPath || "."}" does not exist`);
    }
    const stamp = await directoryVersion(target.realPath);
    if (stamp === null) {
      throw new SokamiError(WorkspaceErrorCode.notDirectory, `"${target.relPath || "."}" is not a directory`);
    }

    const version = sha256Hex(Buffer.from([stamp, showHidden].join("\0")));
    let entries = cursor?.version === version ? this.listings.get(version) : undefined;
    if (!entries) {
      const dirents = await readdir(target.realPath, { withFileTypes: true }).catch((error: unknown) => {
        throw new SokamiError(WorkspaceErrorCode.ioFailed, "Failed to read directory", { cause: error });
      });
      entries = [];
      for (const dirent of dirents) {
        if (!showHidden && dirent.name === ".git") continue;
        const kind = dirent.isDirectory() ? "dir" : dirent.isSymbolicLink() ? "symlink" : "file";
        entries.push({ name: dirent.name, kind });
      }
      entries.sort(compareEntries);
    }
    const previous = this.listings.get(version);
    if (previous) {
      this.listings.delete(version);
      this.cachedNames -= previous.length;
    }
    const total = entries.length;
    if (total > WorkspaceLimits.maxListEntries && total <= MAX_CACHED_NAMES) {
      while (this.listings.size >= 32 || this.cachedNames + total > MAX_CACHED_NAMES) {
        const oldest = this.listings.entries().next().value;
        if (!oldest) break;
        this.listings.delete(oldest[0]);
        this.cachedNames -= oldest[1].length;
      }
      this.listings.set(version, entries);
      this.cachedNames += total;
    }
    // A stale cursor always returns a fresh first page. Never append across directory revisions.
    const offset = cursor?.version === version && cursor.offset < total ? cursor.offset : 0;
    const end = offset + WorkspaceLimits.maxListEntries;
    return {
      directoryVersion: stamp,
      entries: entries.slice(offset, end).map(({ name, kind }) => ({
        name,
        kind,
        relPath: target.relPath ? `${target.relPath}/${name}` : name,
        path: toForwardSlashes(join(target.realPath, name)),
        ...(kind === "dir" && DIMMED_DIRS.has(name) ? { dimmed: true } : {}),
      })),
      offset,
      total,
      next: end < total ? { version, offset: end } : null,
    };
  }

  async readFile(
    projectId: ProjectId | null | undefined,
    relPath: string,
    sessionId?: SessionId,
  ): Promise<WorkspaceReadFileResult> {
    const target = this.resolveInsideProject(projectId, relPath, sessionId);
    if (!target.exists) {
      return { kind: "missing", relPath: target.relPath, path: toForwardSlashes(target.realPath) };
    }
    const canonicalPath = toForwardSlashes(target.realPath);
    const read = await readBoundedRegularFile(target.realPath, relPath, this.maxReadBytes);
    if (read.tooLarge) {
      return {
        kind: "too_large",
        relPath: target.relPath,
        path: canonicalPath,
        sizeBytes: read.sizeBytes,
        maxBytes: this.maxReadBytes,
      };
    }
    const { bytes, mtimeMs } = read;
    if (isLikelyBinary(bytes) || !isUtf8(bytes)) {
      return {
        kind: "binary",
        relPath: target.relPath,
        path: canonicalPath,
        sizeBytes: bytes.byteLength,
      };
    }

    const format = detectTextFormat(bytes.toString("utf8"));
    // Always normalize line endings to `\n` for CM6 (even on majority-LF files with stray CRLF) to avoid false dirty state.
    const text = format.body.replaceAll("\r\n", "\n");

    return {
      kind: "text",
      relPath: target.relPath,
      path: canonicalPath,
      text,
      hash: sha256Hex(bytes),
      sizeBytes: bytes.byteLength,
      mtimeMs,
      lineEnding: format.eol === "\r\n" ? "crlf" : "lf",
      bom: format.hasBom,
    };
  }

  async writeFile(
    projectId: ProjectId | null | undefined,
    relPath: string,
    content: string,
    options: { version: DocumentVersion; expectedPath?: string; format?: DocumentFormat; sessionId?: SessionId },
  ): Promise<WorkspaceWriteFileResult> {
    const MAX_LOCK_RETRIES = 4;
    const sessionId = options.sessionId;
    const toLockKey = (p: string): string =>
      process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
    let lockPath = toForwardSlashes(
      this.resolveInsideProject(projectId, relPath, sessionId, { allowCreate: true }).realPath,
    );

    for (let attempt = 0; attempt < MAX_LOCK_RETRIES; attempt += 1) {
      let nextLockPath: string | null = null;
      const result = await runWithFileLocks<WorkspaceWriteFileResult | null>([lockPath], async () => {
        // Re-resolve inside the per-path critical section so `exists` reflects any preceding serialized write
        // and symlink target changes re-acquire the lock for the true destination path.
        const target = this.resolveInsideProject(projectId, relPath, sessionId, { allowCreate: true });
        const canonicalPath = toForwardSlashes(target.realPath);
        if (toLockKey(canonicalPath) !== toLockKey(lockPath)) {
          nextLockPath = canonicalPath;
          return null;
        }

        if (options.expectedPath !== undefined && toLockKey(canonicalPath) !== toLockKey(options.expectedPath)) {
          throw new SokamiError(WorkspaceErrorCode.targetChanged, "The workspace or file path has changed");
        }
        const original = options.format ?? { lineEnding: "lf", bom: false };
        let existingFormat: { eol: "\r\n" | "\n"; hasBom: boolean } = {
          eol: original.lineEnding === "crlf" ? "\r\n" : "\n",
          hasBom: original.bom,
        };
        if (target.exists) {
          const diskRead = await readBoundedRegularFile(target.realPath, relPath, this.maxReadBytes);
          if (diskRead.tooLarge) {
            throw new SokamiError(
              WorkspaceErrorCode.ioFailed,
              `File "${relPath}" (${diskRead.sizeBytes} bytes) exceeds maximum editable size (${this.maxReadBytes} bytes)`,
              {
                details: {
                  reason: "diskTooLarge" satisfies WorkspaceWriteIssue,
                  maxBytes: this.maxReadBytes,
                  sizeBytes: diskRead.sizeBytes,
                },
              },
            );
          }
          if (isLikelyBinary(diskRead.bytes) || !isUtf8(diskRead.bytes))
            throw new SokamiError(WorkspaceErrorCode.notFile, "Cannot overwrite a binary file in the text editor");
          const diskHash = sha256Hex(diskRead.bytes);
          const detected = detectTextFormat(diskRead.bytes.toString("utf8"));
          if (options.format === undefined) {
            existingFormat = { eol: detected.eol, hasBom: detected.hasBom };
          }

          if (options.version.kind === "missing" || diskHash !== options.version.hash) {
            const diskContent = detected.body.replaceAll("\r\n", "\n");
            return {
              ok: false,
              conflict: true,
              relPath: target.relPath,
              path: canonicalPath,
              diskVersion: { kind: "file", hash: diskHash },
              format: { lineEnding: detected.eol === "\r\n" ? "crlf" : "lf", bom: detected.hasBom },
              diskContent,
              diskMtimeMs: diskRead.mtimeMs,
            };
          }
        } else if (options.version.kind !== "missing") {
          // File was deleted externally after the editor loaded it: report conflict instead of silently recreating it.
          return {
            ok: false,
            conflict: true,
            relPath: target.relPath,
            path: canonicalPath,
            diskVersion: { kind: "missing" },
            format: original,
            diskContent: "",
            diskMtimeMs: 0,
          };
        }

        const encodedText = encodeTextWithFormat(content, existingFormat);
        const encodedBytes = Buffer.from(encodedText, "utf8");
        if (encodedBytes.byteLength > this.maxReadBytes) {
          throw new SokamiError(
            WorkspaceErrorCode.ioFailed,
            `Content for "${relPath}" (${encodedBytes.byteLength} bytes) exceeds maximum editable size (${this.maxReadBytes} bytes)`,
            {
              details: {
                reason: "contentTooLarge" satisfies WorkspaceWriteIssue,
                maxBytes: this.maxReadBytes,
                sizeBytes: encodedBytes.byteLength,
              },
            },
          );
        }
        // Another editor may publish while the sibling temporary file is being written or
        // while a Windows rename is blocked. A fresh pass returns the normal conflict payload.
        const externalChange = new Error("File changed during save");
        try {
          await atomicWriteBytes(target.realPath, encodedBytes, {
            createOnly: options.version.kind === "missing",
            beforePublish: async () => {
              const latest = this.resolveInsideProject(projectId, relPath, sessionId, { allowCreate: true });
              if (toLockKey(toForwardSlashes(latest.realPath)) !== toLockKey(canonicalPath)) {
                throw new SokamiError(WorkspaceErrorCode.targetChanged, "The workspace or file path has changed");
              }
              if (options.version.kind === "missing") {
                if (latest.exists) throw externalChange;
                return;
              }
              if (!latest.exists) throw externalChange;
              const current = await readBoundedRegularFile(latest.realPath, relPath, this.maxReadBytes);
              if (current.tooLarge || sha256Hex(current.bytes) !== options.version.hash) throw externalChange;
            },
          });
        } catch (error) {
          if (
            error === externalChange ||
            (options.version.kind === "missing" && (error as NodeJS.ErrnoException).code === "EEXIST")
          )
            return null;
          if (error instanceof SokamiError) throw error;
          const reason = fileWriteIssue(error);
          throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to write "${relPath}"`, {
            cause: error,
            ...(reason ? { details: { reason } } : {}),
          });
        }
        if (options.version.kind === "missing" || /(?:^|\/)(?:\.gitignore|\.ignore|\.rgignore)$/.test(target.relPath))
          this.index.invalidate({ root: target.realRoot });
        const afterInfo = await lstat(target.realPath).catch(() => null);
        return {
          ok: true,
          relPath: target.relPath,
          path: canonicalPath,
          hash: sha256Hex(encodedBytes),
          sizeBytes: encodedBytes.byteLength,
          mtimeMs: afterInfo?.mtimeMs ?? Date.now(),
        };
      });
      if (result !== null) return result;
      if (nextLockPath !== null) {
        lockPath = nextLockPath;
      }
    }
    throw new SokamiError(
      WorkspaceErrorCode.ioFailed,
      `Target path for "${relPath}" changed repeatedly while acquiring write lock`,
    );
  }

  async findFiles(
    projectId: ProjectId | null | undefined,
    query: string,
    limit?: number,
    sessionId?: SessionId,
    options?: Pick<FileIndexQuery, "preview" | "refresh">,
    signal?: AbortSignal,
  ): Promise<WorkspaceFindFilesResult> {
    const { realRoot, effectiveProjectId } = this.resolveWorkspaceRoot(projectId, sessionId, { allowCreate: true });
    const { entries, ...status } = await this.index.search(
      realRoot,
      { project: effectiveProjectId, ...(sessionId ? { session: sessionId } : {}) },
      {
        kind: "quick",
        query,
        limit: Math.min(Math.max(1, limit ?? 80), WorkspaceLimits.maxFindResults),
        ...options,
      },
      signal,
    );
    return {
      ...status,
      files: entries.map(({ path }) => ({
        name: path.slice(path.lastIndexOf("/") + 1),
        relPath: path,
        path: toForwardSlashes(join(realRoot, path)),
      })),
    };
  }

  async findReferences(
    input: {
      projectId?: ProjectId | null;
      sessionId?: SessionId;
      query?: string;
      dirPrefix?: string;
      limit?: number;
      preview?: boolean;
      refresh?: boolean;
    },
    signal?: AbortSignal,
  ) {
    const { projectId, sessionId, query, limit, ...options } = input;
    const { realRoot, effectiveProjectId } = this.resolveWorkspaceRoot(projectId, sessionId, { allowCreate: true });
    const { entries, ...status } = await this.index.search(
      realRoot,
      { project: effectiveProjectId, ...(sessionId ? { session: sessionId } : {}) },
      {
        kind: "mention",
        query: query ?? "",
        limit: Math.max(1, Math.min(200, limit ?? 30)),
        ...options,
      },
      signal,
    );
    return {
      ...status,
      entries: entries.map(({ kind, path }) => ({ kind, path, name: path.slice(path.lastIndexOf("/") + 1) })),
    };
  }

  invalidateFiles(target: {
    project?: string;
    session?: string;
    root?: string;
    removed?: string;
    added?: string;
  }): void {
    this.index.invalidate(target);
  }

  disposeFileIndex(): Promise<void> {
    return this.index.dispose();
  }

  async watch(
    projectId: ProjectId | null | undefined,
    relPaths: readonly string[],
    sessionId?: SessionId,
    owner?: string,
  ): Promise<WorkspaceWatchResult> {
    const { realRoot, effectiveProjectId, watchSessionId } = this.resolveWorkspaceRoot(projectId, sessionId, {
      allowCreate: true,
    });
    const targets: { relPath: string; absPath: string }[] = [];
    for (const rel of relPaths) {
      const resolved = this.resolveInsideProject(projectId, rel, sessionId, { allowCreate: true });
      if (resolved.exists) {
        targets.push({ relPath: resolved.relPath, absPath: resolved.realPath });
      }
    }
    const watched = await this.deps.watcher.watch(effectiveProjectId, realRoot, targets, watchSessionId, owner);
    // The initial listing can race Chokidar's ignoreInitial scan. Sample after it is ready.
    const accepted = new Set(watched);
    const versions = Object.fromEntries(
      await Promise.all(
        targets
          .filter(({ relPath }) => accepted.has(relPath))
          .map(async ({ relPath, absPath }) => [relPath, await directoryVersion(absPath)] as const),
      ),
    );
    return { watched, versions };
  }

  unwatch(
    projectId: ProjectId | null | undefined,
    relPaths: readonly string[],
    sessionId?: SessionId,
    owner?: string,
  ): Promise<readonly string[]> {
    const sessionWs = sessionId !== undefined ? this.deps.resolveSessionWorkspace?.(sessionId) : undefined;
    if (sessionId !== undefined && sessionWs === undefined) {
      // Session may already be deleted or unindexed; target its isolated watch scope directly so handles never leak.
      return this.deps.watcher.unwatch(null, relPaths, sessionId, owner);
    }
    const watchSessionId = sessionWs?.isolated ? sessionId : undefined;
    const effectiveProjectId = sessionWs !== undefined ? sessionWs.projectId : (projectId ?? null);
    return this.deps.watcher.unwatch(effectiveProjectId, relPaths, watchSessionId, owner);
  }

  dropProject(projectId: ProjectId): Promise<void> {
    this.index.invalidate({ project: projectId });
    return this.deps.watcher.dropProject(projectId);
  }

  dropSession(sessionId: SessionId): Promise<void> {
    this.index.invalidate({ session: sessionId });
    return this.deps.watcher.dropSession(sessionId);
  }

  /** Copies an isolated standalone session workspace into an existing empty external folder without mutating the source. */
  async exportSession(
    sessionId: SessionId,
    targetPath: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; copiedEntries: number }> {
    signal?.throwIfAborted();
    if (!isAbsolute(targetPath))
      throw new SokamiError(WorkspaceErrorCode.invalidPath, "Target project path must be an absolute directory path");
    const { realRoot, effectiveProjectId } = this.resolveWorkspaceRoot(null, sessionId, { allowCreate: true });
    if (effectiveProjectId !== null)
      throw new SokamiError(WorkspaceErrorCode.invalidPath, "Only standalone workspaces can be exported");
    let destination: string;
    try {
      destination = await realpath(targetPath);
    } catch (error) {
      throw new SokamiError(
        (error as NodeJS.ErrnoException).code === "ENOENT" ? WorkspaceErrorCode.notFound : WorkspaceErrorCode.ioFailed,
        `Failed to resolve target folder "${targetPath}"`,
        { cause: error },
      );
    }
    if (this.deps.tools.isWithinRoot(destination, realRoot) || this.deps.tools.isWithinRoot(realRoot, destination)) {
      throw new SokamiError(
        WorkspaceErrorCode.invalidPath,
        "Choose a folder outside the temporary session workspace directory",
      );
    }
    try {
      if (!(await stat(destination)).isDirectory())
        throw new SokamiError(WorkspaceErrorCode.notDirectory, `Target path "${targetPath}" is not a directory`);
      const entries = await readdir(realRoot);
      await publishWorkspace(
        destination,
        async (_stage, copy) => {
          for (const entry of entries) await copy(join(realRoot, entry));
          signal?.throwIfAborted();
        },
        (message, fields) => this.ctx.logger.warn(message, fields),
        signal,
      );
      return { path: destination, copiedEntries: entries.length };
    } catch (error) {
      if (error instanceof SokamiError || (error instanceof Error && error.name === "AbortError")) throw error;
      throw new SokamiError(WorkspaceErrorCode.ioFailed, "Failed to copy session workspace files to target folder", {
        cause: error,
      });
    }
  }
}
