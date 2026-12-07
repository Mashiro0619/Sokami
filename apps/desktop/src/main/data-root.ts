// The application home directory (`~/.sokami` by default), bootstrap pointer, and separated Electron runtime paths.

import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

/** Matches Windows reserved DOS device names (with optional extension after `.`). */
export const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/**
 * Checks whether `value` is a fully-qualified local absolute path. On Windows, accepts only local drive paths
 * (`C:\...` / `C:/...`), rejecting drive-relative paths (`\foo`, `C:foo`), UNC/device paths (`\\server\share`,
 * `\\?\`, `\\.\`), and reserved DOS device segments (`CON`, `NUL`, `COM1`, `LPT1`, etc.).
 */
export function isFullAbsolutePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (value === "" || value.includes("\0")) return false;
  if (platform === "win32") {
    if (!/^[a-zA-Z]:[\\/]/.test(value)) return false;
    const rest = value.slice(3);
    for (const seg of rest.split(/[\\/]+/)) {
      if (seg === "") continue;
      const trimmed = seg.replace(/[. ]+$/u, "");
      if (trimmed !== "" && WINDOWS_RESERVED_DEVICE_RE.test(trimmed)) return false;
    }
    return true;
  }
  return isAbsolute(value);
}

/** Where the active Sokami home directory came from. */
export type HomeSource = "env" | "custom" | "default";

/** Thrown when `SOKAMI_HOME` is set to something that is not an absolute path. */
export class HomeDirNotAbsoluteError extends Error {
  override readonly name = "HomeDirNotAbsoluteError";
  readonly value: string;

  constructor(value: string) {
    super(`SOKAMI_HOME must be an absolute path: ${value}`);
    this.value = value;
  }
}

/** Thrown when `bootstrap.json` exists but cannot be read or parsed into a valid absolute home path. */
export class BootstrapInvalidError extends Error {
  override readonly name = "BootstrapInvalidError";
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string) {
    super(`bootstrap.json is invalid at ${path}: ${reason}`);
    this.path = path;
    this.reason = reason;
  }
}

/** Contents of `%LOCALAPPDATA%\Sokami\bootstrap.json`. */
export interface BootstrapData {
  readonly home: string;
  /** Previous Electron userData directory whose `Local State` should be synced once on the next startup. */
  readonly pendingLocalStateFrom?: string;
}

/** The home root and every path the main process uses or hands on. */
export interface DataPaths {
  readonly root: string;
  readonly source: HomeSource;
  /** Owned by the Host plugin `storage`. */
  readonly data: string;
  /** Owned by the Host plugin `credentials`. */
  readonly credentials: string;
  readonly logs: string;
  /** External plugins root (`<root>/plugins`). Owned by `@sokami/host-plugin-manager`. */
  readonly plugins: string;
  /** Electron's own data (`userData` and `sessionData`), separated from the business home directory. */
  readonly electron: string;
  /** Pointer file storing a GUI-selected custom home path. */
  readonly bootstrap: string;
  /** Parent directory holding per-home Electron runtime directories. */
  readonly runtimeRoot: string;
  readonly profilePatch: string;
  readonly windowState: string;
}

/** Result of resolving data paths at startup, including any one-shot `Local State` handoff. */
export interface ResolvedDataPaths {
  readonly paths: DataPaths;
  readonly pendingLocalStateFrom: string | undefined;
}

const bootstrapSchema = z.strictObject({
  home: z.string().min(1),
  pendingLocalStateFrom: z.string().min(1).exactOptional(),
});

/**
 * Normalizes a home directory path for stable hashing and containment comparisons: resolves separators, strips
 * trailing slashes (except drive/filesystem roots), and lowercases on Windows.
 */
export function normalizeHomePath(root: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(root);
  const trimmed =
    platform === "win32"
      ? /^[a-zA-Z]:\\$/.test(resolved)
        ? resolved
        : resolved.replace(/[\\/]+$/, "")
      : resolved === "/"
        ? resolved
        : resolved.replace(/\/+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** Stable 16-hex-character identifier for a home directory, used as its Electron runtime folder name. */
export function runtimeHash(root: string, platform: NodeJS.Platform = process.platform): string {
  return createHash("sha256").update(normalizeHomePath(root, platform)).digest("hex").slice(0, 16);
}

/** Returns the separated Electron `userData` / `sessionData` directory for a given home directory. */
export function runtimeDirForHome(
  runtimeRoot: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(runtimeRoot, runtimeHash(root, platform));
}

/** Resolves the per-user local application data directory (`%LOCALAPPDATA%` on Windows). */
export function resolveLocalAppData(
  env: { LOCALAPPDATA?: string | undefined },
  homeDir: string,
  appData: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA;
    if (local !== undefined && local !== "" && isFullAbsolutePath(local, platform)) return local;
    return join(homeDir, "AppData", "Local");
  }
  return appData;
}

/** Reads and validates `bootstrap.json`. Returns `null` when the file does not exist. */
export function readBootstrap(path: string): BootstrapData | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new BootstrapInvalidError(path, error instanceof Error ? error.message : String(error));
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new BootstrapInvalidError(path, error instanceof Error ? error.message : "invalid JSON");
  }
  const checked = bootstrapSchema.safeParse(parsedJson);
  if (!checked.success) {
    const first = checked.error.issues[0];
    throw new BootstrapInvalidError(path, first === undefined ? "invalid shape" : first.message);
  }
  if (!isFullAbsolutePath(checked.data.home)) {
    throw new BootstrapInvalidError(path, `home must be an absolute path: ${checked.data.home}`);
  }
  if (checked.data.pendingLocalStateFrom !== undefined && !isFullAbsolutePath(checked.data.pendingLocalStateFrom)) {
    throw new BootstrapInvalidError(
      path,
      `pendingLocalStateFrom must be an absolute path: ${checked.data.pendingLocalStateFrom}`,
    );
  }
  return checked.data;
}

/** Atomically writes `bootstrap.json` via a sibling temporary file and rename, cleaning up on error. */
export function writeBootstrap(path: string, data: BootstrapData): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Ignore cleanup failure; surface the original write/rename error.
    }
    throw error;
  }
}

export interface ResolveDataPathsOptions {
  readonly env: { SOKAMI_HOME?: string | undefined; LOCALAPPDATA?: string | undefined };
  readonly homeDir: string;
  readonly appData: string;
  /** Optional explicit override for tests. */
  readonly localAppData?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Decides the application home root with 3-level priority:
 * 1. `SOKAMI_HOME` environment variable (must be absolute; ignores `bootstrap.json`).
 * 2. `%LOCALAPPDATA%\Sokami\bootstrap.json` (when present; fails loudly if invalid).
 * 3. Default `<homeDir>/.sokami`.
 */
export function resolveDataPaths(options: ResolveDataPathsOptions): ResolvedDataPaths {
  const platform = options.platform ?? process.platform;
  const localAppData =
    options.localAppData ?? resolveLocalAppData(options.env, options.homeDir, options.appData, platform);
  const localRoot = join(localAppData, "Sokami");
  const runtimeRoot = join(localRoot, "runtime");
  const bootstrap = join(localRoot, "bootstrap.json");

  let root: string;
  let source: HomeSource;
  let pendingLocalStateFrom: string | undefined;

  const override = options.env.SOKAMI_HOME;
  if (override !== undefined && override !== "") {
    if (!isFullAbsolutePath(override, platform)) throw new HomeDirNotAbsoluteError(override);
    root = resolve(override);
    source = "env";
  } else {
    const boot = readBootstrap(bootstrap);
    if (boot !== null) {
      root = resolve(boot.home);
      source = "custom";
      pendingLocalStateFrom = boot.pendingLocalStateFrom;
    } else {
      root = join(options.homeDir, ".sokami");
      source = "default";
    }
  }

  return {
    paths: {
      root,
      source,
      data: join(root, "data"),
      credentials: join(root, "credentials"),
      logs: join(root, "logs"),
      plugins: join(root, "plugins"),
      electron: runtimeDirForHome(runtimeRoot, root, platform),
      bootstrap,
      runtimeRoot,
      profilePatch: join(root, "profile.patch.json"),
      windowState: join(root, "window-state.json"),
    },
    pendingLocalStateFrom,
  };
}

/**
 * Finalizes a pending `Local State` key handoff before Chromium initializes `userData`.
 * Electron flushes `os_crypt.encrypted_key` to `Local State` on quit, so syncing here guarantees first-run
 * migrations preserve DPAPI decryption for saved credentials.
 */
export function completePendingLocalState(paths: DataPaths, pendingFrom: string | undefined): void {
  if (pendingFrom === undefined || paths.source !== "custom") return;
  const sourceFile = join(pendingFrom, "Local State");
  if (existsSync(sourceFile)) {
    mkdirSync(paths.electron, { recursive: true });
    const targetFile = join(paths.electron, "Local State");
    const tempFile = `${targetFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      copyFileSync(sourceFile, tempFile);
      renameSync(tempFile, targetFile);
    } catch (error) {
      try {
        rmSync(tempFile, { force: true });
      } catch {
        // Ignore cleanup failure; surface original error.
      }
      throw error;
    }
  }
  writeBootstrap(paths.bootstrap, { home: paths.root });
}
