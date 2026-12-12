import { randomBytes } from "node:crypto";
import type { GitDiffEntry } from "./git-snapshot.ts";

type Side = "before" | "after";
type Run = (args: string[], stdin: string) => Promise<Buffer | null>;
interface BlobRequest {
  oid: string;
  path: string;
  size: number;
}

/** Git reports the raw object size even when --filters changes the byte count.
 * Use a fresh, unguessable header delimiter for each batch, and check every
 * reported OID and path. A collision or a truncated frame rejects the batch. */
function decodeFiltered(data: Buffer, requests: readonly BlobRequest[], prefix: string) {
  const frames: Buffer[] = [];
  const boundary = Buffer.from(`\0${prefix}`);
  let offset = 0;
  for (const [index, row] of requests.entries()) {
    const header = Buffer.from(`${prefix + row.oid} ${row.path}\0`);
    if (!data.subarray(offset, offset + header.length).equals(header)) return null;
    offset += header.length;
    const next = data.indexOf(boundary, offset);
    if ((index === requests.length - 1) !== next < 0) return null;
    const end = next < 0 ? data.length - 1 : next;
    if (end < offset || data[end] !== 0) return null;
    frames.push(data.subarray(offset, end));
    offset = end + 1;
  }
  return offset === data.length ? frames : null;
}

function decodeRaw(data: Buffer, requests: readonly BlobRequest[]) {
  const frames: Buffer[] = [];
  let offset = 0;
  for (const { oid, size } of requests) {
    const header = Buffer.from(`${oid} blob ${size}\n`);
    if (!data.subarray(offset, offset + header.length).equals(header)) return null;
    offset += header.length;
    if (data[offset + size] !== 10) return null;
    frames.push(data.subarray(offset, offset + size));
    offset += size + 1;
  }
  return offset === data.length ? frames : null;
}

async function readSizes(entries: readonly GitDiffEntry[], run: Run) {
  const hashes = new Set<string>();
  for (const entry of entries) {
    if (entry.beforeOid) hashes.add(entry.beforeOid);
    if (entry.afterOid) hashes.add(entry.afterOid);
  }
  const sizes = new Map<string, number>();
  const list = [...hashes];
  for (let i = 0; i < list.length; i += 1024) {
    const group = list.slice(i, i + 1024);
    const stdout = await run(["cat-file", "--batch-command", "--buffer"], group.map((oid) => `info ${oid}\n`).join(""));
    if (!stdout) continue;
    const lines = stdout.toString("ascii").split("\n");
    for (const [index, oid] of group.entries()) {
      const [name, kind, bytes] = lines[index]?.split(" ") ?? [];
      const size = Number(bytes);
      if (name === oid && kind === "blob" && Number.isSafeInteger(size) && size >= 0) sizes.set(oid, size);
    }
  }
  return sizes;
}

interface ReadOptions {
  entries: readonly GitDiffEntry[];
  limit: number;
  budget: () => number;
  run: Run;
  filtered: (side: Side, args: string[], stdin: string) => Promise<Buffer | null>;
  needsCheckout: (side: Side, path: string, oid: string) => boolean;
  unavailable: (side: Side, path: string) => boolean;
}

/** A bounded read-ahead window per side. The caller consumes entries in diff order
 * and persists each file before requesting the next one. */
export async function createGitObjectReader(options: ReadOptions) {
  const { entries, limit, run } = options;
  const sizes = await readSizes(entries, run);
  const positions = new Map(entries.map((entry, index) => [entry.relPath, index]));
  const windows = { before: new Map<string, Buffer | null>(), after: new Map<string, Buffer | null>() };

  async function loadWindow(index: number, side: Side) {
    const window = windows[side];
    window.clear();
    const raw: BlobRequest[] = [];
    const filtered: BlobRequest[] = [];
    let bytes = 0;
    const budget = options.budget();
    for (let pos = index; pos < Math.min(entries.length, index + 512); pos++) {
      const entry = entries[pos];
      if (!entry) break;
      const oid = side === "before" ? entry.beforeOid : entry.afterOid;
      if (!oid) continue;
      const size = sizes.get(oid);
      const path = entry.relPath;
      if (size === undefined || size > limit || options.unavailable(side, path)) continue;
      if (bytes + size > budget || (bytes > 0 && bytes + size > 4 * 1024 * 1024)) break;
      const checkout = options.needsCheckout(side, path, oid);
      if (checkout && /^\s/.test(path)) {
        // %(rest) strips leading whitespace. Use a literal --path for these uncommon filenames.
        if (pos > index) break;
        window.set(path, await options.filtered(side, ["cat-file", "--filters", `--path=${path}`, oid], ""));
        break;
      }
      (checkout ? filtered : raw).push({ oid, path, size });
      bytes += size;
      // The after side is only requested when reading actual disk bytes failed.
      if (side === "after") break;
    }
    if (raw.length) {
      const data = await run(
        ["cat-file", "--batch-command", "--buffer"],
        raw.map((row) => `contents ${row.oid}\n`).join(""),
      );
      const frames = data && decodeRaw(data, raw);
      for (const [i, row] of raw.entries()) window.set(row.path, frames?.[i] ?? null);
    }
    if (filtered.length) {
      // Git's --batch-command does not parse a path following a contents command.
      const prefix = `${randomBytes(16).toString("hex")}:`;
      const data = await options.filtered(
        side,
        ["cat-file", "--filters", `--batch=${prefix}%(objectname) %(rest)`, "-Z"],
        filtered.map((row) => `${row.oid} ${row.path}\0`).join(""),
      );
      const frames = data && decodeFiltered(data, filtered, prefix);
      for (const [i, row] of filtered.entries()) window.set(row.path, frames?.[i] ?? null);
    }
  }

  return {
    readBlobSize: async (oid: string) => sizes.get(oid) ?? null,
    async readWorktreeBlob(oid: string, path: string, side: Side = "before") {
      const pos = positions.get(path);
      if (pos === undefined || !sizes.has(oid)) return null;
      const entry = entries[pos];
      if (!entry || oid !== (side === "before" ? entry.beforeOid : entry.afterOid)) return null;
      const window = windows[side];
      if (!window.has(path)) await loadWindow(pos, side);
      return window.get(path) ?? null;
    },
  };
}
