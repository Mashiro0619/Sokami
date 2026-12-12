// Publish only fully copied workspaces. The external target itself is never removed recursively.
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { runWithFileLocks } from "@sokami/text-io";
import { WorkspaceErrorCode } from "./protocol.ts";

export async function publishWorkspace(
  target: string,
  populate: (destination: string) => Promise<void>,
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
  const created = await lstat(stage, { bigint: true });
  const ownsStage = async () => {
    const current = await lstat(stage, { bigint: true });
    return current.isDirectory() && current.ino === created.ino && current.dev === created.dev;
  };
  const payload = join(stage, "content");
  const previous = join(stage, "previous");
  let published = false;
  try {
    await mkdir(payload);
    await populate(payload);
    if (!(await ownsStage()))
      throw new SokamiError(WorkspaceErrorCode.targetChanged, "The export staging folder was replaced");
    if (process.platform !== "win32") await chmod(payload, Number(original.mode & 0o777n));
    await runWithFileLocks([target], async () => {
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
        await rmdir(previous).catch((error) => warn("Original export folder retained", { path: previous, error }));
      } else {
        // POSIX rename atomically replaces an empty folder and rejects nonempty targets.
        await rename(payload, target);
      }
      published = true;
    });
  } finally {
    try {
      if (await ownsStage()) {
        if (!published) await rm(payload, { recursive: true, force: true });
        await rmdir(stage);
      }
    } catch (error) {
      warn("Workspace export staging folder retained", { path: stage, error });
    }
  }
}
