// Session-owned scratch folders. Authorize one exact tree, never a recursive delete of whatever is there later.
import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, opendirSync } from "node:fs";
import { lstat, open, readdir, readlink, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type SessionId, SokamiError } from "@sokami/contracts";
import { type SessionDeletionChoice, type SessionDeletionPreview, SessionErrorCode } from "./protocol.ts";

export type WorkspaceExporter = (id: SessionId, target: string, signal?: AbortSignal) => Promise<{ path: string }>;

interface Entry {
  path: string;
  directory: boolean;
  stamp: string;
  link?: string;
}
interface Snapshot {
  summary: SessionDeletionPreview;
  digest: string;
  entries: Entry[];
  exportedTo?: string;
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

/** Retain absolute external links and relative internal links only when their meaning survives relocation. */
function checkLinks(root: string, destination: string, files: Snapshot) {
  for (const entry of files.entries) {
    if (!entry.link) continue;
    const sourceTarget = resolve(root, dirname(entry.path), entry.link);
    const copiedTarget = resolve(destination, dirname(entry.path), entry.link);
    if (isAbsolute(entry.link)) {
      if (inside(root, sourceTarget)) throw new Error("Absolute link would lose its target after export");
    } else if (!inside(root, sourceTarget) || relative(root, sourceTarget) !== relative(destination, copiedTarget)) {
      throw new Error("Relative link would change its target after export");
    }
  }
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
      if (!(await lstat(choice.targetPath)).isDirectory()) throw new Error("Choose an existing directory");
      const destination = await realpath(choice.targetPath);
      const data = await realpath(dirname(dirname(root)));
      if (inside(data, destination) || inside(destination, data))
        throw new Error("Choose a folder outside application data");
      if ((await readdir(destination)).length) throw new Error("Choose an empty destination");
      checkLinks(root, destination, approved);
      const result = await exporter(sessionId, destination, signal);
      if (result.path !== destination || (await realpath(choice.targetPath)) !== destination)
        throw new Error("Destination changed");
      if ((await snapshot(destination, signal)).digest !== approved.digest)
        throw new Error("Export did not match the workspace");
      approved.exportedTo = destination;
    } catch {
      signal?.throwIfAborted();
      throw new SokamiError(
        SessionErrorCode.workspaceExportFailed,
        "Export failed. Keep the session and choose an empty folder outside application data.",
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
  if (approved.exportedTo && (await snapshot(approved.exportedTo)).digest !== approved.digest) changed();
  if ((await snapshot(path)).summary.version !== approved.summary.version) changed();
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
