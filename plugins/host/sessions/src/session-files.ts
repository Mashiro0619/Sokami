// Session-owned scratch folders. Authorize one exact tree, never a recursive delete of whatever is there later.
import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, opendirSync } from "node:fs";
import { lstat, open, readdir, readlink, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSokamiError, type SessionId, SokamiError } from "@sokami/contracts";
import { type SessionDeletionChoice, type SessionDeletionPreview, SessionErrorCode } from "./protocol.ts";

export type WorkspaceExporter = (id: SessionId, target: string, signal?: AbortSignal) => Promise<{ path: string }>;

interface Entry {
  path: string;
  directory: boolean;
  stamp: string;
  fileId?: string;
  link?: string;
  exportTarget?: string;
}
interface ExportLocation {
  selected: string;
  path: string;
  data: string;
}
interface Snapshot {
  summary: SessionDeletionPreview;
  digest: string;
  entries: Entry[];
  exportedTo?: ExportLocation & { version: string };
}

function changed(): never {
  throw new SokamiError(
    SessionErrorCode.workspaceChanged,
    "Workspace changed or could not be verified. Review it again before deletion.",
  );
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** A cheap, synchronous check also protects callers that never requested a preview. */
export function hasSessionFiles(path: string): boolean {
  try {
    for (const folder of [dirname(path), path]) {
      const info = lstatSync(folder, { throwIfNoEntry: false });
      if (!info) return false;
      if (!info.isDirectory()) changed();
    }
    const directory = opendirSync(path, { bufferSize: 1 });
    try {
      return directory.readSync() !== null;
    } finally {
      directory.closeSync();
    }
  } catch {
    return changed();
  }
}

function identity(info: BigIntStats) {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function snapshot(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const digest = createHash("sha256");
  const revision = createHash("sha256");
  const entries: Entry[] = [];
  let bytes = 0;
  let directories = 0;
  async function walk(path: string): Promise<void> {
    signal?.throwIfAborted();
    const absolute = join(root, path);
    const info = await lstat(absolute, { bigint: true });
    const stamp = identity(info);
    revision.update(JSON.stringify([path, stamp]));
    const entry: Entry = { path, stamp, directory: info.isDirectory() };
    if (path) entries.push(entry);
    if (path === "" && !entry.directory) changed();
    if (entry.directory) {
      if (path) {
        directories++;
        digest.update(JSON.stringify(["dir", path]));
      }
      for (const name of (await readdir(absolute)).sort()) await walk(join(path, name));
    } else if (info.isSymbolicLink()) {
      entry.link = await readlink(absolute);
      digest.update(JSON.stringify(["link", path, entry.link]));
    } else if (info.isFile()) {
      entry.fileId = `${info.dev}:${info.ino}`;
      const handle = await open(absolute, "r");
      try {
        if (identity(await handle.stat({ bigint: true })) !== stamp) changed();
        const content = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false, signal })) content.update(chunk);
        digest.update(JSON.stringify(["file", path, content.digest("hex")]));
        bytes += Number(info.size);
      } finally {
        await handle.close();
      }
    } else changed();
    if (identity(await lstat(absolute, { bigint: true })) !== stamp) changed();
  }
  try {
    await walk("");
  } catch {
    signal?.throwIfAborted();
    return changed();
  }
  const content = digest.digest("hex");
  return {
    entries,
    digest: content,
    summary: {
      files: entries.length - directories,
      directories,
      bytes,
      version: revision.update(content).digest("hex"),
    },
  };
}

export async function previewSessionFiles(
  path: string | undefined,
  claimed: boolean,
  signal?: AbortSignal,
): Promise<SessionDeletionPreview | null> {
  if (!path || !hasSessionFiles(path)) {
    // An externally deleted document can still exist in a desktop working copy or crash backup.
    return claimed
      ? { files: 0, directories: 0, bytes: 0, version: createHash("sha256").update("occupied").digest("hex") }
      : null;
  }
  return (await snapshot(path, signal)).summary;
}

export function checkSessionFileChoice(path: string | undefined, choice?: SessionDeletionChoice) {
  if (!choice && path && hasSessionFiles(path)) {
    throw new SokamiError(
      SessionErrorCode.workspaceConfirmationRequired,
      "Confirm how to handle the workspace files on the desktop",
    );
  }
  if (choice && !path) changed();
}

async function exportLocation(root: string, selected: string): Promise<ExportLocation> {
  if (!(await lstat(selected)).isDirectory()) changed();
  const path = await realpath(selected);
  const data = await realpath(dirname(dirname(root)));
  if (inside(data, path) || inside(path, data)) changed();
  return { selected, path, data };
}

// An external alias may pass through a workspace junction and end outside it again.
// Check each link in the chain, including aliases in parent components, once per inspection.
async function checkExternalReference(path: string, data: string, checked: Set<string>) {
  const pending = [path];
  for (;;) {
    let current = pending.pop();
    if (current === undefined) return;
    while (dirname(current) !== current && !checked.has(current)) {
      checked.add(current);
      const parent = await realpath(dirname(current));
      const entry = join(parent, basename(current));
      if (inside(data, entry)) changed();
      if ((await lstat(entry)).isSymbolicLink()) pending.push(resolve(parent, await readlink(entry)));
      current = dirname(current);
    }
  }
}

/** Relative internal links must move with the workspace. Absolute references must outlive its cleanup. */
async function checkLinks(root: string, destination: ExportLocation, files: Snapshot, published: boolean) {
  const source = await realpath(root);
  if (!inside(destination.data, source)) changed();
  const checked = new Set<string>();
  for (const entry of files.entries) {
    if (!entry.link) continue;
    const sourceTarget = resolve(root, dirname(entry.path), entry.link);
    const copiedTarget = resolve(destination.path, dirname(entry.path), entry.link);
    const resolved = await realpath(join(root, entry.path));
    if (isAbsolute(entry.link)) {
      if (inside(dirname(dirname(root)), sourceTarget) || inside(destination.data, resolved)) changed();
      await checkExternalReference(sourceTarget, destination.data, checked);
    } else if (
      !inside(root, sourceTarget) ||
      relative(root, sourceTarget) !== relative(destination.path, copiedTarget)
    ) {
      changed();
    }
    const internal = inside(source, resolved);
    if (!internal && inside(destination.data, resolved)) changed();
    const expected = internal ? join(destination.path, relative(source, resolved)) : resolved;
    if (!published) entry.exportTarget = expected;
    else if (entry.exportTarget !== expected || (await realpath(join(destination.path, entry.path))) !== expected) {
      changed();
    }
  }
}

async function verifyCopy(root: string, target: ExportLocation, approved: Snapshot, signal?: AbortSignal) {
  const location = await exportLocation(root, target.selected);
  if (location.path !== target.path || location.data !== target.data) changed();
  const copy = await snapshot(target.path, signal);
  if (copy.digest !== approved.digest) changed();
  // Hard links can share the original inode even after the copied bytes pass verification.
  const originalFiles = new Set(approved.entries.map((e) => e.fileId));
  if (copy.entries.some((e) => e.fileId && originalFiles.has(e.fileId))) changed();
  await checkLinks(root, location, approved, true);
  // Includes the published root and every descendant's dev, ino, times and content.
  return copy.summary.version;
}

export async function verifySessionFileChoice(
  sessionId: SessionId,
  root: string,
  choice: SessionDeletionChoice,
  exporter: WorkspaceExporter | undefined,
  signal?: AbortSignal,
): Promise<Snapshot> {
  if (!hasSessionFiles(root)) changed();
  const approved = await snapshot(root, signal);
  if (approved.summary.version !== choice.version) changed();
  if (choice.action === "export") {
    try {
      if (!exporter || !isAbsolute(choice.targetPath)) throw new Error("No workspace exporter or invalid destination");
      const destination = await exportLocation(root, choice.targetPath);
      if ((await readdir(destination.path)).length) throw new Error("Choose an empty destination");
      await checkLinks(root, destination, approved, false);
      const result = await exporter(sessionId, destination.path, signal);
      if (result.path !== destination.path) changed();
      const version = await verifyCopy(root, destination, approved, signal);
      approved.exportedTo = { ...destination, version };
    } catch (error) {
      signal?.throwIfAborted();
      const retainedPath = isSokamiError(error) ? error.details?.retainedPath : undefined;
      throw new SokamiError(
        SessionErrorCode.workspaceExportFailed,
        "Export failed. Keep the session and choose an empty folder outside application data.",
        { cause: error, ...(typeof retainedPath === "string" ? { details: { retainedPath } } : {}) },
      );
    }
    if ((await snapshot(root, signal)).summary.version !== choice.version) changed();
  }
  signal?.throwIfAborted();
  return approved;
}

/** Teardown can take time. Recheck the entire tree before unlinking, then remove only approved entries. */
export async function removeSessionFiles(path: string, approved: Snapshot | undefined): Promise<void> {
  if (!hasSessionFiles(path)) {
    if (approved) changed();
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return;
  }
  if (!approved) changed();
  if ((await snapshot(path)).summary.version !== approved.summary.version) changed();
  if (approved.exportedTo && (await verifyCopy(path, approved.exportedTo, approved)) !== approved.exportedTo.version)
    changed();
  for (const entry of approved.entries.toReversed()) {
    const absolute = join(path, entry.path);
    if (entry.directory) await rmdir(absolute);
    else {
      if (identity(await lstat(absolute, { bigint: true })) !== entry.stamp) changed();
      await unlink(absolute);
    }
  }
  await rmdir(path);
}
