// Pure filesystem operations for inspecting, migrating, and switching the Sokami home directory.

import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { copyFile, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { renameWithRetry as rename, rmdirWithRetry as rmdir, unlinkWithRetry as unlink } from "@sokami/text-io";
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
  HOME_LOCK_FILE,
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
  const api = platform === "win32" ? win32 : posix;
  const rel = api.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel);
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

/** A junction can point into the installation or out of it. Test both lexical and physical paths. */
export function containsInstallation(
  home: string,
  installation: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!installation) return false;
  const api = platform === "win32" ? win32 : posix;
  const contains = (homePath: string, installPath: string) => {
    const a = normalizeHomePath(homePath, platform);
    const b = normalizeHomePath(installPath, platform);
    return a === b || isStrictSubpath(a, b, platform);
  };
  return (
    contains(api.resolve(home), api.resolve(installation)) ||
    contains(resolveRealPath(home), resolveRealPath(installation))
  );
}

export function overlapsInstallation(home: string, installation: string, platform: NodeJS.Platform = process.platform) {
  return containsInstallation(home, installation, platform) || containsInstallation(installation, home, platform);
}

/**
 * Inspects a candidate target home directory before migrating or switching to it.
 * Rejects relative paths, the current home itself, any descendant or ancestor of the current home, files, and inaccessible folders.
 */
export function inspectTargetHome(
  currentHome: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  installation?: string,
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
  if (installation && overlapsInstallation(resolvedTarget, installation, platform))
    return { ok: false, reason: "installation_overlap" };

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
  versions: Map<string, string>;
  source: string;
  staging: string;
  target: string;
}
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function mappedLink(src: string, link: string, context: Pick<CopyContext, "source" | "target">) {
  const absolute = resolve(dirname(src), link);
  const internal =
    normalizeHomePath(absolute) === normalizeHomePath(context.source) ||
    isStrictSubpath(context.source, absolute, process.platform);
  const resolved = internal ? join(context.target, relative(context.source, absolute)) : absolute;
  return { resolved, mapped: !isAbsolute(link) && internal ? link : resolved };
}

async function copyLink(src: string, dst: string, link: string, context: CopyContext) {
  const { resolved, mapped } = mappedLink(src, link, context);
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

type VerifiedEntry = { path: string; version: string; targetVersion?: string };

function entryVersion(stat: BigIntStats): string {
  // Removing the verified children changes directory timestamps, but not directory identity.
  const id = `${stat.dev}:${stat.ino}`;
  return stat.isDirectory() ? id : `${id}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

/** Reuse this walk before cleanup. Any post-copy edit, addition or removal prevents deletion. */
async function fingerprint(
  root: string,
  copy?: CopyContext,
  check?: { target?: string; verified: VerifiedEntry[] },
): Promise<string> {
  const hash = createHash("sha256");
  const visit = async (rel: string) => {
    const src = join(root, rel);
    if (copy) await mkdir(join(copy.staging, rel), { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(rel, entry.name);
      if (path === HOME_MARKER || path === HOME_LOCK_FILE) continue;
      const from = join(root, path);
      const version = check ? entryVersion(lstatSync(from, { bigint: true })) : undefined;
      const dest = copy ? join(copy.staging, path) : undefined;
      // Only the contents of these runtime files can change during a healthy boot.
      // A replacement link or directory is never an ordinary runtime update.
      const normalized = path.replaceAll("\\", "/");
      const mutable =
        entry.isFile() &&
        (normalized.startsWith("logs/") ||
          normalized.startsWith("data/backups/") ||
          normalized === "window-state.json" ||
          /^data\/(?:sokami|search-index)\.db(?:-wal|-shm)?$/.test(normalized));
      const target = check?.target ? join(check.target, path) : undefined;
      let targetVersion: string | undefined;
      if (target) {
        const type = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (
          (!type && !mutable) ||
          (type &&
            (type.isSymbolicLink() !== entry.isSymbolicLink() ||
              type.isDirectory() !== entry.isDirectory() ||
              type.isFile() !== entry.isFile()))
        )
          throw homeChangeError("verify_failed", path);
        if (type && !mutable) targetVersion = entryVersion(type);
      }
      hash.update(JSON.stringify(path));
      if (entry.isSymbolicLink()) {
        const link = await readlink(from);
        hash.update(JSON.stringify(["link", link]));
        if (target && check?.target) {
          const expected = mappedLink(from, link, { source: root, target: check.target }).resolved;
          const actual = resolve(dirname(target), await readlink(target));
          if (normalizeHomePath(actual) !== normalizeHomePath(expected)) throw homeChangeError("verify_failed", path);
        }
        if (copy && dest) {
          await copyLink(from, dest, link, copy);
        }
      } else if (entry.isDirectory()) {
        hash.update("dir");
        await visit(path);
      } else if (entry.isFile()) {
        const sourceDigest = await digest(from);
        if (target && !mutable && (await digest(target)) !== sourceDigest) throw homeChangeError("verify_failed", path);
        hash.update(sourceDigest);
        if (dest) {
          await copyFile(from, dest, constants.COPYFILE_EXCL);
          if ((await digest(dest)) !== sourceDigest) throw homeChangeError("verify_failed", path);
        }
      } else throw homeChangeError("verify_failed", path);
      if (copy && dest) copy.versions.set(path, entryVersion(lstatSync(dest, { bigint: true })));
      if (check && version !== undefined) {
        check.verified.push({ path, version, ...(targetVersion === undefined ? {} : { targetVersion }) });
      }
    }
  };
  await visit("");
  return hash.digest("hex");
}

const transferSchema = z.strictObject({
  publicationId: z.uuid().optional(),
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
const outgoingFile = (runtime: string) => join(runtime, "home-transfer-outgoing.json");
const outgoingSchema = z.strictObject({
  id: z.uuid(),
  target: z.string().min(1),
  sourceRoot: z.string().min(1),
  candidateRoot: z.string().min(1),
  bootstrap: z.string().nullable(),
  fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  localState: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
type Outgoing = z.output<typeof outgoingSchema>;
const candidatePath = (out: Pick<Outgoing, "target" | "id">) =>
  join(dirname(out.target), `.sokami-migrating-${out.id}`);
async function recordTransfer(runtime: string, transfer: Transfer) {
  await recordJournal(progressFile(runtime), transfer);
}
async function recordJournal(path: string, transfer: Transfer | Outgoing) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(transfer), { flag: "wx", mode: 0o600, flush: true });
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** A recovery failure should point to the affected directories even after the original process died. */
export class HomeTransferWarning extends Error {
  readonly detail: string;
  constructor(detail: string, cause?: unknown) {
    super("sokami.home_change.verify_failed:transfer_interrupted", { cause });
    this.detail = detail;
  }
}

/** Only withdraw a private, unchanged candidate while the original home is still active. */
async function withdrawCandidate(source: string, runtime: string, out: Outgoing): Promise<void> {
  if (
    identity(source, "directory") !== out.sourceRoot ||
    !isFullAbsolutePath(out.target) ||
    normalizeHomePath(source) === normalizeHomePath(out.target) ||
    isStrictSubpath(source, out.target, process.platform) ||
    isStrictSubpath(out.target, source, process.platform)
  )
    throw homeChangeError("verify_failed", "source_changed");
  const targetRuntime = runtimeDirForHome(dirname(runtime), out.target);
  const transfer = transferSchema.parse(JSON.parse(await readFile(progressFile(targetRuntime), "utf8")));
  if (transfer.publicationId !== out.id || transfer.source !== source || transfer.target !== out.target)
    throw homeChangeError("verify_failed", "owner_changed");
  if (transfer.phase === "complete" || transfer.phase === "retained" || transfer.phase === "cleaning") return;
  const staging = candidatePath(out);
  const published = !existsSync(staging);
  const candidate = published ? out.target : staging;
  if (
    !out.fingerprint ||
    identity(candidate, "directory") !== out.candidateRoot ||
    normalizeHomePath(realpathSync.native(candidate)) !== normalizeHomePath(candidate)
  )
    throw homeChangeError("verify_failed", "unverified_copy");
  const marker = join(candidate, HOME_MARKER);
  const runtimeMarker = join(targetRuntime, HOME_MARKER);
  const owner = published ? verifiedHome(candidate, targetRuntime) : undefined;
  if (
    (existsSync(marker) || existsSync(runtimeMarker)) &&
    (!owner || (transfer.targetId && owner.id !== transfer.targetId))
  )
    throw homeChangeError("verify_failed", "ownership");
  const markerVersion = owner && entryVersion(lstatSync(marker, { bigint: true }));
  const runtimeVersion = owner && entryVersion(lstatSync(runtimeMarker, { bigint: true }));
  const state = join(targetRuntime, "Local State");
  const hasState = existsSync(state);
  if (hasState && (!owner || !lstatSync(state).isFile() || (await digest(state)) !== out.localState))
    throw homeChangeError("verify_failed", "runtime_changed");
  const verified: VerifiedEntry[] = [];
  if (
    (await fingerprint(candidate, undefined, { verified })) !== out.fingerprint ||
    identity(candidate, "directory") !== out.candidateRoot
  )
    throw homeChangeError("verify_failed", "candidate_changed");
  if (published) await rename(candidate, staging);
  if (identity(staging, "directory") !== out.candidateRoot) throw homeChangeError("verify_failed", "candidate_changed");
  // No recursive removal. Never remove a file introduced during validation or rollback.
  for (const { path: rel, version } of verified) {
    const path = join(staging, rel);
    if (
      identity(staging, "directory") !== out.candidateRoot ||
      normalizeHomePath(realpathSync.native(dirname(path))) !== normalizeHomePath(dirname(path))
    )
      throw homeChangeError("verify_failed", "candidate_changed");
    const info = lstatSync(path, { bigint: true });
    if (entryVersion(info) !== version) throw homeChangeError("verify_failed", "candidate_changed");
    if (info.isDirectory()) await rmdir(path);
    else await unlink(path);
  }
  if (owner) {
    if (hasState) {
      if (!lstatSync(state).isFile() || (await digest(state)) !== out.localState)
        throw homeChangeError("verify_failed", "runtime_changed");
      await unlink(state);
    }
    const stagedMarker = join(staging, HOME_MARKER);
    if (
      entryVersion(lstatSync(stagedMarker, { bigint: true })) !== markerVersion ||
      entryVersion(lstatSync(runtimeMarker, { bigint: true })) !== runtimeVersion
    )
      throw homeChangeError("verify_failed", "ownership");
    await unlink(stagedMarker);
    await unlink(runtimeMarker);
  }
  await rmdir(staging);
  await recordTransfer(targetRuntime, { ...transfer, phase: "retained", targetId: null, removeOld: false });
}

function bootstrapVersion(path: string): string | null {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? entryVersion(info) : null;
}
async function recoverOutgoing(source: string, runtime: string, bootstrap: string) {
  const path = outgoingFile(runtime);
  if (!existsSync(path)) return;
  const out = outgoingSchema.parse(JSON.parse(await readFile(path, "utf8")));
  try {
    if (bootstrapVersion(bootstrap) !== out.bootstrap) throw homeChangeError("verify_failed", "bootstrap_changed");
    await withdrawCandidate(source, runtime, out);
  } catch (error) {
    // Keep the evidence beside the source runtime, but do not replay an ambiguous cleanup.
    await rename(path, join(runtime, `home-transfer-retained-${out.id}.json`));
    const staging = candidatePath(out);
    throw new HomeTransferWarning(
      text("homeChange.candidateRetained", { source, target: existsSync(staging) ? staging : out.target }),
      error,
    );
  }
  await unlink(path);
}

const HEADLESS_SKM1_MAGIC = Buffer.from("SKM1", "ascii");

async function verifyCredentials(root: string, decrypt: (ciphertext: Buffer) => Promise<unknown>) {
  const dir = join(root, "credentials");
  if (!existsSync(dir)) return;
  if (!lstatSync(dir).isDirectory()) throw homeChangeError("verify_failed", "credentials");
  for (const owner of await readdir(dir, { withFileTypes: true })) {
    // Gracefully tolerate legacy Headless `.master.salt` file left under `credentials/` before F-P1-79 upgrade.
    if (owner.isFile() && owner.name === ".master.salt") continue;
    if (!owner.isDirectory()) throw homeChangeError("verify_failed", "credentials");
    const folder = join(dir, owner.name);
    for (const credential of await readdir(folder, { withFileTypes: true })) {
      if (!credential.isFile()) throw homeChangeError("verify_failed", "credentials");
      const encoded = await readFile(join(folder, credential.name), "utf8");
      const bytes = Buffer.from(encoded, "base64");
      if (!bytes.length || bytes.toString("base64") !== encoded) throw homeChangeError("verify_failed", "credentials");
      // Skip Headless AES-256-GCM (`SKM1`) credentials gracefully: Electron DPAPI cannot decrypt them (F-P1-79).
      if (bytes.byteLength >= 4 && bytes.subarray(0, 4).equals(HEADLESS_SKM1_MAGIC)) continue;
      await decrypt(bytes);
    }
  }
}

/** Called only after the new Host reported a healthy startup and loaded its configuration. */
export async function finishHomeMigration(
  paths: DataPaths,
  decrypt: (ciphertext: Buffer) => Promise<unknown>,
  installation?: string,
): Promise<void> {
  if (paths.source !== "env") await recoverOutgoing(paths.root, paths.electron, paths.bootstrap);
  const progress = progressFile(paths.electron);
  if (paths.source !== "custom" || !existsSync(progress)) return;
  const transfer = transferSchema.parse(JSON.parse(await readFile(progress, "utf8")));
  if (transfer.phase === "cleaning") {
    await recordTransfer(paths.electron, { ...transfer, phase: "retained", removeOld: false });
    throw new HomeTransferWarning(
      text("homeChange.cleanupInterrupted", { source: transfer.source, target: transfer.target }),
    );
  }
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
      containsInstallation(source, installation) ||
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
    try {
      if (
        removableHome(source, runtime)?.id !== sourceId ||
        identity(source, "directory") !== proof.sourceRoot ||
        dbIdentity(source) !== proof.sourceDb ||
        verifiedHome(paths.root, paths.electron)?.id !== transfer.targetId ||
        dbIdentity(paths.root) !== proof.targetDb
      )
        throw homeChangeError("verify_failed", "ownership");
      // Delete exactly the verified entries, children before parents. Never recursively delete an arbitrary root.
      for (const { path: relativePath, version, targetVersion } of verified) {
        const path = join(source, relativePath);
        if (targetVersion !== undefined) {
          const target = join(paths.root, relativePath);
          if (
            normalizeHomePath(realpathSync.native(dirname(target))) !== normalizeHomePath(dirname(target)) ||
            entryVersion(lstatSync(target, { bigint: true })) !== targetVersion
          )
            throw homeChangeError("verify_failed", "target_changed");
        }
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
      const staleLock = join(source, HOME_LOCK_FILE);
      if (lstatSync(staleLock, { throwIfNoEntry: false })?.isFile()) {
        await unlink(staleLock);
      }
      await unlink(join(source, HOME_MARKER));
      await rmdir(source);
    } catch (error) {
      await recordTransfer(paths.electron, { ...transfer, phase: "retained", removeOld: false });
      throw new HomeTransferWarning(text("homeChange.cleanupInterrupted", { source, target: paths.root }), error);
    }
  }
  await recordTransfer(paths.electron, { ...transfer, phase: "complete" });
}

export interface MigrateHomeOptions {
  readonly installation?: string | undefined;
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
  const inspection = inspectTargetHome(options.sourceHome, options.targetHome, options.platform, options.installation);
  if (!inspection.ok) {
    throw homeChangeError("invalid_target", inspection.reason);
  }
  if (inspection.state !== "empty") {
    throw homeChangeError("target_not_empty");
  }

  if (normalizeHomePath(inspection.target) !== normalizeHomePath(options.targetHome))
    throw homeChangeError("target_not_empty");
  const sourceOwner = removableHome(options.sourceHome, options.sourceElectron);
  if (
    options.removeOld &&
    (!sourceOwner || containsInstallation(options.sourceHome, options.installation, options.platform))
  )
    throw homeChangeError("verify_failed", "ownership");
  if (!isSokamiDatabase(options.sourceHome)) throw homeChangeError("verify_failed", "data/sokami.db");
  if (
    existsSync(join(options.targetElectron, "Local State")) ||
    existsSync(join(options.targetElectron, HOME_MARKER))
  ) {
    throw homeChangeError("target_not_empty");
  }
  const outgoing = outgoingFile(options.sourceElectron);
  if (existsSync(outgoing)) throw homeChangeError("verify_failed", "pending_transfer");
  const id = randomUUID();
  const transfer: Transfer = {
    publicationId: id,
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
  const staging = candidatePath({ id, target: inspection.target });
  const sourceLocalState = join(options.sourceElectron, "Local State");
  const targetLocalState = join(options.targetElectron, "Local State");
  const versions = new Map<string, string>();
  await mkdir(staging, { mode: 0o700 });
  const candidate: Outgoing = {
    id,
    target: inspection.target,
    sourceRoot: identity(options.sourceHome, "directory"),
    candidateRoot: identity(staging, "directory"),
    bootstrap: bootstrapVersion(options.bootstrapPath),
    fingerprint: null,
    localState: null,
  };
  await recordJournal(outgoing, candidate);
  let targetRemoved = false;

  try {
    transfer.fingerprint = await fingerprint(options.sourceHome, {
      versions,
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
    }
    const observed: VerifiedEntry[] = [];
    const fingerprintAfterStamp = await fingerprint(staging, undefined, { verified: observed });
    const sqliteFiles = new Set(["sokami.db", "sokami.db-wal", "sokami.db-shm"].map((name) => join("data", name)));
    for (const { path, version } of observed) {
      if (!sqliteFiles.has(path) && versions.get(path) !== version)
        throw homeChangeError("verify_failed", "candidate_changed");
      versions.delete(path);
    }
    if ([...versions.keys()].some((path) => !sqliteFiles.has(path)))
      throw homeChangeError("verify_failed", "candidate_changed");
    candidate.fingerprint = fingerprintAfterStamp;
    candidate.localState = existsSync(sourceLocalState) ? await digest(sourceLocalState) : null;
    await recordJournal(outgoing, candidate);
    transfer.phase = "verified";
    await recordTransfer(options.targetElectron, transfer);

    if (targetExisted) {
      await rmdir(inspection.target);
      targetRemoved = true;
    }
    if (identity(staging, "directory") !== candidate.candidateRoot || existsSync(join(staging, HOME_MARKER)))
      throw homeChangeError("verify_failed", "candidate_changed");
    await rename(staging, inspection.target);
    const targetOwner = registerHome(inspection.target, options.targetElectron, true);
    if (!targetOwner) throw homeChangeError("verify_failed", "ownership");
    transfer.targetId = targetOwner.id;

    if (candidate.localState !== null) {
      await mkdir(options.targetElectron, { recursive: true });
      const tempLocalState = `${targetLocalState}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await copyFile(sourceLocalState, tempLocalState);
        const expected = candidate.localState;
        if ((await digest(tempLocalState)) !== expected) throw homeChangeError("verify_failed", "Local State");
        await rename(tempLocalState, targetLocalState);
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
    await recoverOutgoing(options.sourceHome, options.sourceElectron, options.bootstrapPath);
    if (targetRemoved && !existsSync(inspection.target)) {
      await mkdir(inspection.target, { recursive: true }).catch(() => {});
    }
    throw error;
  }
  // The bootstrap pointer is committed. Never roll it back because retiring the intent failed.
  await rm(outgoing, { force: true }).catch(() => {});
}

export interface SwitchHomeOptions {
  readonly installation?: string | undefined;
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly bootstrapPath: string;
  readonly platform?: NodeJS.Platform;
}

/** Switches `bootstrap.json` to point directly at a validated target directory without touching its contents. */
export function switchHomeDirectory(options: SwitchHomeOptions): void {
  const inspection = inspectTargetHome(options.sourceHome, options.targetHome, options.platform, options.installation);
  if (!inspection.ok) {
    throw homeChangeError("invalid_target", inspection.reason);
  }
  if (normalizeHomePath(inspection.target) !== normalizeHomePath(options.targetHome))
    throw homeChangeError("target_not_empty");
  mkdirSync(inspection.target, { recursive: true });
  writeBootstrap(options.bootstrapPath, { home: inspection.target });
}
