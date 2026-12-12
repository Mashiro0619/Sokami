import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { StoredChangeFileRow } from "./store.ts";

/**
 * Strips Windows `\\?\<drive>:\` and `\\?\UNC\` extended-length path prefixes (case-insensitive) without turning
 * `\\?\Volume{...}\` or `\\?\GLOBALROOT\...` device paths into fake relative paths.
 */
export function stripWindowsExtendedPrefix(rawPath: string): string {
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
export function canonicalRepoEntryPath(canonicalRepoRoot: string, relPosixPath: string): string {
  const segments = relPosixPath.split("/").filter((s) => s !== "");
  return join(canonicalRepoRoot, ...segments).replaceAll("\\", "/");
}

/** Normalizes a recorded directory path lexically without following any live symlink or junction on disk. */
export function normalizeRecordedRoot(rawCwd: string): string {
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
export function canonicalWorkspaceRoot(rawCwd: string): string {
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
export function relativeInsideRoot(rootDir: string, targetPath: string): string | null {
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
export async function hasSymlinkInRelativePath(baseDir: string, relPosixPath: string): Promise<boolean> {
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
export async function verifyUndoBoundary(
  row: Pick<StoredChangeFileRow, "path" | "display">,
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

export function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function pathMapKey(canonicalPath: string): string {
  return process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
}

export function displayRelative(canonicalPath: string, canonicalCwd: string): string {
  return relativeInsideRoot(canonicalCwd, canonicalPath) ?? canonicalPath;
}
