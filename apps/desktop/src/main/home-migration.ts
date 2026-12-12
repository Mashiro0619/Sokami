// Pure filesystem operations for inspecting, migrating, and switching the Sokami home directory.

import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { z } from "zod";
import type { HomeChangeMode, HomeTargetInspection } from "../shared/ipc.ts";
import {
  type DataPaths,
  isFullAbsolutePath,
  normalizeHomePath,
  readBootstrap,
  runtimeDirForHome,
  writeBootstrap,
} from "./data-root.ts";
import {
  HOME_MARKER,
  isSokamiDatabase,
  registerHome,
  removableHome,
  stampStagedDatabase,
  verifiedHome,
} from "./home-ownership.ts";
import { readProfilePatch } from "./profile-patch.ts";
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
    if (isSokamiDatabase(resolvedTarget)) {
      return { ok: true, target: resolvedTarget, state: "has_sokami_data", recommendedMode: "switch" };
    }
    // Never adopt an ordinary non-empty directory. Show the exact new child path before confirmation.
    let child = join(resolvedTarget, "Sokami");
    for (let i = 2; entries.includes(child.slice(resolvedTarget.length + 1)) || existsSync(child); i++) {
      child = join(resolvedTarget, `Sokami-${i}`);
    }
    return { ok: true, target: child, state: "empty", dedicatedSubdirectory: true, recommendedMode: "migrate" };
  } catch {
    return { ok: false, reason: "inaccessible" };
  }
}

interface CopyContext {
  destinationHash: ReturnType<typeof createHash>;
  source: string;
  staging: string;
  target: string;
}
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function copyLink(src: string, dst: string, link: string, context: CopyContext) {
  const absolute = resolve(dirname(src), link);
  const internal =
    normalizeHomePath(absolute) === normalizeHomePath(context.source) ||
    isStrictSubpath(context.source, absolute, process.platform);
  const resolved = internal ? join(context.target, relative(context.source, absolute)) : absolute;
  const mapped = !isAbsolute(link) && internal ? link : resolved;
  const isDirectory =
    process.platform === "win32" &&
    (await stat(src).then(
      (s) => s.isDirectory(),
      (e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return false;
      },
    ));
  // A Windows junction must use the final absolute destination, not the staging location.
  if (isDirectory) await symlink(resolved, dst, "junction");
  else await symlink(mapped, dst, "file");
}

type VerifiedEntry = { path: string; version: string };

function entryVersion(stat: BigIntStats): string {
  // Removing the verified children changes directory timestamps, but not directory identity.
  const id = `${stat.dev}:${stat.ino}`;
  return stat.isDirectory() ? id : `${id}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

/** Reuse this walk before cleanup. Any post-copy edit, addition or removal prevents deletion. */
async function fingerprint(
  root: string,
  copy?: CopyContext,
  check?: { target: string; verified: VerifiedEntry[] },
): Promise<string> {
  const hash = createHash("sha256");
  const visit = async (rel: string) => {
    const src = join(root, rel);
    if (copy) await mkdir(join(copy.staging, rel), { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(rel, entry.name);
      if (path === HOME_MARKER) continue;
      const from = join(root, path);
      const version = check ? entryVersion(lstatSync(from, { bigint: true })) : undefined;
      const dest = copy ? join(copy.staging, path) : undefined;
      let sourceDigest: string | undefined;
      hash.update(JSON.stringify(path));
      copy?.destinationHash.update(JSON.stringify(path));
      if (entry.isSymbolicLink()) {
        const link = await readlink(from);
        hash.update(JSON.stringify(["link", link]));
        if (copy && dest) {
          await copyLink(from, dest, link, copy);
          copy.destinationHash.update(JSON.stringify(["link", await readlink(dest)]));
        }
      } else if (entry.isDirectory()) {
        hash.update("dir");
        copy?.destinationHash.update("dir");
        await visit(path);
      } else if (entry.isFile()) {
        sourceDigest = await digest(from);
        hash.update(sourceDigest);
        copy?.destinationHash.update(sourceDigest);
        if (dest) {
          await copyFile(from, dest);
          if ((await digest(dest)) !== sourceDigest) throw homeChangeError("verify_failed", path);
        }
      } else throw homeChangeError("verify_failed", path);
      if (check && version !== undefined) {
        // A healthy launch updates logs, window state and open databases. Other copied files must still be intact.
        const normalized = path.replaceAll("\\", "/");
        if (
          !normalized.startsWith("logs/") &&
          normalized !== "window-state.json" &&
          !/^data\/(?:sokami|search-index)\.db(?:-wal|-shm)?$/.test(normalized)
        ) {
          const target = join(check.target, path);
          const type = lstatSync(target, { throwIfNoEntry: false });
          if (
            !type ||
            type.isSymbolicLink() !== entry.isSymbolicLink() ||
            type.isDirectory() !== entry.isDirectory() ||
            (entry.isFile() && (!type.isFile() || (await digest(target)) !== sourceDigest))
          )
            throw homeChangeError("verify_failed", path);
        }
        check.verified.push({ path, version });
      }
    }
  };
  await visit("");
  return hash.digest("hex");
}

const transferSchema = z.strictObject({
  phase: z.enum(["copying", "verified", "awaiting_boot", "cleaning", "complete", "retained"]),
  source: z.string(),
  target: z.string(),
  sourceId: z.uuid().nullable(),
  targetId: z.uuid().nullable(),
  fingerprint: z.string(),
  removeOld: z.boolean(),
  proof: z
    .strictObject({
      id: z.uuid(),
      sourceRoot: z.string().min(1),
      sourceDb: z.string().min(1),
      targetDb: z.string().min(1),
    })
    .optional(),
});
type Transfer = z.output<typeof transferSchema>;
function identity(path: string, kind: "file" | "directory"): string {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info || !(kind === "file" ? info.isFile() : info.isDirectory()) || info.ino === 0n)
    throw homeChangeError("verify_failed", "identity");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}
const dbIdentity = (root: string) => identity(join(root, "data", "sokami.db"), "file");
const progressFile = (runtime: string) => join(runtime, "home-transfer.json");
async function recordTransfer(runtime: string, transfer: Transfer) {
  const path = progressFile(runtime);
  const tmp = `${path}.${randomUUID()}.tmp`;
  await mkdir(runtime, { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(transfer), { flag: "wx", mode: 0o600, flush: true });
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function verifyCredentials(root: string, decrypt: (ciphertext: Buffer) => Promise<unknown>) {
  const dir = join(root, "credentials");
  if (!existsSync(dir)) return;
  if (!lstatSync(dir).isDirectory()) throw homeChangeError("verify_failed", "credentials");
  for (const owner of await readdir(dir, { withFileTypes: true })) {
    if (!owner.isDirectory()) throw homeChangeError("verify_failed", "credentials");
    const folder = join(dir, owner.name);
    for (const credential of await readdir(folder, { withFileTypes: true })) {
      if (!credential.isFile()) throw homeChangeError("verify_failed", "credentials");
      const encoded = await readFile(join(folder, credential.name), "utf8");
      const bytes = Buffer.from(encoded, "base64");
      if (!bytes.length || bytes.toString("base64") !== encoded) throw homeChangeError("verify_failed", "credentials");
      await decrypt(bytes);
    }
  }
}

/** Called only after the new Host reported a healthy startup and loaded its configuration. */
export async function finishHomeMigration(
  paths: DataPaths,
  decrypt: (ciphertext: Buffer) => Promise<unknown>,
): Promise<void> {
  const progress = progressFile(paths.electron);
  if (paths.source !== "custom" || !existsSync(progress)) return;
  const transfer = transferSchema.parse(JSON.parse(await readFile(progress, "utf8")));
  if (transfer.phase !== "awaiting_boot") return;
  const boot = readBootstrap(paths.bootstrap);
  if (
    !boot ||
    boot.pendingLocalStateFrom ||
    boot.home !== paths.root ||
    transfer.target !== paths.root ||
    !transfer.targetId ||
    verifiedHome(paths.root, paths.electron)?.id !== transfer.targetId
  )
    throw homeChangeError("verify_failed", "ownership");
  await verifyCredentials(paths.root, decrypt);
  if (transfer.removeOld) {
    const { source, sourceId, proof } = transfer;
    // Older pending migrations cannot establish which database actually booted.
    // Retain their source, report once and never authorize a later automatic retry.
    if (!proof) {
      await recordTransfer(paths.electron, { ...transfer, phase: "retained", removeOld: false });
      throw homeChangeError("verify_failed", "missing_transfer_proof");
    }
    const runtime = runtimeDirForHome(paths.runtimeRoot, source);
    const verified: VerifiedEntry[] = [];
    if (
      !sourceId ||
      normalizeHomePath(source) === normalizeHomePath(paths.root) ||
      isStrictSubpath(source, paths.root, process.platform) ||
      isStrictSubpath(paths.root, source, process.platform) ||
      removableHome(source, runtime)?.id !== sourceId ||
      identity(source, "directory") !== proof.sourceRoot ||
      dbIdentity(source) !== proof.sourceDb ||
      (await fingerprint(source, undefined, { target: paths.root, verified })) !== transfer.fingerprint
    ) {
      throw homeChangeError("verify_failed", "source_changed");
    }
    if (dbIdentity(paths.root) !== proof.targetDb || !isSokamiDatabase(paths.root, true, proof.id))
      throw homeChangeError("verify_failed", "database");
    await recordTransfer(paths.electron, { ...transfer, phase: "cleaning" });
    if (
      removableHome(source, runtime)?.id !== sourceId ||
      identity(source, "directory") !== proof.sourceRoot ||
      dbIdentity(source) !== proof.sourceDb ||
      verifiedHome(paths.root, paths.electron)?.id !== transfer.targetId ||
      dbIdentity(paths.root) !== proof.targetDb
    )
      throw homeChangeError("verify_failed", "ownership");
    // Delete exactly the verified entries, children before parents. Never recursively delete an arbitrary root.
    for (const { path: relativePath, version } of verified) {
      const path = join(source, relativePath);
      if (
        identity(source, "directory") !== proof.sourceRoot ||
        normalizeHomePath(realpathSync.native(dirname(path))) !== normalizeHomePath(dirname(path))
      )
        throw homeChangeError("verify_failed", "source_changed");
      if (
        relativePath === join("data", "sokami.db") &&
        (dbIdentity(source) !== proof.sourceDb ||
          dbIdentity(paths.root) !== proof.targetDb ||
          !isSokamiDatabase(paths.root, false, proof.id))
      )
        throw homeChangeError("verify_failed", "database");
      const current = lstatSync(path, { bigint: true });
      if (entryVersion(current) !== version) throw homeChangeError("verify_failed", "source_changed");
      if (current.isDirectory()) await rmdir(path);
      else await unlink(path);
    }
    if (identity(source, "directory") !== proof.sourceRoot || removableHome(source, runtime)?.id !== sourceId)
      throw homeChangeError("verify_failed", "ownership");
    await unlink(join(source, HOME_MARKER));
    await rmdir(source);
  }
  await recordTransfer(paths.electron, { ...transfer, phase: "complete" });
}

export interface MigrateHomeOptions {
  readonly removeOld?: boolean;
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly sourceElectron: string;
  readonly targetElectron: string;
  readonly bootstrapPath: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Copies the current Sokami home into a sibling staging directory, verifies each regular file, atomically moves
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

  if (normalizeHomePath(inspection.target) !== normalizeHomePath(options.targetHome))
    throw homeChangeError("target_not_empty");
  const sourceOwner = removableHome(options.sourceHome, options.sourceElectron);
  if (options.removeOld && !sourceOwner) throw homeChangeError("verify_failed", "ownership");
  if (!isSokamiDatabase(options.sourceHome)) throw homeChangeError("verify_failed", "data/sokami.db");
  if (
    existsSync(join(options.targetElectron, "Local State")) ||
    existsSync(join(options.targetElectron, HOME_MARKER))
  ) {
    throw homeChangeError("target_not_empty");
  }
  const transfer: Transfer = {
    phase: "copying",
    source: options.sourceHome,
    target: inspection.target,
    sourceId: sourceOwner?.id ?? null,
    targetId: null,
    removeOld: options.removeOld === true,
    fingerprint: "",
  };
  const proofSource = transfer.removeOld
    ? {
        id: randomUUID(),
        sourceRoot: identity(options.sourceHome, "directory"),
        sourceDb: dbIdentity(options.sourceHome),
      }
    : undefined;
  await recordTransfer(options.targetElectron, transfer);
  const targetParent = dirname(inspection.target);
  await mkdir(targetParent, { recursive: true });
  const targetExisted = existsSync(inspection.target);
  const staging = join(targetParent, `.sokami-migrating-${randomUUID()}`);
  let targetRemoved = false;
  let published = false;
  const destinationHash = createHash("sha256");
  let stagedFingerprint: string | undefined;
  const targetLocalState = join(options.targetElectron, "Local State");
  let copiedStateHash: string | undefined;
  let rootIdentity: { dev: bigint; ino: bigint } | undefined;

  try {
    transfer.fingerprint = await fingerprint(options.sourceHome, {
      destinationHash,
      source: options.sourceHome,
      staging,
      target: inspection.target,
    });
    if (!isSokamiDatabase(staging, true)) throw homeChangeError("verify_failed", "data/sokami.db");
    if (!readProfilePatch(join(staging, "profile.patch.json")).ok)
      throw homeChangeError("verify_failed", "profile.patch.json");
    if (proofSource) {
      stampStagedDatabase(staging, proofSource.id);
      if (!isSokamiDatabase(staging, false, proofSource.id)) throw homeChangeError("verify_failed", "database");
      transfer.proof = { ...proofSource, targetDb: dbIdentity(staging) };
      // A rollback must recognize the stamped bytes, including changes to SQLite sidecar files.
      stagedFingerprint = await fingerprint(staging);
    }
    transfer.phase = "verified";
    await recordTransfer(options.targetElectron, transfer);

    if (targetExisted) {
      await rmdir(inspection.target);
      targetRemoved = true;
    }
    rootIdentity = lstatSync(staging, { bigint: true });
    await rename(staging, inspection.target);
    published = true;
    const targetOwner = registerHome(inspection.target, options.targetElectron, true);
    if (!targetOwner) throw homeChangeError("verify_failed", "ownership");
    transfer.targetId = targetOwner.id;

    const sourceLocalState = join(options.sourceElectron, "Local State");
    if (existsSync(sourceLocalState)) {
      await mkdir(options.targetElectron, { recursive: true });
      const tempLocalState = `${targetLocalState}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await copyFile(sourceLocalState, tempLocalState);
        const expected = await digest(sourceLocalState);
        if ((await digest(tempLocalState)) !== expected) throw homeChangeError("verify_failed", "Local State");
        await rename(tempLocalState, targetLocalState);
        copiedStateHash = expected;
      } catch (error) {
        await rm(tempLocalState, { force: true }).catch(() => {});
        throw error;
      }
    }

    transfer.phase = "awaiting_boot";
    await recordTransfer(options.targetElectron, transfer);
    writeBootstrap(options.bootstrapPath, {
      home: inspection.target,
      pendingLocalStateFrom: options.sourceElectron,
    });
  } catch (error) {
    // If publishing the bootstrap pointer failed, withdraw only the directory we just published.
    // An independently replaced target or modified candidate must survive; never recursively remove the public path.
    let mayRemoveStaging = !published;
    if (published && rootIdentity) {
      const current = lstatSync(inspection.target, { bigint: true, throwIfNoEntry: false });
      const sameOwner =
        transfer.targetId === null || verifiedHome(inspection.target, options.targetElectron)?.id === transfer.targetId;
      if (current?.isDirectory() && current.dev === rootIdentity.dev && current.ino === rootIdentity.ino && sameOwner) {
        await rename(inspection.target, staging);
        if (copiedStateHash && (await digest(targetLocalState)) === copiedStateHash) await unlink(targetLocalState);
        if (transfer.targetId) await unlink(join(options.targetElectron, HOME_MARKER));
        mayRemoveStaging = (await fingerprint(staging)) === (stagedFingerprint ?? destinationHash.digest("hex"));
        await recordTransfer(options.targetElectron, {
          ...transfer,
          phase: "verified",
          targetId: null,
          removeOld: false,
        });
      }
    }
    if (mayRemoveStaging) await rm(staging, { recursive: true, force: true }).catch(() => {});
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
  if (normalizeHomePath(inspection.target) !== normalizeHomePath(options.targetHome))
    throw homeChangeError("target_not_empty");
  mkdirSync(inspection.target, { recursive: true });
  writeBootstrap(options.bootstrapPath, { home: inspection.target });
}
