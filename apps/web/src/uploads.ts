import type { UploadLimits } from "@sokami/host-resources/protocol";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import type { createWebDrafts, DraftKey } from "./drafts.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";

type Peer = Pick<SokamiRemoteClient, "request">;
type Problem = "upload.invalid" | "upload.limit" | "upload.failed";
interface Transfer {
  id: number;
  key: DraftKey;
  file: File;
  uploaded: number;
  problem?: Problem;
}

function checkFile(file: File, limits: UploadLimits, existing: UserAttachment[]): Problem | undefined {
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
export function createWebUploads(drafts: ReturnType<typeof createWebDrafts>) {
  let peer: Peer | null = null;
  let nextId = 0;
  let rows: Transfer[] = [];
  const listeners = new Set<() => void>();
  const jobs = new Map<number, AbortController>();
  let queue = Promise.resolve();
  function publish(updated: Transfer[]) {
    rows = updated;
    for (const listener of listeners) listener();
  }
  function cancel(id: number) {
    jobs.get(id)?.abort();
    jobs.delete(id);
    publish(rows.filter((item) => item.id !== id));
  }
  function start(id: number, key: DraftKey, file: File) {
    const job = new AbortController();
    const { signal } = job;
    jobs.set(id, job);
    const row = { id, key, file, uploaded: 0 };
    const update = (value: Transfer) => {
      if (jobs.get(id) === job) publish(rows.map((item) => (item.id === id ? value : item)));
    };
    if (rows.some((item) => item.id === id)) update(row);
    else publish([...rows, row]);
    queue = queue.then(async () => {
      const client = peer;
      try {
        if (!client || signal.aborted) throw new Error("Disconnected");
        const limits = await client.request("resource/uploadLimits", {}, signal);
        const problem = checkFile(file, limits, drafts.read(key).attachments);
        if (problem) return update({ ...row, problem });
        const attachment = await upload(client, file, limits, signal, (uploaded) => update({ ...row, uploaded }));
        if (signal.aborted || jobs.get(id) !== job || client !== peer) return;
        const latest = drafts.read(key);
        const changed = checkFile(file, limits, latest.attachments);
        if (changed || latest.conflict) return update({ ...row, problem: changed ?? "upload.failed" });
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
      for (const job of jobs.values()) job.abort();
      jobs.clear();
      if (rows.length) publish(rows.map((item) => ({ ...item, problem: item.problem ?? "upload.failed" })));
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
    },
  };
}
