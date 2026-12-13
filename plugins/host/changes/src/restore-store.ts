import { randomUUID } from "node:crypto";
import { isId, type SessionId, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import type { RestoreStatus } from "./protocol.ts";

const hash = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .nullable();
const fileRow = z.object({
  path: z.string().min(1),
  display: z.string().min(1),
  previousHash: hash,
  targetHash: hash,
});
export type RecoveryFile = z.infer<typeof fileRow>;
const recordRow = z.object({
  id: z.uuid(),
  anchorId: z.custom<TurnId>((value) => isId("trn", value)),
  state: z.enum(["applying", "available", "recovering", "interrupted"]),
  createdAt: z.number(),
  cwd: z.string().min(1),
});

/** All progress is durable. A crash after marking an attempt but before renaming is
 * resolved by comparing the two saved hashes with the current file, never by guessing. */
export function createRestoreStore(storage: Pick<StorageService, "prepare" | "transaction">) {
  const begin = storage.prepare(
    "INSERT INTO changes_restore(id,session_id,anchor_id,cwd,created_at,state) VALUES(?,?,?,?,?,'applying')",
  );
  const addFile = storage.prepare(
    "INSERT INTO changes_restore_file(restore_id,path,display,previous_hash,target_hash) VALUES(?,?,?,?,?)",
  );
  const attempt = storage.prepare("UPDATE changes_restore_file SET attempted=1 WHERE restore_id=? AND path=?");
  const update = storage.prepare("UPDATE changes_restore SET state=? WHERE id=?");
  const remove = storage.prepare("DELETE FROM changes_restore WHERE id=?");
  const removeFiles = storage.prepare("DELETE FROM changes_restore_file WHERE restore_id=?");
  const removeFile = storage.prepare("DELETE FROM changes_restore_file WHERE restore_id=? AND path=?");
  const removeUnattempted = storage.prepare("DELETE FROM changes_restore_file WHERE restore_id=? AND attempted=0");
  const selectFiles = storage.prepare(`SELECT path, display, previous_hash AS previousHash, target_hash AS targetHash
    FROM changes_restore_file WHERE restore_id=? AND attempted=1 ORDER BY rowid`);
  const select = storage.prepare(`SELECT id, anchor_id AS anchorId, created_at AS createdAt, state, cwd
    FROM changes_restore WHERE session_id=? ORDER BY rowid DESC`);
  const reanchor = storage.prepare("UPDATE changes_restore SET anchor_id=? WHERE session_id=? AND anchor_id=?");
  const removeAll = storage.prepare("DELETE FROM changes_restore WHERE session_id=?");
  const removeSessionFiles = storage.prepare(
    "DELETE FROM changes_restore_file WHERE restore_id IN (SELECT id FROM changes_restore WHERE session_id=?)",
  );
  const notStarted = storage.prepare(
    "SELECT id FROM changes_restore WHERE state='applying' AND NOT EXISTS(SELECT 1 FROM changes_restore_file WHERE restore_id=changes_restore.id AND attempted=1)",
  );
  const interrupted = storage.prepare(
    "UPDATE changes_restore SET state='interrupted' WHERE state IN ('applying','recovering')",
  );
  const records = (sessionId: SessionId) => select.all(sessionId).map((row) => recordRow.parse(row));
  const attemptedFiles = (id: string) => selectFiles.all(id).map((row) => fileRow.parse(row));
  const insert = (sessionId: SessionId, anchorId: TurnId, cwd: string, files: readonly RecoveryFile[], now: number) => {
    const id = randomUUID();
    begin.run(id, sessionId, anchorId, cwd, now);
    for (const file of files) addFile.run(id, file.path, file.display, file.previousHash, file.targetHash);
    return id;
  };
  return {
    begin(sessionId: SessionId, anchorId: TurnId, cwd: string, files: readonly RecoveryFile[], now: number) {
      return storage.transaction(() => insert(sessionId, anchorId, cwd, files, now));
    },
    /** Called in the same transaction as the changes_file updates. Undo transfers ownership
     * to override_hash, whereas redo has no next redo slot and keeps its own recovery. */
    commitAction(id: string, updates: readonly { path: string; retainBackup: boolean }[]) {
      removeUnattempted.run(id);
      const completed = new Map(updates.map((item) => [item.path, item.retainBackup]));
      let interrupted = false;
      for (const file of attemptedFiles(id)) {
        if (!completed.has(file.path)) interrupted = true;
        else if (!completed.get(file.path)) removeFile.run(id, file.path);
      }
      if (attemptedFiles(id).length > 0) update.run(interrupted ? "interrupted" : "available", id);
      else {
        removeFiles.run(id);
        remove.run(id);
      }
    },
    /** Move a pruned turn's redo-only copies to the surviving checkpoint before deleting its rows. */
    retainOverrides(sessionId: SessionId, anchorId: TurnId, cwd: string, files: RecoveryFile[], now: number) {
      const id = insert(sessionId, anchorId, cwd, files, now);
      for (const file of files) attempt.run(id, file.path);
      update.run("available", id);
    },
    discardAttempt(id: string, path: string) {
      removeFile.run(id, path);
    },
    markAttempt(id: string, path: string) {
      attempt.run(id, path);
    },
    setState(id: string, state: RestoreStatus["state"]) {
      update.run(state, id);
    },
    finish(id: string) {
      storage.transaction(() => {
        removeFiles.run(id);
        remove.run(id);
      });
    },
    read(sessionId: SessionId, id: string) {
      const record = records(sessionId).find((row) => row.id === id);
      return record === undefined ? undefined : { ...record, files: attemptedFiles(id) };
    },
    list(sessionId: SessionId): RestoreStatus[] {
      return records(sessionId).map(({ id, anchorId, state, createdAt }) => ({
        id,
        anchorId,
        state,
        createdAt,
        files: attemptedFiles(id).map((f) => f.display),
      }));
    },
    markInterrupted() {
      storage.transaction(() => {
        for (const row of notStarted.all()) {
          const id = String(row.id);
          removeFiles.run(id);
          remove.run(id);
        }
        interrupted.run();
      });
    },
    reanchor(sessionId: SessionId, oldId: TurnId, newId: TurnId) {
      reanchor.run(newId, sessionId, oldId);
    },
    deleteSession(sessionId: SessionId) {
      removeSessionFiles.run(sessionId);
      removeAll.run(sessionId);
    },
  };
}
