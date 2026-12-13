// SQLite metadata store and content-addressed blob storage (`<dataDir>/changes/<sessionId>/<sha256>`) for `host-changes`.

import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SessionId, TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { atomicWriteBytes, sha256Hex } from "@sokami/text-io";
import {
  type ChangedFile,
  type ChangedFileStatus,
  type ChangeFileState,
  type ChangeOrigin,
  ChangesLimits,
  type ChangeTrackSource,
  type TurnChanges,
  type UnstoredReason,
} from "./protocol.ts";
import { createRestoreStore } from "./restore-store.ts";

/** Sentinel stored in `override_hash` when forced undo replaced a file that had been externally deleted. */
export const OVERRIDE_ABSENT_SENTINEL = "__absent__";

export interface StoredChangeTurnRow {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly cwd: string;
  readonly trackedByGit: boolean;
  readonly trackingFailure?: NonNullable<TurnChanges["trackingFailure"]>;
  readonly shellCalls: number;
  readonly updatedAt: number;
}

export interface StoredChangeFileRow {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly path: string;
  readonly display: string;
  readonly status: ChangedFileStatus;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly overrideHash: string | null;
  readonly beforeSize: number | null;
  readonly afterSize: number | null;
  readonly stored: boolean;
  readonly unstoredReason: UnstoredReason | null;
  readonly binary: boolean;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly source: ChangeTrackSource;
  readonly origin?: ChangeOrigin;
  readonly state: ChangeFileState;
  readonly updatedAt: number;
}

export interface ChangesStoreOptions {
  storage: Pick<StorageService, "prepare" | "transaction">;
  changesRootDir: string;
  maxFileBytes?: number;
  maxSessionBytes?: number;
}

function toChangedFile(row: StoredChangeFileRow): ChangedFile {
  return {
    path: row.path,
    display: row.display,
    status: row.status,
    additions: row.additions,
    deletions: row.deletions,
    stored: row.stored,
    ...(row.unstoredReason !== null ? { unstoredReason: row.unstoredReason } : {}),
    ...(row.binary ? { binary: true } : {}),
    state: row.state,
    source: row.source,
    origin: row.origin ?? "unknown",
    ...(row.overrideHash !== null ? { hasOverrideBackup: true } : {}),
  };
}

function mapFileRow(raw: Record<string, unknown>): StoredChangeFileRow {
  return {
    sessionId: raw.session_id as SessionId,
    turnId: raw.turn_id as TurnId,
    path: String(raw.path),
    display: String(raw.display),
    status: raw.status as ChangedFileStatus,
    beforeHash: raw.before_hash === null ? null : String(raw.before_hash),
    afterHash: raw.after_hash === null ? null : String(raw.after_hash),
    overrideHash: raw.override_hash === null ? null : String(raw.override_hash),
    beforeSize: raw.before_size === null ? null : Number(raw.before_size),
    afterSize: raw.after_size === null ? null : Number(raw.after_size),
    stored: Number(raw.stored) === 1,
    unstoredReason: raw.unstored_reason === null ? null : (raw.unstored_reason as UnstoredReason),
    binary: Number(raw.binary) === 1,
    additions: raw.additions === null ? null : Number(raw.additions),
    deletions: raw.deletions === null ? null : Number(raw.deletions),
    source: raw.source as ChangeTrackSource,
    origin: raw.origin as ChangeOrigin,
    state: raw.state as ChangeFileState,
    updatedAt: Number(raw.updated_at),
  };
}

export function createChangesStore(options: ChangesStoreOptions) {
  const { storage, changesRootDir } = options;
  const maxFileBytes = options.maxFileBytes ?? ChangesLimits.maxFileBytes;
  const maxSessionBytes = options.maxSessionBytes ?? ChangesLimits.maxSessionBytes;
  const sessionBytesCache = new Map<string, number>();

  const sessionDir = (sessionId: SessionId): string => join(changesRootDir, sessionId);
  const blobPath = (sessionId: SessionId, hash: string): string => join(sessionDir(sessionId), hash);

  function measureSessionBytes(sessionId: SessionId): number {
    const cached = sessionBytesCache.get(sessionId);
    if (cached !== undefined) return cached;
    const dir = sessionDir(sessionId);
    let total = 0;
    if (existsSync(dir)) {
      try {
        for (const name of readdirSync(dir)) {
          try {
            const info = statSync(join(dir, name));
            if (info.isFile()) total += info.size;
          } catch {
            // Skip unreadable entry.
          }
        }
      } catch {
        // Skip unreadable dir.
      }
    }
    sessionBytesCache.set(sessionId, total);
    return total;
  }

  /** Only hash to check for deduplication if the naive combined size exceeds the remaining space. */
  function canFitPair(sessionId: SessionId, before: Uint8Array | null, after: Uint8Array | null) {
    const remaining = maxSessionBytes - measureSessionBytes(sessionId);
    let needed = (before?.byteLength ?? 0) + (after?.byteLength ?? 0);
    if (needed <= remaining) return true;
    const counted = new Set<string>();
    for (const data of [before, after]) {
      if (!data) continue;
      const hash = sha256Hex(data);
      if (counted.has(hash) || existsSync(blobPath(sessionId, hash))) needed -= data.byteLength;
      counted.add(hash);
    }
    return needed <= remaining;
  }

  /** Persists a content-addressed blob under `<changesRootDir>/<sessionId>/<sha256>`. */
  async function writeBlob(
    sessionId: SessionId,
    data: Uint8Array,
  ): Promise<{ ok: true; hash: string; size: number } | { ok: false; reason: "oversized" | "budget" }> {
    if (data.byteLength > maxFileBytes) {
      return { ok: false, reason: "oversized" };
    }
    const hash = sha256Hex(data);
    const target = blobPath(sessionId, hash);
    try {
      const existing = await stat(target);
      if (existing.isFile()) {
        return { ok: true, hash, size: data.byteLength };
      }
    } catch {
      // Not stored yet.
    }
    const used = measureSessionBytes(sessionId);
    if (used + data.byteLength > maxSessionBytes) {
      return { ok: false, reason: "budget" };
    }
    await mkdir(sessionDir(sessionId), { recursive: true });
    await atomicWriteBytes(target, data);
    sessionBytesCache.set(sessionId, used + data.byteLength);
    return { ok: true, hash, size: data.byteLength };
  }

  async function readBlob(sessionId: SessionId, hash: string): Promise<Uint8Array | null> {
    try {
      if (!/^[a-f0-9]{64}$/.test(hash)) return null;
      const data = await readFile(blobPath(sessionId, hash));
      return sha256Hex(data) === hash ? data : null;
    } catch {
      return null;
    }
  }

  const restore = createRestoreStore(storage);
  const upsertTurnStmt = storage.prepare(`
    INSERT INTO changes_turn (session_id, turn_id, cwd, tracked_by_git, shell_calls, updated_at,tracking_failure)
    VALUES (?, ?, ?, ?, ?, ?,?)
    ON CONFLICT (session_id, turn_id) DO UPDATE SET
      cwd = excluded.cwd,
      tracked_by_git = excluded.tracked_by_git,
      tracking_failure=excluded.tracking_failure,
      shell_calls = excluded.shell_calls,
      updated_at = excluded.updated_at
  `);

  const upsertFileStmt = storage.prepare(`
    INSERT INTO changes_file (
      session_id, turn_id, path, display, status,
      before_hash, after_hash, override_hash,
      before_size, after_size, stored, unstored_reason,
      binary, additions, deletions, source, origin, state, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, turn_id, path) DO UPDATE SET
      display = excluded.display,
      status = excluded.status,
      before_hash = excluded.before_hash,
      after_hash = excluded.after_hash,
      override_hash = excluded.override_hash,
      before_size = excluded.before_size,
      after_size = excluded.after_size,
      stored = excluded.stored,
      unstored_reason = excluded.unstored_reason,
      binary = excluded.binary,
      additions = excluded.additions,
      deletions = excluded.deletions,
      source = excluded.source,
      origin = excluded.origin,
      state = excluded.state,
      updated_at = excluded.updated_at
  `);

  const selectTurnStmt = storage.prepare(
    `SELECT session_id, turn_id, cwd, tracked_by_git, shell_calls, updated_at,tracking_failure FROM changes_turn WHERE session_id = ? AND turn_id = ?`,
  );
  const selectSessionTurnsStmt = storage.prepare(
    `SELECT session_id, turn_id, cwd, tracked_by_git, shell_calls, updated_at,tracking_failure FROM changes_turn WHERE session_id = ? ORDER BY rowid ASC`,
  );
  const selectFilesByTurnStmt = storage.prepare(
    `SELECT * FROM changes_file WHERE session_id = ? AND turn_id = ? ORDER BY display ASC`,
  );
  const selectOverrides = storage.prepare(
    "SELECT * FROM changes_file WHERE session_id = ? AND turn_id = ? AND override_hash IS NOT NULL",
  );
  const selectFileStmt = storage.prepare(
    `SELECT * FROM changes_file WHERE session_id = ? AND turn_id = ? AND path = ?`,
  );
  const updateFileStateStmt = storage.prepare(
    `UPDATE changes_file SET state = ?, override_hash = ?, updated_at = ? WHERE session_id = ? AND turn_id = ? AND path = ?`,
  );
  const maxActionSeqStmt = storage.prepare(
    `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM changes_action WHERE session_id = ?`,
  );
  const insertActionStmt = storage.prepare(
    `INSERT INTO changes_action (session_id, seq, turn_id, action, forced, paths_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteFilesBySessionStmt = storage.prepare(`DELETE FROM changes_file WHERE session_id = ?`);
  const deleteTurnsBySessionStmt = storage.prepare(`DELETE FROM changes_turn WHERE session_id = ?`);
  const deleteActionsBySessionStmt = storage.prepare(`DELETE FROM changes_action WHERE session_id = ?`);
  const deleteFilesByTurnStmt = storage.prepare(`DELETE FROM changes_file WHERE session_id = ? AND turn_id = ?`);
  const deleteTurnByIdStmt = storage.prepare(`DELETE FROM changes_turn WHERE session_id = ? AND turn_id = ?`);
  const deleteActionsByTurnStmt = storage.prepare(`DELETE FROM changes_action WHERE session_id = ? AND turn_id = ?`);

  function saveTurnChanges(
    turn: StoredChangeTurnRow,
    files: readonly Omit<StoredChangeFileRow, "sessionId" | "turnId" | "updatedAt">[],
  ): void {
    storage.transaction(() => {
      upsertTurnStmt.run(
        turn.sessionId,
        turn.turnId,
        turn.cwd,
        turn.trackedByGit ? 1 : 0,
        turn.shellCalls,
        turn.updatedAt,
        turn.trackingFailure ?? null,
      );
      for (const file of files) {
        upsertFileStmt.run(
          turn.sessionId,
          turn.turnId,
          file.path,
          file.display,
          file.status,
          file.beforeHash,
          file.afterHash,
          file.overrideHash,
          file.beforeSize,
          file.afterSize,
          file.stored ? 1 : 0,
          file.unstoredReason,
          file.binary ? 1 : 0,
          file.additions,
          file.deletions,
          file.source,
          file.origin ?? "unknown",
          file.state,
          turn.updatedAt,
        );
      }
    });
  }

  function buildTurnChanges(turn: StoredChangeTurnRow, rows: readonly StoredChangeFileRow[]): TurnChanges {
    let additions = 0;
    let deletions = 0;
    let canUndo = false;
    let canRedo = false;
    const files: ChangedFile[] = [];
    for (const row of rows) {
      if (row.additions !== null) additions += row.additions;
      if (row.deletions !== null) deletions += row.deletions;
      if (row.stored && row.state === "applied") canUndo = true;
      if (row.stored && row.state === "reverted") canRedo = true;
      files.push(toChangedFile(row));
    }
    return {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      trackedByGit: turn.trackedByGit,
      ...(turn.trackingFailure ? { trackingFailure: turn.trackingFailure } : {}),
      files,
      additions,
      deletions,
      shellCalls: turn.shellCalls,
      canUndo,
      canRedo,
    };
  }

  function mapTurnRow(rawTurn: Record<string, unknown>): StoredChangeTurnRow {
    return {
      sessionId: rawTurn.session_id as SessionId,
      turnId: rawTurn.turn_id as TurnId,
      cwd: String(rawTurn.cwd),
      trackedByGit: Number(rawTurn.tracked_by_git) === 1,
      ...(rawTurn.tracking_failure === "baseline" || rawTurn.tracking_failure === "comparison"
        ? { trackingFailure: rawTurn.tracking_failure }
        : {}),
      shellCalls: Number(rawTurn.shell_calls),
      updatedAt: Number(rawTurn.updated_at),
    };
  }

  function getTurnChanges(sessionId: SessionId, turnId: TurnId): TurnChanges {
    const rawTurn = selectTurnStmt.get(sessionId, turnId) as Record<string, unknown> | undefined;
    if (rawTurn === undefined) {
      return {
        sessionId,
        turnId,
        trackedByGit: false,
        files: [],
        additions: 0,
        deletions: 0,
        shellCalls: 0,
        canUndo: false,
        canRedo: false,
      };
    }
    return buildTurnChanges(mapTurnRow(rawTurn), getFileRows(sessionId, turnId));
  }

  function listSessionTurnChanges(sessionId: SessionId): TurnChanges[] {
    const rawTurns = selectSessionTurnsStmt.all(sessionId) as Record<string, unknown>[];
    const results: TurnChanges[] = [];
    for (const rawTurn of rawTurns) {
      const turn = mapTurnRow(rawTurn);
      const rows = getFileRows(sessionId, turn.turnId);
      if (rows.length === 0 && turn.shellCalls === 0 && !turn.trackingFailure) continue;
      results.push(buildTurnChanges(turn, rows));
    }
    return results;
  }

  function getTurnRow(sessionId: SessionId, turnId: TurnId): StoredChangeTurnRow | undefined {
    const rawTurn = selectTurnStmt.get(sessionId, turnId) as Record<string, unknown> | undefined;
    return rawTurn === undefined ? undefined : mapTurnRow(rawTurn);
  }

  function getFileRows(sessionId: SessionId, turnId: TurnId): StoredChangeFileRow[] {
    return (selectFilesByTurnStmt.all(sessionId, turnId) as Record<string, unknown>[]).map(mapFileRow);
  }

  function getFileRow(sessionId: SessionId, turnId: TurnId, path: string): StoredChangeFileRow | undefined {
    const raw = selectFileStmt.get(sessionId, turnId, path) as Record<string, unknown> | undefined;
    return raw === undefined ? undefined : mapFileRow(raw);
  }

  function recordFileStateUpdates(
    sessionId: SessionId,
    turnId: TurnId,
    action: "undo" | "redo",
    forced: boolean,
    updates: readonly {
      readonly path: string;
      readonly state: ChangeFileState;
      readonly overrideHash: string | null;
      readonly retainBackup: boolean;
    }[],
    now: number,
    recoveryId?: string,
  ): void {
    try {
      storage.transaction(() => {
        for (const item of updates) {
          const result = updateFileStateStmt.run(item.state, item.overrideHash, now, sessionId, turnId, item.path);
          if (result.changes !== 1) throw new Error("The change entry was removed before the backup could be linked");
        }
        if (recoveryId)
          restore.commitAction(
            recoveryId,
            new Set(updates.filter((item) => item.retainBackup).map((item) => item.path)),
          );
        if (!updates.length) return;
        const seqRow = maxActionSeqStmt.get(sessionId) as { max_seq?: number } | undefined;
        const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
        insertActionStmt.run(
          sessionId,
          nextSeq,
          turnId,
          action,
          forced ? 1 : 0,
          JSON.stringify(updates.map((u) => u.path)),
          now,
        );
      });
    } catch (error) {
      if (recoveryId) restore.setState(recoveryId, "interrupted");
      throw error;
    }
  }

  const selectReferencedHashesStmt = storage.prepare(`
    SELECT before_hash AS hash FROM changes_file WHERE session_id = ? AND before_hash IS NOT NULL
    UNION
    SELECT after_hash AS hash FROM changes_file WHERE session_id = ? AND after_hash IS NOT NULL
    UNION
    SELECT override_hash AS hash FROM changes_file WHERE session_id = ? AND override_hash IS NOT NULL
    UNION
    SELECT previous_hash FROM changes_restore_file WHERE restore_id IN (SELECT id FROM changes_restore WHERE session_id = ?)
    UNION
    SELECT target_hash FROM changes_restore_file WHERE restore_id IN (SELECT id FROM changes_restore WHERE session_id = ?)
  `);

  async function gcUnreferencedBlobs(sessionId: SessionId): Promise<void> {
    const dir = sessionDir(sessionId);
    if (!existsSync(dir)) return;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return;
    }
    if (files.length === 0) return;
    const rows = selectReferencedHashesStmt.all(sessionId, sessionId, sessionId, sessionId, sessionId) as Array<{
      hash?: unknown;
    }>;
    const referenced = new Set<string>();
    for (const row of rows) {
      if (typeof row.hash === "string" && row.hash !== "") referenced.add(row.hash);
    }
    const unreferenced = files.filter((name) => /^[a-f0-9]{64}$/.test(name) && !referenced.has(name));
    if (unreferenced.length === 0) return;
    await Promise.allSettled(unreferenced.map((name) => rm(join(dir, name), { force: true })));
    sessionBytesCache.delete(sessionId);
  }

  async function deleteTurns(sessionId: SessionId, turnIds: readonly TurnId[], anchorId?: TurnId): Promise<TurnId[]> {
    if (turnIds.length === 0) return [];
    const removed: TurnId[] = [];
    storage.transaction(() => {
      for (const turnId of turnIds) {
        if (anchorId !== undefined) {
          restore.reanchor(sessionId, turnId, anchorId);
          const overrides = selectOverrides.all(sessionId, turnId).map(mapFileRow);
          if (overrides.length) {
            const turn = getTurnRow(sessionId, turnId);
            if (!turn) throw new Error("Cannot transfer a recovery without its original workspace");
            restore.retainOverrides(
              sessionId,
              anchorId,
              turn.cwd,
              overrides.map((row) => ({
                path: row.path,
                display: row.display,
                previousHash: row.overrideHash === OVERRIDE_ABSENT_SENTINEL ? null : row.overrideHash,
                targetHash: row.beforeHash,
              })),
              overrides.reduce((time, row) => Math.max(time, row.updatedAt), 0),
            );
          }
        }
        deleteFilesByTurnStmt.run(sessionId, turnId);
        deleteActionsByTurnStmt.run(sessionId, turnId);
        const res = deleteTurnByIdStmt.run(sessionId, turnId);
        if (Number(res.changes) > 0) removed.push(turnId);
      }
    });
    if (removed.length > 0) {
      sessionBytesCache.delete(sessionId);
      await gcUnreferencedBlobs(sessionId);
    }
    return removed;
  }

  async function deleteSession(sessionId: SessionId): Promise<void> {
    storage.transaction(() => {
      restore.deleteSession(sessionId);
      deleteFilesBySessionStmt.run(sessionId);
      deleteTurnsBySessionStmt.run(sessionId);
      deleteActionsBySessionStmt.run(sessionId);
    });
    sessionBytesCache.delete(sessionId);
    await rm(sessionDir(sessionId), { recursive: true, force: true }).catch(() => {});
  }

  async function pruneOrphanDirectories(validSessions: ReadonlySet<string>): Promise<void> {
    if (!existsSync(changesRootDir)) return;
    let entries: string[];
    try {
      entries = readdirSync(changesRootDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (validSessions.has(name)) continue;
      await rm(join(changesRootDir, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    restore,
    canFitPair,
    remainingBytes: (sessionId: SessionId) => Math.max(0, maxSessionBytes - measureSessionBytes(sessionId)),
    gcUnreferencedBlobs,
    writeBlob,
    readBlob,
    saveTurnChanges,
    getTurnChanges,
    getTurnRow,
    listSessionTurnChanges,
    getFileRows,
    getFileRow,
    recordFileStateUpdates,
    deleteTurns,
    deleteSession,
    pruneOrphanDirectories,
  };
}

export type ChangesStore = ReturnType<typeof createChangesStore>;
