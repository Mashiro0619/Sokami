// Persistent registry (`registry.json`), compatibility exemptions (`compatibility.json`), compiled asset whitelist
// (`.compiled/routes.json`), Windows locked-file deferred sweep, safe directory copy, and full data wipe on uninstall.

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { atomicWriteUtf8Sync, isWithinPath } from "@sokami/text-io";
import { z } from "zod";
import { PLUGIN_ID_RE } from "./manifest.ts";
import { PLUGIN_PERMISSIONS, PluginErrorCode, type PluginPermission, type PluginSource } from "./protocol.ts";

/** Maximum file count allowed when copying a local plugin directory (excluding `node_modules`). */
export const MAX_LOCAL_PLUGIN_FILES = 5_000;
/** Maximum total bytes allowed when copying a local plugin directory (250 MiB). */
export const MAX_LOCAL_PLUGIN_BYTES = 250 * 1024 * 1024;

const permissionSchema = z.enum(PLUGIN_PERMISSIONS);

const sourceSchema: z.ZodType<PluginSource> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), path: z.string().min(1) }),
  z.strictObject({ kind: z.literal("link"), path: z.string().min(1) }),
  z.strictObject({ kind: z.literal("archive"), path: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("git"),
    url: z.string().min(1),
    ref: z.string().min(1).exactOptional(),
    commit: z.string().regex(/^[0-9a-f]{40}$/i, "expected 40-char git commit sha"),
    subdir: z.string().min(1).exactOptional(),
  }),
  z.strictObject({ kind: z.literal("bundled"), bundledId: z.string().min(1) }),
]);

/** Persisted record of one installed external plugin in `<root>/plugins/registry.json`. */
export interface StoredPluginRecord {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly permissions: readonly PluginPermission[];
  readonly platforms?: readonly string[];
  readonly enginesSokami?: string;
  readonly source: PluginSource;
  /** Managed install directory (`installed/<id>`) or the linked target directory for `kind: "link"`. */
  readonly installDir: string;
  readonly enabled: boolean;
  readonly hasHost: boolean;
  readonly hasDesktop: boolean;
  readonly hasNativeAddon: boolean;
  readonly pendingBuilds: readonly string[];
  readonly approvedBuilds: readonly string[];
  readonly previousVersion?: string;
  readonly previousDir?: string;
  readonly pendingUninstall?: boolean;
  readonly pendingDeleteData?: boolean;
  readonly installedAt: string;
  readonly updatedAt: string;
}

const storedPluginSchema: z.ZodType<StoredPluginRecord> = z.strictObject({
  id: z.string().regex(PLUGIN_ID_RE),
  displayName: z.string().min(1),
  version: z.string().min(1),
  description: z.string().exactOptional(),
  author: z.string().exactOptional(),
  homepage: z.string().exactOptional(),
  permissions: z.array(permissionSchema),
  platforms: z.array(z.string()).exactOptional(),
  enginesSokami: z.string().exactOptional(),
  source: sourceSchema,
  installDir: z.string().min(1),
  enabled: z.boolean(),
  hasHost: z.boolean(),
  hasDesktop: z.boolean(),
  hasNativeAddon: z.boolean(),
  pendingBuilds: z.array(z.string()),
  approvedBuilds: z.array(z.string()),
  previousVersion: z.string().exactOptional(),
  previousDir: z.string().exactOptional(),
  pendingUninstall: z.boolean().exactOptional(),
  pendingDeleteData: z.boolean().exactOptional(),
  installedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

const registryFileSchema = z.strictObject({
  version: z.literal(1),
  plugins: z.array(storedPluginSchema),
});

export interface CompatibilityExemption {
  readonly pluginVersion: string;
  readonly appVersion: string;
  readonly platform?: string;
  readonly enginesSokami?: string;
  readonly acceptedAt: string;
}

const compatibilityFileSchema = z.strictObject({
  version: z.literal(1),
  exemptions: z.record(
    z.string(),
    z.strictObject({
      pluginVersion: z.string().min(1),
      appVersion: z.string().min(1),
      platform: z.string().min(1).exactOptional(),
      enginesSokami: z.string().exactOptional(),
      acceptedAt: z.string().min(1),
    }),
  ),
});

export function registryPath(pluginsDir: string): string {
  return join(pluginsDir, "registry.json");
}

export function compatibilityPath(pluginsDir: string): string {
  return join(pluginsDir, "compatibility.json");
}

export function routesPath(pluginsDir: string): string {
  return join(pluginsDir, ".compiled", "routes.json");
}

export function installedDirFor(pluginsDir: string, id: string): string {
  return join(pluginsDir, "installed", id);
}

export function backupDirFor(pluginsDir: string, id: string): string {
  return join(pluginsDir, ".backups", id);
}

export function stagingRoot(pluginsDir: string): string {
  return join(pluginsDir, ".staging");
}

export function trashRoot(pluginsDir: string): string {
  return join(pluginsDir, ".trash");
}

function backupCorruptRegistry(path: string, warn?: (msg: string, fields: Record<string, unknown>) => void): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    copyFileSync(path, backup);
    warn?.("backed up corrupt plugins registry.json", { path, backup });
  } catch (error) {
    warn?.("failed to back up corrupt plugins registry.json", { path, error });
  }
}

/**
 * Reads `registry.json`, validating each plugin record independently so one malformed entry never wipes
 * other installed plugins or pending deferred uninstalls. Corrupt files are copied to `registry.json.corrupt-<ts>`.
 */
export function readRegistry(
  pluginsDir: string,
  warn?: (msg: string, fields: Record<string, unknown>) => void,
): StoredPluginRecord[] {
  const path = registryPath(pluginsDir);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const full = registryFileSchema.safeParse(raw);
    if (full.success) return full.data.plugins;

    backupCorruptRegistry(path, warn);
    if (
      typeof raw === "object" &&
      raw !== null &&
      (raw as { version?: unknown }).version === 1 &&
      Array.isArray((raw as { plugins?: unknown }).plugins)
    ) {
      const recovered: StoredPluginRecord[] = [];
      const rawList = (raw as { plugins: unknown[] }).plugins;
      for (let i = 0; i < rawList.length; i += 1) {
        const entry = storedPluginSchema.safeParse(rawList[i]);
        if (entry.success) {
          recovered.push(entry.data);
        } else {
          warn?.("quarantined invalid plugin record in registry.json", {
            index: i,
            issues: entry.error.issues.map((iss) => `${iss.path.join(".")}: ${iss.message}`),
          });
        }
      }
      return recovered;
    }

    warn?.("plugins registry.json invalid; backed up and treating as empty", {
      path,
      issues: full.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    });
    return [];
  } catch (error) {
    backupCorruptRegistry(path, warn);
    warn?.("failed to read plugins registry.json; backed up and treating as empty", { path, error });
    return [];
  }
}

/** Atomically persists `registry.json`. */
export function writeRegistry(pluginsDir: string, plugins: readonly StoredPluginRecord[]): void {
  mkdirSync(pluginsDir, { recursive: true });
  atomicWriteUtf8Sync(registryPath(pluginsDir), `${JSON.stringify({ version: 1, plugins }, null, 2)}\n`);
}

/** Reads `compatibility.json`. Missing or corrupted file degrades cleanly to an empty exemption map. */
export function readCompatibilityExemptions(pluginsDir: string): Record<string, CompatibilityExemption> {
  const path = compatibilityPath(pluginsDir);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const parsed = compatibilityFileSchema.safeParse(raw);
    return parsed.success ? { ...parsed.data.exemptions } : {};
  } catch {
    return {};
  }
}

/** Atomically writes `compatibility.json`. */
export function writeCompatibilityExemptions(
  pluginsDir: string,
  exemptions: Readonly<Record<string, CompatibilityExemption>>,
): void {
  mkdirSync(pluginsDir, { recursive: true });
  atomicWriteUtf8Sync(compatibilityPath(pluginsDir), `${JSON.stringify({ version: 1, exemptions }, null, 2)}\n`);
}

/** Checks whether `id` has an exact exemption matching pluginVersion, appVersion, platform, and engines.sokami. */
export function isCompatibilityExempt(
  exemptions: Readonly<Record<string, CompatibilityExemption>>,
  id: string,
  pluginVersion: string,
  appVersion: string,
  extra?: { readonly platform?: string; readonly enginesSokami?: string },
): boolean {
  if (!Object.hasOwn(exemptions, id)) return false;
  const entry = exemptions[id];
  if (entry === undefined) return false;
  if (entry.pluginVersion !== pluginVersion || entry.appVersion !== appVersion) return false;
  const currentPlatform = extra?.platform ?? process.platform;
  if (entry.platform !== undefined && entry.platform !== currentPlatform) return false;
  const currentEngines = extra?.enginesSokami ?? "";
  if (entry.enginesSokami !== undefined && entry.enginesSokami !== currentEngines) return false;
  return true;
}

export interface DesktopAssetRouteEntry {
  readonly candidateRev?: number;
  readonly activeRev?: number;
  readonly assetsRoot?: string;
}

/** Atomically writes `.compiled/routes.json` mapping enabled desktop plugins to active revision & verified `assetsRoot`. */
export function writeDesktopAssetRoutes(
  pluginsDir: string,
  routes: Readonly<Record<string, DesktopAssetRouteEntry>>,
): void {
  const target = routesPath(pluginsDir);
  mkdirSync(dirname(target), { recursive: true });
  atomicWriteUtf8Sync(target, `${JSON.stringify(routes, null, 2)}\n`);
}

/**
 * Recursively removes `dir`, moving it into `.trash/` if Windows rejects direct deletion due to a loaded `.node` DLL.
 * Returns `true` when deleted immediately or moved safely into `.trash/`, `false` if locked in place.
 */
export function removeOrTrashDir(pluginsDir: string, dir: string, label: string): boolean {
  if (!existsSync(dir)) return true;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
    return true;
  } catch {
    // Attempt atomic move to `.trash/` so a locked DLL doesn't block installing a clean copy.
    try {
      const trash = trashRoot(pluginsDir);
      mkdirSync(trash, { recursive: true });
      const dst = join(trash, `${label}-${Date.now()}`);
      renameSync(dir, dst);
      return true;
    } catch {
      return false;
    }
  }
}

/** Best-effort sweep of `.staging/` leftovers and `.trash/` directories from earlier Windows-locked uninstalls. */
export function sweepTransientPluginDirs(pluginsDir: string): void {
  for (const root of [trashRoot(pluginsDir), stagingRoot(pluginsDir)]) {
    if (!existsSync(root)) continue;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        rmSync(join(root, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      } catch {
        // Still locked; try again next boot.
      }
    }
  }
}

/**
 * Copies a plugin source tree from `srcDir` into a fresh `dstDir`, refusing symlinks and enforcing strict bounds.
 * Skips `.git`, `node_modules` (by default), and `.sokami-types`.
 */
export function copyPluginTreeSafe(
  srcDir: string,
  dstDir: string,
  options?: {
    readonly skipNodeModules?: boolean;
    readonly maxFiles?: number;
    readonly maxBytes?: number;
    readonly forbidBinaries?: boolean;
    readonly allowInternalSymlinks?: boolean;
  },
): { readonly fileCount: number; readonly totalBytes: number } {
  const skipNodeModules = options?.skipNodeModules ?? true;
  const maxFiles = options?.maxFiles ?? MAX_LOCAL_PLUGIN_FILES;
  const maxBytes = options?.maxBytes ?? MAX_LOCAL_PLUGIN_BYTES;
  const forbidBinaries = options?.forbidBinaries ?? false;
  const allowInternalSymlinks = options?.allowInternalSymlinks === true;
  const srcReal = realpathSync.native(resolve(srcDir));
  mkdirSync(dstDir, { recursive: true });
  const dstReal = realpathSync.native(resolve(dstDir));

  let fileCount = 0;
  let totalBytes = 0;
  const skipDirs = new Set([".git", ".sokami-types", ...(skipNodeModules ? ["node_modules"] : [])]);
  const binaryExts = new Set([".node", ".dll", ".exe", ".so", ".dylib"]);

  const walk = (curSrc: string, curDst: string): void => {
    for (const name of readdirSync(curSrc)) {
      if (skipDirs.has(name.toLowerCase())) continue;
      if (name.toLowerCase() === ".ds_store" || name.startsWith("._")) continue;
      const from = join(curSrc, name);
      const to = join(curDst, name);
      const lst = lstatSync(from);
      let isDir = lst.isDirectory();
      let isFile = lst.isFile();
      if (lst.isSymbolicLink()) {
        if (!allowInternalSymlinks) {
          throw new SokamiError(PluginErrorCode.invalidSource, `refusing to copy symbolic link "${from}"`);
        }
        let targetReal: string;
        try {
          targetReal = realpathSync.native(from);
        } catch {
          continue;
        }
        if (!isWithinPath(targetReal, srcReal)) {
          throw new SokamiError(PluginErrorCode.invalidSource, `refusing to copy escaping symbolic link "${from}"`);
        }
        const targetStat = statSync(targetReal);
        isDir = targetStat.isDirectory();
        isFile = targetStat.isFile();
      }
      if (!isWithinPath(to, dstReal, { strict: true })) {
        throw new SokamiError(PluginErrorCode.invalidSource, `copy destination escaped target root: "${to}"`);
      }
      if (isDir) {
        mkdirSync(to, { recursive: true });
        walk(from, to);
        continue;
      }
      if (!isFile) continue;
      if (forbidBinaries) {
        const dot = name.lastIndexOf(".");
        const ext = dot === -1 ? "" : name.slice(dot).toLowerCase();
        if (binaryExts.has(ext)) {
          throw new SokamiError(
            PluginErrorCode.unsafeBinary,
            `plugin directory contains pre-bundled native binary "${name}", which is not allowed`,
          );
        }
      }
      fileCount += 1;
      if (fileCount > maxFiles) {
        throw new SokamiError(PluginErrorCode.invalidSource, `plugin exceeds maximum file count (${maxFiles})`);
      }
      totalBytes += statSync(from).size;
      if (totalBytes > maxBytes) {
        throw new SokamiError(PluginErrorCode.invalidSource, `plugin exceeds maximum size (${maxBytes} bytes)`);
      }
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  };

  walk(srcReal, dstReal);
  return { fileCount, totalBytes };
}

/** Coordinates full data wipe when uninstalling a plugin with `deleteData: true`. */
export interface PluginDataPurgeDeps {
  purgeStorage(pluginId: string): { readonly droppedObjects: number; readonly removedMigration: boolean };
  deleteSettingsByPrefix(prefix: string): number;
  purgeCredentialsOwner(owner: string): Promise<void>;
}

/** Deletes all SQLite tables (`ext_<safeId>__*`), migration entry, settings (`ext.<id>.*` & `view.ext.<id>.*`), and credentials (`ext.<id>`). */
export async function purgeExternalPluginData(pluginId: string, deps: PluginDataPurgeDeps): Promise<void> {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`invalid plugin id for purge: "${pluginId}"`);
  }
  deps.purgeStorage(pluginId);
  deps.deleteSettingsByPrefix(`ext.${pluginId}.`);
  deps.deleteSettingsByPrefix(`view.ext.${pluginId}.`);
  await deps.purgeCredentialsOwner(`ext.${pluginId}`);
}
