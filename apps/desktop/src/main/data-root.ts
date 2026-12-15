// The application home directory (`~/.sokami` by default), bootstrap pointer, and separated Electron runtime paths.

import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import { renameWithRetrySync } from "@sokami/text-io";
import { z } from "zod";

/** Matches Windows reserved DOS device names including superscript COM¹/LPT¹ variants (with optional extension after `.`). */
export const WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

/**
 * Checks whether `value` is a fully-qualified local absolute path. On Windows, accepts only local drive paths
 * (`C:\...` / `C:/...`), rejecting drive-relative paths (`\foo`, `C:foo`), UNC/device paths (`\\server\share`,
 * `\\?\`, `\\.\`), ADS (`:`), trailing dots/spaces, and reserved DOS device segments (`CON`, `NUL`, `COM1`, `LPT1`, etc.).
 */
export function isFullAbsolutePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (value === "" || value.includes("\0")) return false;
  if (platform === "win32") {
    if (!/^[a-zA-Z]:[\\/]/.test(value)) return false;
    const rest = value.slice(3);
    for (const seg of rest.split(/[\\/]+/)) {
      if (seg === "") continue;
      if (seg.includes(":")) return false;
      if (seg !== "." && seg !== ".." && /[. ]$/.test(seg)) return false;
      const trimmed = seg.replace(/[. ]+$/u, "");
      if (trimmed !== "" && WINDOWS_RESERVED_DEVICE_RE.test(trimmed)) return false;
    }
    return true;
  }
  return posix.isAbsolute(value);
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

function pathFor(platform: NodeJS.Platform): typeof win32 | typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * Normalizes a home directory path for stable hashing and containment comparisons: resolves separators, strips
 * trailing slashes (except drive/filesystem roots), and lowercases on Windows.
 */
export function normalizeHomePath(root: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = pathFor(platform).resolve(root);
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
function resolveLocalAppData(options: ResolveDataPathsOptions, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const local = options.env.LOCALAPPDATA;
    if (local !== undefined && local !== "" && isFullAbsolutePath(local, platform)) return local;
    return win32.join(options.homeDir, "AppData", "Local");
  }
  return options.appData;
}

/** Reads and validates `bootstrap.json`. Returns `null` when the file does not exist. */
export function readBootstrap(path: string, platform: NodeJS.Platform = process.platform): BootstrapData | null {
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
  if (!isFullAbsolutePath(checked.data.home, platform)) {
    throw new BootstrapInvalidError(path, `home must be an absolute path: ${checked.data.home}`);
  }
  if (
    checked.data.pendingLocalStateFrom !== undefined &&
    !isFullAbsolutePath(checked.data.pendingLocalStateFrom, platform)
  ) {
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
    renameWithRetrySync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Ignore cleanup failure; surface the original write/rename error.
    }
    throw error;
  }
}

export class TestProfileError extends Error {
  constructor() {
    super("Test profile must stay inside SOKAMI_TEST_ROOT");
  }
}

/** Opt-in preflight. Check before reading bootstrap or creating any application directories. */
export function checkTestProfilePath(testRoot: string | undefined, candidate: string): void {
  if (testRoot === undefined) return;
  const path = pathFor(process.platform);
  if (!isFullAbsolutePath(testRoot) || !isFullAbsolutePath(candidate)) throw new TestProfileError();
  const root = path.resolve(testRoot);
  const relative = path.relative(root, candidate);
  if (
    !relative ||
    path.dirname(root) === root ||
    path.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  )
    throw new TestProfileError();
  try {
    if (!lstatSync(root).isDirectory() || normalizeHomePath(realpathSync.native(root)) !== normalizeHomePath(root))
      throw new TestProfileError();
    let current = root;
    for (const component of relative.split(path.sep)) {
      current = path.join(current, component);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (!info) break;
      if (info.isSymbolicLink()) throw new TestProfileError();
    }
  } catch {
    throw new TestProfileError();
  }
}

export interface ResolveDataPathsOptions {
  readonly env: {
    SOKAMI_HOME?: string | undefined;
    LOCALAPPDATA?: string | undefined;
    SOKAMI_TEST_ROOT?: string | undefined;
  };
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
  const targetPath = pathFor(platform);
  const localAppData = options.localAppData ?? resolveLocalAppData(options, platform);
  const localRoot = join(localAppData, "Sokami");
  const runtimeRoot = join(localRoot, "runtime");
  const bootstrap = join(localRoot, "bootstrap.json");
  const testRoot = options.env.SOKAMI_TEST_ROOT;
  checkTestProfilePath(testRoot, bootstrap);

  let root: string;
  let source: HomeSource;
  let pendingLocalStateFrom: string | undefined;

  const override = options.env.SOKAMI_HOME;
  if (override !== undefined && override !== "") {
    if (!isFullAbsolutePath(override, platform)) throw new HomeDirNotAbsoluteError(override);
    root = targetPath.resolve(override);
    source = "env";
  } else {
    const boot = readBootstrap(bootstrap, platform);
    if (boot !== null) {
      root = targetPath.resolve(boot.home);
      source = "custom";
      pendingLocalStateFrom = boot.pendingLocalStateFrom;
    } else {
      if (testRoot !== undefined) throw new TestProfileError();
      root = targetPath.join(options.homeDir, ".sokami");
      source = "default";
    }
  }

  const electron = runtimeDirForHome(runtimeRoot, root, platform);
  checkTestProfilePath(testRoot, root);
  checkTestProfilePath(testRoot, electron);
  if (pendingLocalStateFrom !== undefined) checkTestProfilePath(testRoot, pendingLocalStateFrom);
  return {
    paths: {
      root,
      source,
      data: targetPath.join(root, "data"),
      credentials: targetPath.join(root, "credentials"),
      logs: targetPath.join(root, "logs"),
      plugins: targetPath.join(root, "plugins"),
      electron,
      bootstrap,
      runtimeRoot,
      profilePatch: targetPath.join(root, "profile.patch.json"),
      windowState: targetPath.join(root, "window-state.json"),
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
  if (
    normalizeHomePath(dirname(pendingFrom)) !== normalizeHomePath(paths.runtimeRoot) ||
    !/^[0-9a-f]{16}$/.test(basename(pendingFrom)) ||
    normalizeHomePath(pendingFrom) === normalizeHomePath(paths.electron) ||
    !lstatSync(pendingFrom).isDirectory()
  ) {
    throw new BootstrapInvalidError(paths.bootstrap, "Invalid migration runtime source");
  }
  const sourceFile = join(pendingFrom, "Local State");
  if (existsSync(sourceFile)) {
    if (!lstatSync(sourceFile).isFile())
      throw new BootstrapInvalidError(paths.bootstrap, "Invalid migration Local State");
    mkdirSync(paths.electron, { recursive: true });
    const targetFile = join(paths.electron, "Local State");
    const tempFile = `${targetFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      copyFileSync(sourceFile, tempFile);
      renameWithRetrySync(tempFile, targetFile);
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
