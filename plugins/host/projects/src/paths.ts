// Turning a path from outside into what a project stores, and checking whether a folder is still there.

import path from "node:path";
import { SokamiError } from "@sokami/contracts";
import { ProjectErrorCode } from "./protocol.ts";

/** The two file system calls the plugin makes. Replaceable, so that a test can make them never settle. */
export interface FolderFs {
  stat(target: string): Promise<{ isDirectory(): boolean }>;
  realpath(target: string): Promise<string>;
}

/** A path as a project stores it. */
export interface NormalizedPath {
  /** `path.resolve()` of the input: what is shown and handed on. */
  path: string;
  /** The real path, lower-cased on Windows: only used to tell whether two paths are the same folder. */
  key: string;
}

export interface PathOptions {
  fs: FolderFs;
  timeoutMs: number;
  platform: NodeJS.Platform;
}

const TIMED_OUT = Symbol("timed out");

/** Settles with the promise, or with `TIMED_OUT` after `ms`. A result that comes later is dropped. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
    // The loser of the race may still reject: that is nobody's error any more.
    promise.catch(() => {});
  }
}

/** The system's error code of a rejected file system call, `"UNKNOWN"` when it has none. */
export function errnoOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "UNKNOWN";
}

function isMissing(errno: string): boolean {
  return errno === "ENOENT" || errno === "ENOTDIR";
}

function isExplicitAbsolutePath(input: string): boolean {
  if (!path.isAbsolute(input)) return false;
  if (process.platform === "win32") {
    // Reject Windows drive-less root-relative paths (`/foo`, `\foo`) that resolve against an ambient cwd drive (F-P3-06).
    return /^[a-zA-Z]:[\\/]/.test(input) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(input);
  }
  return true;
}

/**
 * Validates and normalizes a path for `add` and `relocate`. Throws the `project.path_*` errors; the file system
 * part as a whole is bounded by `timeoutMs`.
 */
export async function normalizePath(input: string, options: PathOptions): Promise<NormalizedPath> {
  if (input.includes("\0") || !isExplicitAbsolutePath(input)) {
    throw new SokamiError(ProjectErrorCode.pathInvalid, "the path is not an absolute path", {
      details: { path: input.replaceAll("\0", "") },
    });
  }
  const resolved = path.resolve(input);
  const lookup = (async (): Promise<string> => {
    let stats: { isDirectory(): boolean };
    try {
      stats = await options.fs.stat(resolved);
    } catch (error) {
      const errno = errnoOf(error);
      if (isMissing(errno)) {
        throw new SokamiError(ProjectErrorCode.pathNotFound, "the path does not exist", {
          details: { path: resolved },
        });
      }
      throw new SokamiError(ProjectErrorCode.pathInaccessible, "the path cannot be accessed", {
        details: { path: resolved, errno },
        cause: error,
      });
    }
    if (!stats.isDirectory()) {
      throw new SokamiError(ProjectErrorCode.pathNotDirectory, "the path is not a folder", {
        details: { path: resolved },
      });
    }
    try {
      return await options.fs.realpath(resolved);
    } catch (error) {
      // It was there a moment ago: whatever the reason, the folder cannot be used now.
      throw new SokamiError(ProjectErrorCode.pathInaccessible, "the path cannot be accessed", {
        details: { path: resolved, errno: errnoOf(error) },
        cause: error,
      });
    }
  })();
  const real = await within(lookup, options.timeoutMs);
  if (real === TIMED_OUT) {
    throw new SokamiError(ProjectErrorCode.pathInaccessible, "checking the path timed out", {
      details: { path: resolved, errno: "ETIMEDOUT" },
    });
  }
  return { path: resolved, key: options.platform === "win32" ? real.toLowerCase() : real };
}

/** The display name of a new project: the folder's name, or the path itself for a drive root. */
export function defaultName(resolved: string): string {
  const base = path.basename(resolved);
  return base === "" ? resolved : base;
}

/** What a check of a registered project's folder found. `problem` is set when it is worth a log record. */
export interface FolderCheck {
  status: "available" | "missing";
  /** The error code of a check that failed for another reason than the folder not being there. */
  problem: string | undefined;
}

/** Checks one folder. Never rejects: an error and a timeout both mean `missing`. */
export async function checkFolder(target: string, options: PathOptions): Promise<FolderCheck> {
  const check = (async (): Promise<FolderCheck> => {
    try {
      const stats = await options.fs.stat(target);
      return { status: stats.isDirectory() ? "available" : "missing", problem: undefined };
    } catch (error) {
      const errno = errnoOf(error);
      return { status: "missing", problem: isMissing(errno) ? undefined : errno };
    }
  })();
  const result = await within(check, options.timeoutMs);
  return result === TIMED_OUT ? { status: "missing", problem: "ETIMEDOUT" } : result;
}
