import { chmod, link, lstat, mkdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import { atomicWriteBytes, runWithFileLocks, sha256Hex } from "@sokami/text-io";
import { canonicalWorkspaceRoot, normalizeRecordedRoot, pathMapKey, verifyUndoBoundary } from "./paths.ts";
import { ChangesErrorCode, type CheckpointFile, type RestorePlan } from "./protocol.ts";
import type { RecoveryFile } from "./restore-store.ts";
import type { ChangesServiceDeps } from "./service.ts";
import type { StoredChangeFileRow } from "./store.ts";
import { publishWindowsChange } from "./windows-restore.ts";

export async function readVersion(path: string, limit: number) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > limit)
      throw new SokamiError(ChangesErrorCode.unavailable, "not a regular file within the snapshot limit", {
        details: { path },
      });
    const data = await readFile(path);
    if (data.byteLength > limit)
      throw new SokamiError(ChangesErrorCode.unavailable, "file exceeds snapshot limit", { details: { path } });
    return { hash: sha256Hex(data), data };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { hash: null, data: null };
    throw error;
  }
}

function parkingDir(path: string, id: string) {
  return join(dirname(path), `.sokami-restore-${sha256Hex(`${id}\0${path}`).slice(0, 32)}`);
}

async function parkedVersion(path: string, id: string, limit: number) {
  try {
    const dir = parkingDir(path, id);
    if (!(await lstat(dir)).isDirectory()) throw changed(path);
    return (await readVersion(join(dir, "previous"), limit)).hash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

// Never rename over a live path. Inspect the file actually displaced by the rename,
// then publish (or give it back) only if no other writer has taken the name.
export async function publishChange(
  path: string,
  expected: string | null,
  data: Uint8Array | null,
  limit: number,
  verify: () => Promise<void>,
  id?: string,
) {
  if (expected === null) {
    if (data === null) await verify();
    else await atomicWriteBytes(path, data, { createOnly: true, beforePublish: verify });
    return;
  }
  if (!id) throw unavailable(path);
  const dir = parkingDir(path, id);
  const parked = join(dir, "previous");
  const next = join(dir, "next");
  await mkdir(dir, { mode: 0o700 });
  let retained = false;
  let staged = false;
  try {
    if (data !== null) {
      const mode = (await lstat(path)).mode & 0o777;
      await atomicWriteBytes(next, data);
      staged = true;
      if (process.platform !== "win32") await chmod(next, mode);
    }
    if (process.platform === "win32") {
      await verify();
      try {
        await publishWindowsChange(path, parked, staged ? next : null, async () => {
          if ((await readVersion(path, limit)).hash !== expected) throw changed(path);
        });
      } catch (error) {
        retained = error instanceof SokamiError && error.code === ChangesErrorCode.interrupted;
        throw error;
      }
      // The staged file was renamed, not linked. Never unlink a new file at its old name.
      staged = false;
      retained = true;
      await unlink(parked);
      retained = false;
      return;
    }
    // Unsupported volumes must fail before the original is moved, including deletions.
    await link(path, parked);
    await unlink(parked);
    await verify();
    await rename(path, parked);
    retained = true;
    try {
      if ((await readVersion(parked, limit)).hash !== expected) throw changed(path);
      if (data !== null) await link(next, path);
      else if ((await readVersion(path, limit)).hash !== null) throw changed(path);
    } catch (cause) {
      try {
        await link(parked, path);
      } catch (error) {
        throw new SokamiError(ChangesErrorCode.interrupted, `File preserved at ${parked}`, {
          cause: new AggregateError([cause, error]),
          details: { path, retainedPath: parked },
        });
      }
      await unlink(parked);
      retained = false;
      throw cause;
    }
    await unlink(parked);
    retained = false;
  } finally {
    if (staged) await unlink(next);
    if (!retained) await rmdir(dir);
  }
}

interface Chain {
  rows: StoredChangeFileRow[];
  cwdMatches: boolean;
}

/** Known rejections happen before publication or after the original has been handed back. */
export function rejectedBeforePublish(error: unknown): boolean {
  if (error instanceof SokamiError) {
    return error.code === ChangesErrorCode.changed || error.code === ChangesErrorCode.restoreFailed;
  }
  return (error as NodeJS.ErrnoException)?.code === "EEXIST";
}

function changed(path?: string) {
  return new SokamiError(ChangesErrorCode.changed, "the workspace, history or files changed during restore", {
    details: { path: path ?? null },
  });
}

function unavailable(path?: string) {
  return new SokamiError(ChangesErrorCode.unavailable, "a required snapshot or working file is unavailable", {
    details: { path: path ?? null },
  });
}

/** The active suffix is supplied only by Sessions. All methods run in the Changes per-session queue. */
export class Checkpoints {
  private readonly deps: ChangesServiceDeps;
  private readonly limit: number;
  private readonly now: () => number;

  constructor(deps: ChangesServiceDeps, limit: number, now: () => number) {
    this.deps = deps;
    this.limit = limit;
    this.now = now;
  }

  private root(sessionId: SessionId) {
    return canonicalWorkspaceRoot(this.deps.sessions.resolveCwd(sessionId));
  }

  private collect(sessionId: SessionId, turnIds: readonly TurnId[], cwd: string) {
    const paths = new Map<string, Chain>();
    const trackingFailures: TurnId[] = [];
    for (const turnId of turnIds) {
      const turn = this.deps.store.getTurnRow(sessionId, turnId);
      if (!turn) continue;
      if (turn.trackingFailure) trackingFailures.push(turnId);
      for (const row of this.deps.store.getFileRows(sessionId, turnId)) {
        if (row.state !== "applied") continue;
        const key = pathMapKey(row.path);
        const chain = paths.get(key) ?? { rows: [], cwdMatches: true };
        chain.rows.push(row);
        chain.cwdMatches &&= pathMapKey(normalizeRecordedRoot(turn.cwd)) === pathMapKey(cwd);
        paths.set(key, chain);
      }
    }
    return { chains: Array.from(paths.values()), trackingFailures };
  }

  private async inspect(
    sessionId: SessionId,
    cwd: string,
    chain: Chain,
    includeUnknown = false,
  ): Promise<CheckpointFile> {
    const { rows } = chain;
    const first = rows[0];
    const last = rows.at(-1);
    if (!first || !last) throw unavailable();
    const origin = rows.some((row) => !row.origin || row.origin === "unknown")
      ? "unknown"
      : rows.some((row) => row.origin === "command")
        ? "command"
        : "fileTool";
    const base: CheckpointFile = {
      path: first.path,
      display: first.display,
      state: "unavailable",
      origin,
      diskHash: null,
    };
    if (!chain.cwdMatches) return { ...base, reason: "boundary" };
    if (origin === "unknown" && !includeUnknown) return { ...base, state: "excluded" };
    let intervening = false;
    for (const [index, row] of rows.entries()) {
      if (!row.stored) return { ...base, reason: row.unstoredReason ?? "incomplete" };
      if (!(await verifyUndoBoundary(row, cwd)).ok) return { ...base, reason: "boundary" };
      if ((row.status !== "added" && !row.beforeHash) || (row.status !== "deleted" && !row.afterHash))
        return { ...base, reason: "missing" };
      for (const hash of [row.beforeHash, row.afterHash]) {
        if (hash !== null && (await this.deps.store.readBlob(sessionId, hash)) === null)
          return { ...base, reason: "missing" };
      }
      if (index > 0 && rows[index - 1]?.afterHash !== row.beforeHash) intervening = true;
    }
    try {
      const { hash: diskHash } = await readVersion(first.path, this.limit);
      if (diskHash !== last.afterHash)
        return { ...base, diskHash, state: "conflict", reason: diskHash === null ? "deleted" : "modified" };
      if (intervening) return { ...base, diskHash, state: "conflict", reason: "intervening" };
      return { ...base, diskHash, state: "ready" };
    } catch {
      return { ...base, reason: "incomplete" };
    }
  }

  private async plan(
    sessionId: SessionId,
    anchor: TurnId,
    cwd: string,
    turnIds: readonly TurnId[],
    { chains, trackingFailures }: { chains: Chain[]; trackingFailures: TurnId[] },
    includeUnknown = false,
  ): Promise<RestorePlan> {
    const files: CheckpointFile[] = [];
    for (const chain of chains) files.push(await this.inspect(sessionId, cwd, chain, includeUnknown));
    const hashes = chains.map(({ rows }) => rows.map((row) => [row.turnId, row.beforeHash, row.afterHash]));
    const revision = sha256Hex(
      JSON.stringify([sessionId, anchor, cwd, turnIds, files, hashes, trackingFailures, includeUnknown]),
    );
    return { revision, turnIds, files, trackingFailures };
  }

  prepare(sessionId: SessionId, anchor: TurnId, includeUnknown = false) {
    const turnIds = this.deps.sessions.previewRewind(sessionId, anchor);
    const cwd = this.root(sessionId);
    return this.plan(sessionId, anchor, cwd, turnIds, this.collect(sessionId, turnIds, cwd), includeUnknown);
  }

  private async current(sessionId: SessionId, cwd: string, file: Pick<RecoveryFile, "path" | "display">) {
    if (pathMapKey(this.root(sessionId)) !== pathMapKey(cwd) || !(await verifyUndoBoundary(file, cwd)).ok)
      throw changed(file.display);
    return readVersion(file.path, this.limit);
  }

  /** Read one blob at a time. A file changed again by another editor is never an admissible rollback target. */
  private async write(
    sessionId: SessionId,
    cwd: string,
    file: RecoveryFile,
    backwards: boolean,
    id: string,
    beforeWrite?: () => void,
  ) {
    const from = backwards ? file.targetHash : file.previousHash;
    const to = backwards ? file.previousHash : file.targetHash;
    const data = to === null ? null : await this.deps.store.readBlob(sessionId, to);
    if (to !== null && data === null) throw unavailable(file.display);
    const { hash } = await this.current(sessionId, cwd, file);
    if (backwards && hash === to) return;
    if (hash !== from) throw changed(file.display);
    if (hash === to) {
      beforeWrite?.();
      return;
    }
    await publishChange(
      file.path,
      from,
      data,
      this.limit,
      async () => {
        if ((await this.current(sessionId, cwd, file)).hash !== from) throw changed(file.display);
        beforeWrite?.();
      },
      backwards ? `${id}:reverse` : id,
    );
  }

  private async backup(sessionId: SessionId, cwd: string, plan: RestorePlan, chains: Chain[]) {
    const files: RecoveryFile[] = [];
    for (const [i, file] of plan.files.entries()) {
      if (file.state === "excluded") continue;
      const first = chains[i]?.rows[0];
      if (!first || file.state === "unavailable") throw unavailable(file.display);
      const { data, hash } = await this.current(sessionId, cwd, file);
      if (hash !== file.diskHash) throw changed(file.display);
      if (data !== null) {
        const saved = await this.deps.store.writeBlob(sessionId, data);
        if (!saved.ok || saved.hash !== hash || !(await this.deps.store.readBlob(sessionId, saved.hash))) {
          throw new SokamiError(ChangesErrorCode.backupFailed, "could not preserve the original file", {
            details: { path: file.display },
          });
        }
      }
      files.push({ path: file.path, display: file.display, previousHash: hash, targetHash: first.beforeHash });
    }
    return files;
  }

  restore(sessionId: SessionId, anchor: TurnId, revision: string, force: boolean, includeUnknown = false) {
    const { sessions, store } = this.deps;
    const turnIds = sessions.previewRewind(sessionId, anchor);
    return sessions.withCheckpointLock(sessionId, async (commit) => {
      const cwd = this.root(sessionId);
      const { chains, trackingFailures } = this.collect(sessionId, turnIds, cwd);
      if (trackingFailures.length) throw unavailable();
      return runWithFileLocks(
        chains.flatMap(({ rows }) => rows.map((row) => row.path)),
        async () => {
          const plan = await this.plan(sessionId, anchor, cwd, turnIds, { chains, trackingFailures }, includeUnknown);
          if (plan.revision !== revision) throw changed();
          const bad = plan.files.find((file) => file.state === "unavailable");
          if (bad || !plan.files.some((file) => file.state !== "excluded")) throw unavailable(bad?.display);
          if (!force && plan.files.some((file) => file.state === "conflict")) throw changed();
          let files: RecoveryFile[];
          let id: string;
          try {
            files = await this.backup(sessionId, cwd, plan, chains);
            id = store.restore.begin(sessionId, anchor, cwd, files, this.now());
          } catch (error) {
            await store.gcUnreferencedBlobs(sessionId);
            if (error instanceof SokamiError) throw error;
            throw new SokamiError(ChangesErrorCode.backupFailed, "could not commit recovery backups", { cause: error });
          }
          const published = new Set<string>();
          try {
            for (const file of files) {
              await this.write(sessionId, cwd, file, false, id, () => store.restore.markAttempt(id, file.path));
              published.add(file.path);
            }
            for (const file of files) {
              if ((await this.current(sessionId, cwd, file)).hash !== file.targetHash) throw changed(file.display);
            }
            commit(anchor, () => store.restore.setState(id, "available"));
          } catch (error) {
            // If publishing a committed event failed, its durable marker wins. Never undo a committed rewind.
            const record = store.restore.read(sessionId, id);
            if (record?.state !== "available") {
              let incomplete = record === undefined;
              for (const file of record?.files.reverse() ?? []) {
                // An intent is durable before publication. A competing writer can install
                // the same bytes as our snapshot. Hash equality does not prove ownership.
                try {
                  if (!published.has(file.path)) {
                    if (rejectedBeforePublish(error)) store.restore.discardAttempt(id, file.path);
                    else incomplete = true;
                    continue;
                  }
                  await this.write(sessionId, cwd, file, true, id);
                } catch (failure) {
                  incomplete = true;
                  this.deps.logWarn?.("checkpoint compensation requires attention", {
                    id,
                    path: file.display,
                    error: failure,
                  });
                }
              }
              if (incomplete) {
                store.restore.setState(id, "interrupted");
                throw new SokamiError(
                  ChangesErrorCode.interrupted,
                  "restore interrupted; previous files are retained",
                  { cause: error, details: { id } },
                );
              }
              store.restore.finish(id);
              await store.gcUnreferencedBlobs(sessionId);
              if (error instanceof SokamiError) throw error;
              if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw changed();
              throw new SokamiError(ChangesErrorCode.restoreFailed, "restore aborted and file writes compensated", {
                cause: error,
              });
            }
            this.deps.logWarn?.("rewind committed but notification failed", { id, error });
          }
          return { id, removedTurnIds: turnIds, paths: files.map((file) => file.path) };
        },
      );
    });
  }

  recover(sessionId: SessionId, id: string) {
    const { store, sessions } = this.deps;
    return sessions.withCheckpointLock(sessionId, async () => {
      const record = store.restore.read(sessionId, id);
      if (!record || !(record.state === "available" || record.state === "interrupted")) throw unavailable();
      const { cwd, files } = record;
      const paths = files.map((file) => file.path);
      return runWithFileLocks(paths, async () => {
        for (const file of files) {
          if (file.previousHash !== null && !(await store.readBlob(sessionId, file.previousHash)))
            throw unavailable(file.display);
          const { hash } = await this.current(sessionId, cwd, file);
          if (hash !== file.targetHash && hash !== file.previousHash) {
            // Host exit between parking and publishing. Only the journal's bytes may
            // fill the gap, and only on explicit recovery. Never trust a sibling by name.
            if (hash !== null || record.state !== "interrupted") throw changed(file.display);
            const parked =
              (await parkedVersion(file.path, `${id}:reverse`, this.limit)) ??
              (await parkedVersion(file.path, id, this.limit));
            if (parked !== file.previousHash && parked !== file.targetHash) throw changed(file.display);
            file.targetHash = null;
          }
        }
        store.restore.setState(id, "recovering");
        try {
          for (const file of files) await this.write(sessionId, cwd, file, true, id);
          sessions.appendContextMessage(sessionId, {
            source: "workspace-changes",
            text: `The user recovered pre-restore versions of the following files. Re-read them before further edits.\n${files.map((file) => file.display).join("\n")}`,
          });
          store.restore.finish(id);
        } catch (error) {
          store.restore.setState(id, "interrupted");
          throw new SokamiError(ChangesErrorCode.interrupted, "recovery interrupted; previous files are retained", {
            cause: error,
            details: { id },
          });
        }
        await store.gcUnreferencedBlobs(sessionId);
        return { paths };
      });
    });
  }
}
