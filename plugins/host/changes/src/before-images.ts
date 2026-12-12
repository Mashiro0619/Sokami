import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@sokami/text-io";

export type BeforeImage = Uint8Array | { readonly offset: number; readonly byteLength: number; readonly hash: string };

const MEMORY_LIMIT = 4 * 1024 * 1024;

async function readRange(fd: FileHandle, size: number, start: number) {
  const bytes = Buffer.allocUnsafe(size);
  for (let n = 0; n < size; ) {
    const { bytesRead } = await fd.read(bytes, n, size - n, start + n);
    if (!bytesRead) throw new Error("Truncated file capture");
    n += bytesRead;
  }
  return bytes;
}

/** Never let an external append enlarge an allocation after the size check. */
export async function readSnapshotBytes(path: string, size: number) {
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const initial = await fd.stat();
    if (!initial.isFile() || initial.size !== size) throw new Error("File changed before capture");
    const bytes = await readRange(fd, size, 0);
    const latest = await fd.stat();
    if (latest.size !== size || initial.ctimeMs !== latest.ctimeMs) throw new Error("File changed during capture");
    return bytes;
  } finally {
    await fd.close();
  }
}

/** One private handle per large turn. Unlink the empty file first. Unsupported
 * filesystems fail closed without ever writing plaintext to a named file. */
async function openScratch(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `snap-input-${randomUUID()}`);
  const handle = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export class BeforeImages {
  private readonly dir: string;
  private memoryBytes = 0;
  private nextOffset = 0;
  private scratch: Promise<FileHandle> | undefined;
  private closed = false;
  constructor(dir: string) {
    this.dir = dir;
  }

  async keep(bytes: Uint8Array): Promise<BeforeImage> {
    if (this.closed) throw new Error("Turn capture is closed");
    if (this.memoryBytes + bytes.byteLength <= MEMORY_LIMIT) {
      this.memoryBytes += bytes.byteLength;
      return bytes;
    }
    this.scratch ??= openScratch(this.dir);
    const fd = await this.scratch;
    const offset = this.nextOffset;
    this.nextOffset += bytes.byteLength;
    for (let n = 0; n < bytes.byteLength; ) {
      const { bytesWritten } = await fd.write(bytes, n, bytes.byteLength - n, offset + n);
      if (!bytesWritten) throw new Error("Incomplete original file capture");
      n += bytesWritten;
    }
    return { offset, byteLength: bytes.byteLength, hash: sha256Hex(bytes) };
  }

  async read(image: BeforeImage): Promise<Uint8Array> {
    if (this.closed) throw new Error("Turn capture is closed");
    if (image instanceof Uint8Array) return image;
    const fd = await this.scratch;
    if (!fd) throw new Error("Original file capture unavailable");
    const bytes = await readRange(fd, image.byteLength, image.offset);
    if (sha256Hex(bytes) !== image.hash) throw new Error("Original file capture checksum mismatch");
    return bytes;
  }

  async close() {
    this.closed = true;
    const pending = this.scratch;
    this.scratch = undefined;
    // A failed open was already reported during capture. No descriptor was returned.
    const fd = await pending?.catch(() => undefined);
    await fd?.close();
  }
}
