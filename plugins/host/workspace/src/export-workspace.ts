// Publish only fully copied workspaces. The external target itself is never removed recursively.
import { type BigIntStats, constants } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { runWithFileLocks } from "@sokami/text-io";
import { WorkspaceErrorCode } from "./protocol.ts";

interface StagedEntry {
  path: string;
  stamp: string;
  directory: boolean;
  children: StagedEntry[];
}

function changed(): never {
  throw new SokamiError(WorkspaceErrorCode.targetChanged, "The export staging folder changed");
}

function stamp(info: BigIntStats): string {
  // Directory times change as children are copied or removed.
  return info.isDirectory()
    ? `dir:${info.dev}:${info.ino}`
    : [info.dev, info.ino, info.mode, info.ctimeNs, info.mtimeNs, info.size].join(":");
}

async function track(path: string, directory = true): Promise<StagedEntry> {
  const info = await lstat(path, { bigint: true });
  if (info.isDirectory() !== directory) changed();
  return { path, stamp: stamp(info), directory, children: [] };
}

async function verifyEntry(entry: StagedEntry) {
  if (stamp(await lstat(entry.path, { bigint: true })) !== entry.stamp) changed();
}

// Record each exclusively created child immediately. A later enumeration cannot tell
// a partial copy from files another process added to the staging directory.
async function copyEntry(source: string, parent: StagedEntry, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const path = join(parent.path, basename(source));
  const from = await lstat(source);
  await verifyEntry(parent);
  if (!from.isDirectory()) {
    if (!from.isFile() && !from.isSymbolicLink()) changed();
    await cp(source, path, { force: false, errorOnExist: true, mode: constants.COPYFILE_EXCL, verbatimSymlinks: true });
    parent.children.push(await track(path, false));
    return;
  }
  await mkdir(path, { mode: 0o700 });
  const child = await track(path);
  parent.children.push(child);
  for (const name of await readdir(source)) await copyEntry(join(source, name), child, signal);
  if (process.platform !== "win32") {
    await verifyEntry(child);
    await chmod(path, from.mode & 0o777);
  }
}

async function checkTree(entry: StagedEntry, remove: boolean) {
  try {
    await verifyEntry(entry);
  } catch (error) {
    if (remove && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (entry.directory) {
    if (!remove && (await readdir(entry.path)).length !== entry.children.length) changed();
    for (const child of entry.children) await checkTree(child, remove);
    // Non-recursive removal deliberately fails if any unrecorded entry remains.
    if (remove) {
      await verifyEntry(entry);
      await rmdir(entry.path);
    }
  } else if (remove) await unlink(entry.path);
}

export async function publishWorkspace(
  target: string,
  populate: (destination: string, copy: (source: string) => Promise<void>) => Promise<void>,
  warn: (message: string, details: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  const original = await lstat(target, { bigint: true });
  const verify = async (path: string) => {
    const current = await lstat(path, { bigint: true });
    if (!current.isDirectory() || current.ino !== original.ino || current.dev !== original.dev) {
      throw new SokamiError(WorkspaceErrorCode.targetChanged, "The export folder was replaced");
    }
    if ((await readdir(path)).length) {
      throw new SokamiError(
        WorkspaceErrorCode.targetNotEmpty,
        "Target folder must be empty before exporting a session workspace",
      );
    }
  };
  await verify(target);
  const stage = await mkdtemp(join(dirname(target), ".sokami-export-"));
  const outer = await track(stage);
  const payload = join(stage, "content");
  const previous = join(stage, "previous");
  let published = false;
  let failure: unknown;
  try {
    await mkdir(payload);
    const content = await track(payload);
    outer.children.push(content);
    await populate(payload, (source) => copyEntry(source, content, signal));
    await runWithFileLocks([target], async () => {
      await checkTree(outer, false);
      if (process.platform !== "win32") await chmod(payload, Number(original.mode & 0o777n));
      await verify(target);
      signal?.throwIfAborted();
      if (process.platform === "win32") {
        // Windows cannot rename a directory onto an existing empty directory.
        await rename(target, previous);
        try {
          await verify(previous);
          await rename(payload, target);
        } catch (cause) {
          try {
            await rename(previous, target);
          } catch (rollback) {
            throw new SokamiError(
              WorkspaceErrorCode.ioFailed,
              `Failed to restore the export folder. Original retained at "${previous}".`,
              {
                details: { previous },
                cause: new AggregateError([cause, rollback]),
              },
            );
          }
          throw cause;
        }
        // Never clean up a concurrent external write to the original folder.
        await verify(previous)
          .then(() => rmdir(previous))
          .catch((error) => warn("Original export folder retained", { path: previous, error }));
      } else {
        // POSIX rename atomically replaces an empty folder and rejects nonempty targets.
        await rename(payload, target);
      }
      published = true;
    });
  } catch (error) {
    failure = error;
  }
  try {
    if (published) outer.children.length = 0;
    await checkTree(outer, true);
  } catch (error) {
    warn("Workspace export staging folder retained", { path: stage, error });
    throw new SokamiError(WorkspaceErrorCode.ioFailed, `Check retained workspace export files at "${stage}".`, {
      details: { retainedPath: stage },
      cause: new AggregateError([failure, error]),
    });
  }
  if (!published) throw failure;
}
