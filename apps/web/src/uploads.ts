import type { UploadLimits } from "@sokami/host-resources/protocol";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import type { createWebDrafts, DraftKey } from "./drafts.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";
import { browserUploadStore, type StoredUpload, type UploadStore } from "./upload-store.ts";

type Peer = Pick<SokamiRemoteClient, "request">;
type Problem = "upload.invalid" | "upload.limit" | "upload.failed";
interface Transfer {
  id: number;
  key: DraftKey;
  file: File;
  uploaded: number;
  problem?: Problem;
}

function checkFile(file: File, limits: UploadLimits, existing: { sizeBytes: number }[]): Problem | undefined {
  if (
    !limits.mimeTypes.includes(file.type.toLowerCase()) ||
    file.name.length > limits.filenameMaxLength ||
    file.size === 0
  )
    return "upload.invalid";
  if (
    file.size > limits.maxBytes ||
    existing.length >= limits.maxFiles ||
    existing.reduce((total, item) => total + item.sizeBytes, file.size) > limits.maxTotalBytes
  )
    return "upload.limit";
  return undefined;
}

async function upload(
  peer: Peer,
  file: File,
  limits: UploadLimits,
  signal: AbortSignal,
  progress: (next: number) => void,
): Promise<UserAttachment> {
  const { chunkBytes } = limits;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > 1024 * 1024)
    throw new Error("Invalid chunk size");
  const { uploadId } = await peer.request(
    "resource/beginUpload",
    {
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    },
    signal,
  );
  try {
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      signal.throwIfAborted();
      const end = Math.min(offset + chunkBytes, file.size);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      let binary = "";
      for (let start = 0; start < bytes.length; start += 8192) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
      }
      const { nextOffset, resource } = await peer.request(
        "resource/uploadChunk",
        {
          uploadId,
          offset,
          dataBase64: btoa(binary),
        },
        signal,
      );
      if (nextOffset !== end || Boolean(resource) !== (end === file.size))
        throw new Error("Invalid upload acknowledgement");
      progress(end);
      if (resource) {
        if (!resource.id || resource.sizeBytes !== file.size || (resource.kind !== "file" && resource.kind !== "image"))
          throw new Error("Invalid attachment reference");
        return {
          resourceId: resource.id,
          kind: resource.kind,
          filename: resource.filename,
          mimeType: resource.mimeType,
          sizeBytes: resource.sizeBytes,
          width: resource.width,
          height: resource.height,
        };
      }
    }
    throw new Error("Missing final upload acknowledgement");
  } catch (error) {
    // A lost connection releases its own slots. Cleanup must not obscure the original upload failure.
    await peer.request("resource/cancelUpload", { uploadId }, AbortSignal.timeout(1500)).catch(() => {});
    throw error;
  }
}

/** A pending file belongs to its original draft. Only a complete resource can enter the synced draft. */
export function createWebUploads(
  drafts: ReturnType<typeof createWebDrafts>,
  store: UploadStore | null = browserUploadStore(drafts.origin),
) {
  let peer: Peer | null = null;
  let nextId = 0;
  let rows: Transfer[] = [];
  const listeners = new Set<() => void>();
  const jobs = new Map<number, AbortController>();
  const backups = new Map<number, StoredUpload>();
  const expiry = new Map<number, ReturnType<typeof setTimeout>>();
  let restoring: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  let queue = Promise.resolve();
  let policy: Promise<UploadLimits> | undefined;
  function publish(updated: Transfer[]) {
    rows = updated;
    for (const listener of listeners) listener();
  }
  function cancel(id: number) {
    jobs.get(id)?.abort();
    jobs.delete(id);
    discard(id);
    publish(rows.filter((item) => item.id !== id));
  }
  function discard(id: number) {
    const entry = backups.get(id);
    if (!entry) return;
    clearTimeout(expiry.get(id));
    expiry.delete(id);
    backups.delete(id);
    void store?.remove(entry.id).catch(drafts.warn);
  }
  function reconcile() {
    for (const [id, entry] of backups) {
      const staged = entry.staged;
      if (!staged) continue;
      const draft = drafts.read(entry.key);
      const referenced = draft.attachments.some((a) => a.resourceId === staged.id);
      if (!referenced || (!entry.key.startsWith("new:") && !draft.dirty && draft.revision !== null)) discard(id);
    }
  }
  function watchTemporaryReference(id: number, entry: StoredUpload) {
    const staged = entry.staged;
    if (!entry.key.startsWith("new:") || !staged || !store) return;
    // Unclaimed Host resources are eligible for collection after one day. Keep the device file.
    const remaining = staged.at + 24 * 60 * 60 * 1000 - Date.now();
    const timer = setTimeout(
      () => {
        expiry.delete(id);
        if (backups.get(id) !== entry) return;
        const { id: storedId, key, file } = entry;
        const pending = { id: storedId, key, file };
        backups.set(id, pending);
        publish([...rows, { id, key, file, uploaded: 0, problem: "upload.failed" }]);
        drafts.removeAttachment(key, staged.id);
        void store.put(pending).catch(drafts.warn);
      },
      Math.max(0, remaining),
    );
    expiry.set(id, timer);
  }
  async function restore() {
    if (!store) return;
    const saved = await store.list();
    for (const entry of saved) {
      const id = ++nextId;
      const { key, file, staged } = entry;
      const draft = drafts.read(key);
      if (staged && draft.attachments.some((a) => a.resourceId === staged.id)) {
        backups.set(id, entry);
      } else {
        // A missing manifest or an interrupted upload is recoverable without automatically resending it.
        backups.set(id, { id: entry.id, key, file });
        publish([...rows, { id, key, file, uploaded: 0, problem: "upload.failed" }]);
      }
    }
    reconcile();
  }
  function start(id: number, key: DraftKey, file: File) {
    const job = new AbortController();
    const { signal } = job;
    jobs.set(id, job);
    const row = { id, key, file, uploaded: 0 };
    const backup = backups.get(id) ?? { id: crypto.getRandomValues(new Uint32Array(4)).join("-"), key, file };
    backups.set(id, backup);
    const update = (value: Transfer) => {
      if (jobs.get(id) === job) publish(rows.map((item) => (item.id === id ? value : item)));
    };
    if (rows.some((item) => item.id === id)) update(row);
    else publish([...rows, row]);
    // Persist every accepted selection while earlier files are still uploading. Reserve only this draft's capacity.
    const client = peer;
    const prepared = (async () => {
      if (!client) return null;
      policy ??= client.request("resource/uploadLimits", {}).catch((error) => {
        if (client === peer) policy = undefined;
        throw error;
      });
      const limits = await policy;
      if (signal.aborted) return null;
      const reserved = rows
        .slice(
          0,
          rows.findIndex((item) => item.id === id),
        )
        .filter((item) => item.key === key && !item.problem)
        .map((item) => ({ sizeBytes: item.file.size }));
      const problem = checkFile(file, limits, [...drafts.read(key).attachments, ...reserved]);
      if (!problem) await store?.put(backup).catch(drafts.warn);
      return { limits, problem };
    })().catch(() => null);
    queue = queue.then(async () => {
      try {
        const result = await prepared;
        if (!client || !result || signal.aborted) throw new Error("Disconnected");
        const { limits } = result;
        const problem = result.problem ?? checkFile(file, limits, drafts.read(key).attachments);
        if (problem) return update({ ...row, problem });
        const attachment = await upload(client, file, limits, signal, (uploaded) => update({ ...row, uploaded }));
        if (signal.aborted || jobs.get(id) !== job || client !== peer) return;
        const latest = drafts.read(key);
        const changed = checkFile(file, limits, latest.attachments);
        if (changed || latest.conflict) return update({ ...row, problem: changed ?? "upload.failed" });
        const staged = { ...backup, staged: { id: attachment.resourceId, at: Date.now() } };
        await store?.put(staged).catch(drafts.warn);
        if (signal.aborted || jobs.get(id) !== job || client !== peer) return;
        backups.set(id, staged);
        watchTemporaryReference(id, staged);
        drafts.attach(key, attachment);
        publish(rows.filter((item) => item.id !== id));
      } catch {
        update({ ...row, problem: "upload.failed" });
      } finally {
        if (jobs.get(id) === job) jobs.delete(id);
      }
    });
    return queue;
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => rows,
    connect(next: Peer | null) {
      if (peer === next) return;
      peer = next;
      policy = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
      for (const timer of expiry.values()) clearTimeout(timer);
      expiry.clear();
      for (const job of jobs.values()) job.abort();
      jobs.clear();
      if (rows.length) publish(rows.map((item) => ({ ...item, problem: item.problem ?? "upload.failed" })));
      if (next) {
        unsubscribe = drafts.subscribe(reconcile);
        restoring ??= restore().catch(drafts.warn);
        return restoring.then(() => {
          if (peer !== next) return;
          reconcile();
          for (const [id, entry] of backups) if (!expiry.has(id)) watchTemporaryReference(id, entry);
        });
      }
    },
    add(key: DraftKey, files: readonly File[]) {
      return Promise.all(files.map((file) => start(++nextId, key, file)));
    },
    retry(id: number) {
      const row = rows.find((item) => item.id === id);
      if (row?.problem) return start(id, row.key, row.file);
    },
    cancel,
    remove(key: DraftKey) {
      for (const row of rows) if (row.key === key) cancel(row.id);
      for (const [id, entry] of backups) if (entry.key === key) discard(id);
    },
  };
}
