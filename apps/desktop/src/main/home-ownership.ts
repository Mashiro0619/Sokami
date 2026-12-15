// A selected path alone is never authority to delete a directory. Bind a fresh home to its separate runtime.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { normalizeHomePath, runtimeDirForHome } from "./data-root.ts";

export const HOME_MARKER = ".sokami-owner.json";
export const HOME_LOCK_FILE = ".sokami.lock";
const ownedEntries = new Set([
  HOME_MARKER,
  HOME_LOCK_FILE,
  "headless-master.salt",
  "data",
  "logs",
  "plugins",
  "credentials",
  "window-state.json",
  "profile.patch.json",
]);
const ownerSchema = z.strictObject({
  schema: z.literal(1),
  id: z.uuid(),
  root: z.string().min(1),
  exclusive: z.boolean(),
});
type Owner = z.output<typeof ownerSchema>;

function readOwner(directory: string): Owner | undefined {
  const marker = join(directory, HOME_MARKER);
  if (!existsSync(marker)) return undefined;
  const stat = lstatSync(marker);
  if (!stat.isFile() || stat.size > 8192) return undefined;
  try {
    return ownerSchema.safeParse(JSON.parse(readFileSync(marker, "utf8"))).data;
  } catch {
    return undefined;
  }
}

export function verifiedHome(root: string, electron: string): Owner | undefined {
  const owner = readOwner(root);
  const local = readOwner(electron);
  if (!owner || !local || owner.id !== local.id || owner.root !== local.root || owner.exclusive !== local.exclusive)
    return undefined;
  const key = normalizeHomePath(root);
  if (
    owner.root !== key ||
    key !== normalizeHomePath(realpathSync.native(root)) ||
    normalizeHomePath(electron) !== normalizeHomePath(runtimeDirForHome(dirname(electron), root))
  )
    return undefined;
  return owner;
}

export function removableHome(root: string, electron: string): Owner | undefined {
  const owner = verifiedHome(root, electron);
  if (!owner?.exclusive || !readdirSync(root).every((name) => ownedEntries.has(name))) return undefined;
  return owner;
}

/** Register existing homes conservatively. A legacy home may contain unrelated data even when its DB is valid. */
export function registerHome(root: string, electron: string, createdByMigration = false): Owner | undefined {
  const marker = join(root, HOME_MARKER);
  if (existsSync(marker)) return verifiedHome(root, electron);
  const exclusive = createdByMigration || readdirSync(root).every((name) => name === HOME_LOCK_FILE);
  if (!exclusive && !isSokamiDatabase(root)) return undefined;
  const owner = { schema: 1, id: randomUUID(), root: normalizeHomePath(root), exclusive } as const;
  const text = JSON.stringify(owner);
  mkdirSync(electron, { recursive: true });
  const runtimeMarker = join(electron, HOME_MARKER);
  if (existsSync(runtimeMarker)) return undefined;
  writeFileSync(runtimeMarker, text, { flag: "wx", mode: 0o600 });
  try {
    writeFileSync(marker, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (readOwner(electron)?.id === owner.id) unlinkSync(runtimeMarker);
    throw error;
  }
  return owner;
}

const TRANSFER_KEY = "home_transfer_id";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;

/** Only the checked staging copy is opened for writing, while both Hosts are stopped. */
export function stampStagedDatabase(staging: string, transferId: string): void {
  const db = new DatabaseSync(join(staging, "data", "sokami.db"), {
    allowExtension: false,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });
  try {
    db.prepare(
      "INSERT INTO storage_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(TRANSFER_KEY, transferId);
  } finally {
    db.close();
  }
}

export function isSokamiDatabase(root: string, verify = false, transferId?: string): boolean {
  const folder = join(root, "data");
  const file = join(folder, "sokami.db");
  try {
    if (!lstatSync(folder).isDirectory() || !lstatSync(file).isFile()) return false;
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: SQLITE_BUSY_TIMEOUT_MS });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='storage_migration'").get())
        return false;
      if (
        transferId !== undefined &&
        db.prepare("SELECT value FROM storage_meta WHERE key=?").get(TRANSFER_KEY)?.value !== transferId
      )
        return false;
      return !verify || db.prepare("PRAGMA quick_check(1)").get()?.quick_check === "ok";
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}
