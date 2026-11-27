// WorkspaceService: safe project-confined directory listing, optimistic-lock text I/O, ripgrep search, shallow watch.

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type ProjectId, SokamiError } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import type { ToolService } from "@sokami/host-tools";
import { atomicWriteBytes, detectTextFormat, encodeTextWithFormat, isLikelyBinary, sha256Hex } from "@sokami/text-io";
import { findProjectFiles } from "./find-files.ts";
import {
  type WorkspaceEntry,
  WorkspaceErrorCode,
  type WorkspaceFindFilesResult,
  WorkspaceLimits,
  type WorkspaceListResult,
  type WorkspaceReadFileResult,
  type WorkspaceWriteFileResult,
} from "./protocol.ts";
import type { WatchManager } from "./watcher.ts";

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

export interface WorkspaceServiceDeps {
  projects: Pick<ProjectService, "get">;
  tools: Pick<ToolService, "validatePath" | "isWithinRoot">;
  watcher: WatchManager;
  maxReadBytes?: number;
}

function normalizeRelInput(relPath?: string): string {
  if (relPath === undefined || relPath === "" || relPath === ".") return "";
  return relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

function toForwardSlashes(p: string): string {
  return p.replaceAll("\\", "/");
}

function compareEntries(a: WorkspaceEntry, b: WorkspaceEntry): number {
  const aDir = a.kind === "dir" ? 0 : 1;
  const bDir = b.kind === "dir" ? 0 : 1;
  if (aDir !== bDir) return aDir - bDir;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}

export class WorkspaceService extends Service {
  private readonly deps: WorkspaceServiceDeps;
  private readonly maxReadBytes: number;

  constructor(ctx: Context, deps: WorkspaceServiceDeps) {
    super(ctx, "workspace");
    this.deps = deps;
    this.maxReadBytes = deps.maxReadBytes ?? WorkspaceLimits.maxReadBytes;
  }

  private resolveProjectRoot(projectId: ProjectId): { readonly lexicalRoot: string; readonly realRoot: string } {
    const project = this.deps.projects.get(projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError(WorkspaceErrorCode.projectNotFound, `Project "${projectId}" does not exist`, {
        details: { projectId },
      });
    }
    const validated = this.deps.tools.validatePath(project.path, project.path);
    if (!validated.ok || !validated.exists) {
      throw new SokamiError(WorkspaceErrorCode.notFound, `Project folder "${project.path}" is not accessible`, {
        details: { projectId, path: project.path },
      });
    }
    return { lexicalRoot: validated.lexicalPath, realRoot: validated.realPath };
  }

  private resolveInsideProject(
    projectId: ProjectId,
    relPath?: string,
  ): {
    readonly realRoot: string;
    readonly relPath: string;
    readonly lexicalPath: string;
    readonly realPath: string;
    readonly exists: boolean;
  } {
    const { lexicalRoot, realRoot } = this.resolveProjectRoot(projectId);
    const cleanRel = normalizeRelInput(relPath);
    if (cleanRel.includes("..") && cleanRel.split("/").includes("..")) {
      throw new SokamiError(WorkspaceErrorCode.outsideProject, `Path "${relPath ?? ""}" escapes the project root`, {
        details: { projectId, relPath: cleanRel },
      });
    }
    const candidate = cleanRel === "" ? lexicalRoot : join(lexicalRoot, cleanRel);
    const validated = this.deps.tools.validatePath(candidate, lexicalRoot);
    if (!validated.ok) {
      throw new SokamiError(WorkspaceErrorCode.invalidPath, validated.message, {
        details: { projectId, relPath: cleanRel, reason: validated.reason },
      });
    }
    if (!this.deps.tools.isWithinRoot(validated.realPath, realRoot)) {
      throw new SokamiError(WorkspaceErrorCode.outsideProject, `Path "${relPath ?? ""}" is outside the project root`, {
        details: { projectId, relPath: cleanRel },
      });
    }
    const computedRel = toForwardSlashes(relative(realRoot, validated.realPath));
    return {
      realRoot,
      relPath: computedRel === "." ? "" : computedRel,
      lexicalPath: validated.lexicalPath,
      realPath: validated.realPath,
      exists: validated.exists,
    };
  }

  async list(projectId: ProjectId, relPath?: string, showHidden = false): Promise<WorkspaceListResult> {
    const target = this.resolveInsideProject(projectId, relPath);
    if (!target.exists) {
      throw new SokamiError(WorkspaceErrorCode.notFound, `Directory "${target.relPath || "."}" does not exist`);
    }
    const dirInfo = await stat(target.realPath).catch(() => null);
    if (dirInfo === null || !dirInfo.isDirectory()) {
      throw new SokamiError(WorkspaceErrorCode.notDirectory, `"${target.relPath || "."}" is not a directory`);
    }

    const dirents = await readdir(target.realPath, { withFileTypes: true }).catch((error: unknown) => {
      throw new SokamiError(WorkspaceErrorCode.ioFailed, "Failed to read directory", { cause: error });
    });

    const entries: WorkspaceEntry[] = [];
    for (const dirent of dirents) {
      if (!showHidden && dirent.name === ".git") continue;
      const entryRel = target.relPath === "" ? dirent.name : `${target.relPath}/${dirent.name}`;
      const abs = join(target.realPath, dirent.name);
      const kind: WorkspaceEntry["kind"] = dirent.isDirectory() ? "dir" : dirent.isSymbolicLink() ? "symlink" : "file";
      let size: number | undefined;
      let mtimeMs: number | undefined;
      if (kind === "file") {
        const info = await stat(abs).catch(() => null);
        if (info !== null) {
          size = info.size;
          mtimeMs = info.mtimeMs;
        }
      }
      entries.push({
        name: dirent.name,
        relPath: entryRel,
        path: toForwardSlashes(abs),
        kind,
        ...(size !== undefined ? { size } : {}),
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        ...(kind === "dir" && DIMMED_DIRS.has(dirent.name) ? { dimmed: true } : {}),
      });
    }

    entries.sort(compareEntries);
    const truncated = entries.length > WorkspaceLimits.maxListEntries;
    return {
      entries: truncated ? entries.slice(0, WorkspaceLimits.maxListEntries) : entries,
      truncated,
    };
  }

  async readFile(projectId: ProjectId, relPath: string): Promise<WorkspaceReadFileResult> {
    const target = this.resolveInsideProject(projectId, relPath);
    if (!target.exists) {
      throw new SokamiError(WorkspaceErrorCode.notFound, `File "${relPath}" does not exist`);
    }
    const info = await stat(target.realPath).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new SokamiError(WorkspaceErrorCode.notFile, `"${relPath}" is not a regular file`);
    }
    const canonicalPath = toForwardSlashes(target.realPath);
    if (info.size > this.maxReadBytes) {
      return {
        kind: "too_large",
        relPath: target.relPath,
        path: canonicalPath,
        sizeBytes: info.size,
        maxBytes: this.maxReadBytes,
      };
    }

    const bytes = await readFile(target.realPath).catch((error: unknown) => {
      throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to read "${relPath}"`, { cause: error });
    });
    if (isLikelyBinary(bytes)) {
      return {
        kind: "binary",
        relPath: target.relPath,
        path: canonicalPath,
        sizeBytes: bytes.byteLength,
      };
    }

    const format = detectTextFormat(Buffer.from(bytes).toString("utf8"));
    // Always normalize line endings to `\n` for CM6 (even on majority-LF files with stray CRLF) to avoid false dirty state.
    const text = format.body.replaceAll("\r\n", "\n");

    return {
      kind: "text",
      relPath: target.relPath,
      path: canonicalPath,
      text,
      hash: sha256Hex(bytes),
      sizeBytes: bytes.byteLength,
      mtimeMs: info.mtimeMs,
      lineEnding: format.eol === "\r\n" ? "crlf" : "lf",
      bom: format.hasBom,
    };
  }

  async writeFile(
    projectId: ProjectId,
    relPath: string,
    content: string,
    options?: { baseHash?: string; force?: boolean },
  ): Promise<WorkspaceWriteFileResult> {
    const target = this.resolveInsideProject(projectId, relPath);
    const canonicalPath = toForwardSlashes(target.realPath);

    let existingFormat: { eol: "\r\n" | "\n"; hasBom: boolean } = { eol: "\n", hasBom: false };
    if (target.exists) {
      const info = await stat(target.realPath).catch(() => null);
      if (info === null || !info.isFile()) {
        throw new SokamiError(WorkspaceErrorCode.notFile, `"${relPath}" is not a regular file`);
      }
      const diskBytes = await readFile(target.realPath).catch((error: unknown) => {
        throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to read "${relPath}" before saving`, {
          cause: error,
        });
      });
      const diskHash = sha256Hex(diskBytes);
      const detected = detectTextFormat(Buffer.from(diskBytes).toString("utf8"));
      existingFormat = { eol: detected.eol, hasBom: detected.hasBom };

      if (options?.baseHash !== undefined && options.force !== true && diskHash !== options.baseHash) {
        const diskContent = detected.body.replaceAll("\r\n", "\n");
        return {
          ok: false,
          conflict: true,
          relPath: target.relPath,
          path: canonicalPath,
          diskHash,
          diskContent,
          diskMtimeMs: info.mtimeMs,
        };
      }
    } else if (options?.baseHash !== undefined && options.baseHash !== "" && options.force !== true) {
      // File was deleted externally after the editor loaded it: report conflict instead of silently recreating it.
      return {
        ok: false,
        conflict: true,
        relPath: target.relPath,
        path: canonicalPath,
        diskHash: "",
        diskContent: "",
        diskMtimeMs: 0,
      };
    }

    const encodedText = encodeTextWithFormat(content, existingFormat);
    const encodedBytes = Buffer.from(encodedText, "utf8");
    await atomicWriteBytes(target.realPath, encodedBytes).catch((error: unknown) => {
      throw new SokamiError(WorkspaceErrorCode.ioFailed, `Failed to write "${relPath}"`, { cause: error });
    });
    const afterInfo = await stat(target.realPath).catch(() => null);
    return {
      ok: true,
      relPath: target.relPath,
      path: canonicalPath,
      hash: sha256Hex(encodedBytes),
      sizeBytes: encodedBytes.byteLength,
      mtimeMs: afterInfo?.mtimeMs ?? Date.now(),
    };
  }

  async findFiles(projectId: ProjectId, query: string, limit?: number): Promise<WorkspaceFindFilesResult> {
    const { realRoot } = this.resolveProjectRoot(projectId);
    const cappedLimit = Math.min(Math.max(1, limit ?? 80), WorkspaceLimits.maxFindResults);
    return findProjectFiles(realRoot, query, cappedLimit);
  }

  watch(projectId: ProjectId, relPaths: readonly string[]): readonly string[] {
    const { realRoot } = this.resolveProjectRoot(projectId);
    const targets: { relPath: string; absPath: string }[] = [];
    for (const rel of relPaths) {
      const resolved = this.resolveInsideProject(projectId, rel);
      if (resolved.exists) {
        targets.push({ relPath: resolved.relPath, absPath: resolved.realPath });
      }
    }
    return this.deps.watcher.watch(projectId, realRoot, targets);
  }

  unwatch(projectId: ProjectId, relPaths: readonly string[]): Promise<readonly string[]> {
    return this.deps.watcher.unwatch(projectId, relPaths);
  }

  dropProject(projectId: ProjectId): Promise<void> {
    return this.deps.watcher.dropProject(projectId);
  }
}
