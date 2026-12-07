// Pure filesystem operations for inspecting, migrating, and switching the Sokami home directory.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, readlink, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import type { HomeChangeMode, HomeTargetInspection } from "../shared/ipc.ts";
import { isFullAbsolutePath, normalizeHomePath, writeBootstrap } from "./data-root.ts";
import { text } from "./strings.ts";

/** Structured error prefix understood by the renderer to render localized messages. */
export const HOME_CHANGE_ERROR_PREFIX = "sokami.home_change.";

/** Button index of the explicit confirm action in `homeChangeConfirmOptions()`. Cancel is always index `0`. */
export const HOME_CHANGE_CONFIRM_BUTTON = 1;

/** Native confirmation dialog options shown by the main process before mutating or deleting any home directory. */
export interface HomeChangeConfirmDialog {
  readonly type: "question" | "warning";
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: [string, string];
  readonly defaultId: 0;
  readonly cancelId: 0;
  readonly noLink: true;
}

/** Builds native `dialog.showMessageBox` options with cancel as the safe default and explicit source/target paths. */
export function homeChangeConfirmOptions(input: {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly mode: HomeChangeMode;
  readonly removeOld: boolean;
}): HomeChangeConfirmDialog {
  const params = { source: input.sourceHome, target: input.targetHome };
  if (input.mode === "migrate" && input.removeOld) {
    return {
      type: "warning",
      title: text("homeChange.title"),
      message: text("homeChange.migrateRemoveMessage"),
      detail: text("homeChange.detailMigrateRemove", params),
      buttons: [text("homeChange.cancel"), text("homeChange.confirmMigrateRemove")],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  if (input.mode === "migrate") {
    return {
      type: "question",
      title: text("homeChange.title"),
      message: text("homeChange.migrateMessage"),
      detail: text("homeChange.detailMigrate", params),
      buttons: [text("homeChange.cancel"), text("homeChange.confirmMigrate")],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  return {
    type: "question",
    title: text("homeChange.title"),
    message: text("homeChange.switchMessage"),
    detail: text("homeChange.detailSwitch", params),
    buttons: [text("homeChange.cancel"), text("homeChange.confirmSwitch")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function homeChangeError(code: string, detail?: string): Error {
  return new Error(
    detail === undefined ? `${HOME_CHANGE_ERROR_PREFIX}${code}` : `${HOME_CHANGE_ERROR_PREFIX}${code}:${detail}`,
  );
}

function isStrictSubpath(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const rel = relative(parent, child);
  const sep = platform === "win32" ? "\\" : "/";
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

/** Resolves the deepest existing ancestor via `realpathSync.native` so junctions, symlinks, and Windows 8.3 names cannot bypass containment checks. */
function resolveRealPath(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
      cursor = parent;
    }
  }
}

/**
 * Inspects a candidate target home directory before migrating or switching to it.
 * Rejects relative paths, the current home itself, any descendant or ancestor of the current home, files, and inaccessible folders.
 */
export function inspectTargetHome(
  currentHome: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): HomeTargetInspection {
  if (!isFullAbsolutePath(target, platform)) return { ok: false, reason: "not_absolute" };
  const pathApi = platform === "win32" ? win32 : posix;
  const resolvedTarget = pathApi.resolve(target);
  const realTarget = resolveRealPath(resolvedTarget);
  const normCurrent = normalizeHomePath(resolveRealPath(currentHome), platform);
  const normTarget = normalizeHomePath(realTarget, platform);
  if (normCurrent === normTarget) return { ok: false, reason: "same_as_current" };
  if (isStrictSubpath(normCurrent, normTarget, platform)) return { ok: false, reason: "inside_current" };
  if (isStrictSubpath(normTarget, normCurrent, platform)) return { ok: false, reason: "contains_current" };
  if (pathApi.dirname(resolvedTarget) === resolvedTarget || pathApi.dirname(realTarget) === realTarget) {
    return { ok: false, reason: "drive_root" };
  }

  if (!existsSync(resolvedTarget)) {
    return { ok: true, target: resolvedTarget, state: "empty", recommendedMode: "migrate" };
  }
  try {
    const targetStat = statSync(resolvedTarget);
    if (!targetStat.isDirectory()) return { ok: false, reason: "not_directory" };

    const entries = readdirSync(resolvedTarget);
    if (entries.length === 0) {
      return { ok: true, target: resolvedTarget, state: "empty", recommendedMode: "migrate" };
    }
    if (existsSync(join(resolvedTarget, "data", "sokami.db"))) {
      return { ok: true, target: resolvedTarget, state: "has_sokami_data", recommendedMode: "switch" };
    }
    return { ok: true, target: resolvedTarget, state: "non_empty", recommendedMode: "switch" };
  } catch {
    return { ok: false, reason: "inaccessible" };
  }
}

interface CopiedFile {
  readonly relativePath: string;
  readonly size: number;
  readonly isLog: boolean;
}

async function copySymlink(src: string, dst: string): Promise<void> {
  const linkTarget = await readlink(src);
  if (process.platform === "win32") {
    let type: "file" | "dir" | "junction" = "file";
    try {
      const targetStat = await stat(src);
      if (targetStat.isDirectory()) type = "junction";
    } catch {
      // Dangling symlink: default to file link.
    }
    await symlink(linkTarget, dst, type);
  } else {
    await symlink(linkTarget, dst);
  }
}

async function copyTree(sourceDir: string, targetDir: string, relBase = ""): Promise<CopiedFile[]> {
  await mkdir(targetDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  const copied: CopiedFile[] = [];
  for (const entry of entries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    const rel = relBase === "" ? entry.name : join(relBase, entry.name);
    if (entry.isSymbolicLink()) {
      await copySymlink(src, dst);
    } else if (entry.isDirectory()) {
      const nested = await copyTree(src, dst, rel);
      copied.push(...nested);
    } else if (entry.isFile()) {
      const before = await stat(src);
      await copyFile(src, dst);
      const isLog = rel === "logs" || rel.startsWith("logs\\") || rel.startsWith("logs/");
      copied.push({ relativePath: rel, size: before.size, isLog });
    }
  }
  return copied;
}

export interface MigrateHomeOptions {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly sourceElectron: string;
  readonly targetElectron: string;
  readonly bootstrapPath: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Copies the current Sokami home into a sibling staging directory, verifies all non-log files, atomically moves
 * staging into the target directory (never leaving partial data in target on failure), syncs `Local State` if
 * already flushed, and atomically writes `bootstrap.json` with a post-quit `Local State` handoff pointer.
 * Caller must stop the Host before invoking so SQLite WAL is checkpointed and file handles are released.
 */
export async function migrateHomeDirectory(options: MigrateHomeOptions): Promise<void> {
  const inspection = inspectTargetHome(options.sourceHome, options.targetHome, options.platform);
  if (!inspection.ok) {
    throw homeChangeError("invalid_target", inspection.reason);
  }
  if (inspection.state !== "empty") {
    throw homeChangeError("target_not_empty");
  }

  const targetParent = dirname(inspection.target);
  await mkdir(targetParent, { recursive: true });
  const targetExisted = existsSync(inspection.target);
  const staging = join(targetParent, `.sokami-migrating-${randomUUID()}`);
  let targetRemoved = false;

  try {
    const copied = await copyTree(options.sourceHome, staging);

    for (const file of copied) {
      const destPath = join(staging, file.relativePath);
      const destStat = await stat(destPath);
      if (!destStat.isFile()) {
        throw homeChangeError("verify_failed", file.relativePath);
      }
      if (!file.isLog && destStat.size !== file.size) {
        throw homeChangeError("verify_failed", file.relativePath);
      }
    }

    if (targetExisted) {
      await rmdir(inspection.target);
      targetRemoved = true;
    }
    await rename(staging, inspection.target);

    const sourceLocalState = join(options.sourceElectron, "Local State");
    if (existsSync(sourceLocalState)) {
      await mkdir(options.targetElectron, { recursive: true });
      const targetLocalState = join(options.targetElectron, "Local State");
      const tempLocalState = `${targetLocalState}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await copyFile(sourceLocalState, tempLocalState);
        await rename(tempLocalState, targetLocalState);
      } catch (error) {
        await rm(tempLocalState, { force: true }).catch(() => {});
        throw error;
      }
    }

    writeBootstrap(options.bootstrapPath, {
      home: inspection.target,
      pendingLocalStateFrom: options.sourceElectron,
    });
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (targetRemoved && !existsSync(inspection.target)) {
      await mkdir(inspection.target, { recursive: true }).catch(() => {});
    }
    throw error;
  }
}

export interface SwitchHomeOptions {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly bootstrapPath: string;
  readonly platform?: NodeJS.Platform;
}

/** Switches `bootstrap.json` to point directly at a validated target directory without touching its contents. */
export function switchHomeDirectory(options: SwitchHomeOptions): void {
  const inspection = inspectTargetHome(options.sourceHome, options.targetHome, options.platform);
  if (!inspection.ok) {
    throw homeChangeError("invalid_target", inspection.reason);
  }
  mkdirSync(inspection.target, { recursive: true });
  writeBootstrap(options.bootstrapPath, { home: inspection.target });
}
