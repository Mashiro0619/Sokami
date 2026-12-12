import { lstat, readFile, unlink } from "node:fs/promises";
import { type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import { atomicWriteBytes, runWithFileLocks, sha256Hex } from "@sokami/text-io";
import { canonicalWorkspaceRoot, normalizeRecordedRoot, pathMapKey, verifyUndoBoundary } from "./paths.ts";
import { ChangesErrorCode, type CheckpointFile, type RestorePlan } from "./protocol.ts";
import type { RecoveryFile } from "./restore-store.ts";
import type { ChangesServiceDeps } from "./service.ts";
import type { StoredChangeFileRow } from "./store.ts";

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

interface Chain {
  rows: StoredChangeFileRow[];
  cwdMatches: boolean;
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

  private async inspect(sessionId: SessionId, cwd: string, chain: Chain): Promise<CheckpointFile> {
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
    if (origin === "unknown") return { ...base, state: "excluded" };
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
  ): Promise<RestorePlan> {
    const files: CheckpointFile[] = [];
    for (const chain of chains) files.push(await this.inspect(sessionId, cwd, chain));
    const hashes = chains.map(({ rows }) => rows.map((row) => [row.turnId, row.beforeHash, row.afterHash]));
    const revision = sha256Hex(JSON.stringify([sessionId, anchor, cwd, turnIds, files, hashes, trackingFailures]));
    return { revision, turnIds, files, trackingFailures };
  }

  prepare(sessionId: SessionId, anchor: TurnId) {
    const turnIds = this.deps.sessions.previewRewind(sessionId, anchor);
    const cwd = this.root(sessionId);
    return this.plan(sessionId, anchor, cwd, turnIds, this.collect(sessionId, turnIds, cwd));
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
    if (data === null) {
      beforeWrite?.();
      await unlink(file.path);
    } else {
      await atomicWriteBytes(file.path, data, {
        createOnly: from === null,
        beforePublish: async () => {
          if ((await this.current(sessionId, cwd, file)).hash !== from) throw changed(file.display);
          beforeWrite?.();
        },
      });
    }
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

  restore(sessionId: SessionId, anchor: TurnId, revision: string, force: boolean) {
    const { sessions, store } = this.deps;
    const turnIds = sessions.previewRewind(sessionId, anchor);
    return sessions.withCheckpointLock(sessionId, async (commit) => {
      const cwd = this.root(sessionId);
      const { chains, trackingFailures } = this.collect(sessionId, turnIds, cwd);
      if (trackingFailures.length) throw unavailable();
      return runWithFileLocks(
        chains.flatMap(({ rows }) => rows.map((row) => row.path)),
        async () => {
          const plan = await this.plan(sessionId, anchor, cwd, turnIds, { chains, trackingFailures });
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
          try {
            for (const file of files)
              await this.write(sessionId, cwd, file, false, () => store.restore.markAttempt(id, file.path));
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
                try {
                  await this.write(sessionId, cwd, file, true);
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
          if (hash !== file.targetHash && hash !== file.previousHash) throw changed(file.display);
        }
        store.restore.setState(id, "recovering");
        try {
          for (const file of files) await this.write(sessionId, cwd, file, true);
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
