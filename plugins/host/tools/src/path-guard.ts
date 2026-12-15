// Windows-first path validation, canonicalization (realpath.native), containment checks and protected-path guards.
// Covers: NUL bytes, drive-relative paths, Win32 device/extended prefixes, UNC shares, NTFS ADS (`:`),
// reserved device names (`CON`/`NUL`/`COM1`..), trailing dots/spaces, 8.3 short-name aliases via (dev, ino),
// directory junctions/symlinks, `.git` worktree pointers, `.sokami`, Sokami data root, and secret files.

import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, posix, resolve, sep, win32 } from "node:path";
import { PROTECTED_AGENT_CONFIG_NAMES } from "@sokami/contracts";

export type PathRejectReason =
  | "empty"
  | "nul_byte"
  | "device_path"
  | "unc_not_allowed"
  | "drive_relative"
  | "alternate_data_stream"
  | "reserved_device_name"
  | "trailing_dot_or_space"
  | "not_a_directory"
  | "access_denied"
  | "symlink_loop";

export type ValidatedPath =
  | {
      ok: true;
      /** Lexical normalized absolute path (preserves mapped drive letters for display/cwd). */
      lexicalPath: string;
      /** OS-resolved realpath via `realpathSync.native` (with nearest-ancestor resolution for missing targets). */
      realPath: string;
      /** Whether the target currently exists on disk. */
      exists: boolean;
    }
  | {
      ok: false;
      reason: PathRejectReason;
      message: string;
    };

export interface ValidatePathOptions {
  platform?: NodeJS.Platform;
  allowUnc?: boolean;
}

export interface ProtectedPathResult {
  protected: boolean;
  category?: "vcs" | "agent_config" | "sokami_home" | "secret";
  reason?: string;
}

const WINDOWS_RESERVED_STEM =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/iu;
const SAFE_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema"]);
const AGENT_CONFIG_NAMES: ReadonlySet<string> = new Set(PROTECTED_AGENT_CONFIG_NAMES);
const SECRET_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg"]);
const SECRET_FILE_NAMES = new Set([".npmrc", ".pypirc", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const MAX_SYMLINK_DEPTH = 16;

function pathApi(platform: NodeJS.Platform) {
  if (platform === process.platform) {
    return { basename, dirname, isAbsolute, join, normalize, parse, resolve, sep };
  }
  return platform === "win32" ? win32 : posix;
}

/** Strips `\\?\` verbatim drive prefix to a regular `C:\...` path and `\\?\UNC\` to `\\...`. */
export function stripWindowsExtendedPrefix(raw: string): { path: string; blockedDevice: boolean } {
  const trimmed = raw;
  // Win32 device namespace (`\\.\`, `//./`, `\/./`), NT object manager (`\??\`), or GLOBALROOT / Volume GUIDs
  // are never normal workspace files.
  if (
    /^[\\/]{2}\.[\\/]/i.test(trimmed) ||
    /^[\\/]\?\?[\\/]/i.test(trimmed) ||
    /^[\\/]{2}\?[\\/]globalroot(?:[\\/]|$)/i.test(trimmed) ||
    /^[\\/]{2}\?[\\/]volume\{/i.test(trimmed)
  ) {
    return { path: trimmed, blockedDevice: true };
  }
  if (/^[\\/]{2}\?[\\/]unc[\\/]/i.test(trimmed)) {
    return { path: `\\\\${trimmed.slice(8)}`, blockedDevice: false };
  }
  if (/^[\\/]{2}\?[\\/][a-z]:(?:[\\/]|$)/i.test(trimmed)) {
    return { path: trimmed.slice(4), blockedDevice: false };
  }
  if (/^[\\/]{2}\?[\\/]/i.test(trimmed)) {
    return { path: trimmed, blockedDevice: true };
  }
  return { path: trimmed, blockedDevice: false };
}

/** True when `raw` is a UNC path (`\\server\share`, `\\.host\Shared Folders`, `//server/share`, etc.). */
export function isUncPath(raw: string): boolean {
  // Exclude Win32 device namespace `\\.\` (handled by `stripWindowsExtendedPrefix`) while still catching `\\.host\...` MUP shares.
  if (/^[\\/]{2}\.(?:[\\/]|$)/.test(raw)) return false;
  return /^[\\/]{2}[^\\/?\s]/.test(raw);
}

const WSL_DISTRO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * Parses a controlled WSL2 UNC path (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`).
 * Rejects leading-hyphen / malformed distro names, normalizes POSIX `..` segments, and NEVER matches generic SMB shares.
 */
export function parseWslUncPath(
  raw: string,
): { readonly distro: string; readonly linuxPath: string; readonly canonicalPrefix: string } | null {
  const m = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/iu.exec(raw);
  if (m === null) return null;
  const distro = m[1] ?? "";
  if (!WSL_DISTRO_NAME_RE.test(distro) || distro === "." || distro === "..") return null;
  const rawRest = (m[2] ?? "").replace(/\\/gu, "/");
  const normalized = posix.normalize(`/${rawRest}`).replace(/\/+$/u, "");
  const linuxPath = normalized === "" ? "/" : normalized;
  return {
    distro,
    linuxPath,
    canonicalPrefix: `\\\\wsl.localhost\\${distro}`,
  };
}

/** True when `raw` is a Windows drive-relative path such as `\foo`, `/foo`, `\\\foo`, or `C:foo`. */
export function isWindowsDriveRelative(raw: string): boolean {
  if (/^[a-z]:(?![\\/])/i.test(raw)) return true;
  if (/^[\\/]{3,}/.test(raw)) return true;
  if (/^[\\/][^\\/]/.test(raw) || raw === "\\" || raw === "/") return true;
  return false;
}

/** Inspects all Windows path components for ADS (`:`), trailing dots/spaces, and reserved device names. */
function validateWindowsSegments(
  absPath: string,
): { ok: true } | { ok: false; reason: PathRejectReason; message: string } {
  const parsed = win32.parse(absPath);
  const rest = absPath.slice(parsed.root.length);
  const segments = rest.split(/[\\/]+/).filter((seg) => seg !== "");
  for (const segment of segments) {
    if (segment === "." || segment === "..") continue;
    if (segment.includes(":")) {
      return {
        ok: false,
        reason: "alternate_data_stream",
        message: `Path component "${segment}" contains an NTFS Alternate Data Stream delimiter (":")`,
      };
    }
    if (/[. ]$/.test(segment)) {
      return {
        ok: false,
        reason: "trailing_dot_or_space",
        message: `Path component "${segment}" ends with a trailing dot or space`,
      };
    }
    const trimmed = segment.replace(/[. ]+$/u, "");
    const dotIndex = trimmed.indexOf(".");
    const stem = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
    if (WINDOWS_RESERVED_STEM.test(stem)) {
      return {
        ok: false,
        reason: "reserved_device_name",
        message: `Path component "${segment}" matches Windows reserved device name "${stem}"`,
      };
    }
  }
  return { ok: true };
}

/**
 * Resolves `targetPath` using `realpathSync.native`, walking up to the nearest existing ancestor when the target
 * does not exist yet. Inspects `lstatSync`/`readlinkSync` along the walk to defeat dangling symlinks and fails closed
 * on `EACCES`/`EPERM`.
 */
function resolveRealPathNative(
  targetPath: string,
  platform: NodeJS.Platform,
  depth = 0,
): { ok: true; realPath: string; exists: boolean } | { ok: false; reason: PathRejectReason; message: string } {
  const api = pathApi(platform);
  if (depth > MAX_SYMLINK_DEPTH) {
    return { ok: false, reason: "symlink_loop", message: "Too many symbolic link levels while resolving path" };
  }
  try {
    const real = realpathSync.native(targetPath);
    return { ok: true, realPath: real, exists: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return { ok: false, reason: "access_denied", message: `Access denied while resolving path "${targetPath}"` };
    }
  }

  const pending: string[] = [];
  let cursor = targetPath;
  while (true) {
    try {
      const linfo = lstatSync(cursor);
      if (linfo.isSymbolicLink()) {
        const linkTarget = readlinkSync(cursor);
        const resolvedTarget = api.isAbsolute(linkTarget)
          ? api.normalize(linkTarget)
          : api.resolve(api.dirname(cursor), linkTarget);
        const rebuilt = pending.length === 0 ? resolvedTarget : api.join(resolvedTarget, ...pending.slice().reverse());
        const cleaned =
          platform === "win32" ? stripWindowsExtendedPrefix(rebuilt) : { path: rebuilt, blockedDevice: false };
        if (cleaned.blockedDevice) {
          return { ok: false, reason: "device_path", message: "Symbolic link resolves to a Win32 device path" };
        }
        return resolveRealPathNative(cleaned.path, platform, depth + 1);
      }
      if (pending.length > 0 && !linfo.isDirectory()) {
        return {
          ok: false,
          reason: "not_a_directory",
          message: `Parent path "${cursor}" is not a directory`,
        };
      }
      const realAncestor = realpathSync.native(cursor);
      const joined = pending.length === 0 ? realAncestor : api.join(realAncestor, ...pending.reverse());
      const stripped =
        platform === "win32" ? stripWindowsExtendedPrefix(joined) : { path: joined, blockedDevice: false };
      if (stripped.blockedDevice) {
        return { ok: false, reason: "device_path", message: "Resolved target points to a Win32 device path" };
      }
      return { ok: true, realPath: stripped.path, exists: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM") {
        return { ok: false, reason: "access_denied", message: `Access denied while inspecting "${cursor}"` };
      }
      const parent = api.dirname(cursor);
      if (parent === cursor) {
        return { ok: true, realPath: targetPath, exists: false };
      }
      pending.push(api.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Validates and canonicalizes a candidate path relative to `baseDir`.
 * Always checks both the lexical form and the OS `realpath.native` form (mitigating junction/symlink bypasses).
 */
export function validateAndResolvePath(
  rawPath: string,
  baseDir: string,
  options: ValidatePathOptions = {},
): ValidatedPath {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const allowUnc = options.allowUnc ?? false;
  const allowWslUnc = allowUnc || (platform === "win32" && parseWslUncPath(baseDir) !== null);
  if (rawPath.includes("\0")) {
    return { ok: false, reason: "nul_byte", message: "Path must not contain NUL bytes" };
  }
  if (rawPath.trim() === "") {
    return { ok: false, reason: "empty", message: "Path must not be empty" };
  }

  let candidate = rawPath;
  if (platform === "win32") {
    const stripped = stripWindowsExtendedPrefix(candidate);
    if (stripped.blockedDevice) {
      return { ok: false, reason: "device_path", message: `Win32 device path is not allowed: "${rawPath}"` };
    }
    candidate = stripped.path;
    if (isUncPath(candidate)) {
      const wsl = parseWslUncPath(candidate);
      if (!allowUnc && !(allowWslUnc && wsl !== null)) {
        return { ok: false, reason: "unc_not_allowed", message: `UNC network path is not allowed: "${rawPath}"` };
      }
    } else if (isWindowsDriveRelative(candidate)) {
      return {
        ok: false,
        reason: "drive_relative",
        message: `Drive-relative path "${rawPath}" is ambiguous; use a relative path or full drive path`,
      };
    }
  }

  const lexicalRaw = api.isAbsolute(candidate) ? api.normalize(candidate) : api.resolve(baseDir, candidate);
  let lexicalPath = lexicalRaw;
  if (platform === "win32") {
    const postStrip = stripWindowsExtendedPrefix(lexicalRaw);
    if (postStrip.blockedDevice) {
      return { ok: false, reason: "device_path", message: `Win32 device path is not allowed: "${rawPath}"` };
    }
    lexicalPath = postStrip.path;
    if (isWindowsDriveRelative(lexicalPath)) {
      return {
        ok: false,
        reason: "drive_relative",
        message: `Drive-relative path "${rawPath}" is ambiguous; use a relative path or full drive path`,
      };
    }
    if (!allowUnc && isUncPath(lexicalPath) && !(allowWslUnc && parseWslUncPath(lexicalPath) !== null)) {
      return { ok: false, reason: "unc_not_allowed", message: `UNC network path is not allowed: "${lexicalPath}"` };
    }
    const segCheck = validateWindowsSegments(lexicalPath);
    if (!segCheck.ok) return segCheck;
  }

  const resolved = resolveRealPathNative(lexicalPath, platform);
  if (!resolved.ok) return resolved;

  const realStrip =
    platform === "win32"
      ? stripWindowsExtendedPrefix(resolved.realPath)
      : { path: resolved.realPath, blockedDevice: false };
  if (realStrip.blockedDevice) {
    return { ok: false, reason: "device_path", message: "Resolved target points to a Win32 device path" };
  }
  const realPath = realStrip.path;

  if (platform === "win32") {
    if (!allowUnc && isUncPath(realPath) && !(allowWslUnc && parseWslUncPath(realPath) !== null)) {
      return {
        ok: false,
        reason: "unc_not_allowed",
        message: `Resolved path points to a UNC network share ("${realPath}"), which is blocked`,
      };
    }
    const realSegCheck = validateWindowsSegments(realPath);
    if (!realSegCheck.ok) return realSegCheck;
  }

  return { ok: true, lexicalPath, realPath, exists: resolved.exists };
}

function normalizeForCompare(p: string, platform: NodeJS.Platform): string {
  const api = pathApi(platform);
  const cleaned = platform === "win32" ? stripWindowsExtendedPrefix(p).path : p;
  const norm = api.normalize(cleaned);
  return platform === "win32" ? norm.toLowerCase() : norm;
}

function lexicalStartsWith(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const api = pathApi(platform);
  const normCand = normalizeForCompare(candidate, platform);
  const normRoot = normalizeForCompare(root, platform);
  if (normCand === normRoot) return true;
  const prefix =
    normRoot.endsWith(api.sep) || (platform === "win32" && normRoot.endsWith("\\"))
      ? normRoot
      : `${normRoot}${api.sep}`;
  return normCand.startsWith(prefix);
}

/**
 * Checks whether `targetRealPath` lies inside `rootDir` (inclusive).
 * Uses case-insensitive normalized comparison on Windows plus a `(dev, ino)` `BigIntStats` ancestor fallback
 * to defeat Windows 8.3 short-name aliases.
 */
export function isPathWithinRoot(
  targetRealPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const api = pathApi(platform);
  let rootReal = rootDir;
  try {
    rootReal = realpathSync.native(rootDir);
  } catch {
    // Keep lexical root if directory does not exist yet.
  }
  if (lexicalStartsWith(targetRealPath, rootReal, platform)) return true;

  // Fallback for Windows 8.3 short names / mount aliases: compare (dev, ino) across existing ancestors.
  let rootStat: ReturnType<typeof statSync>;
  try {
    rootStat = statSync(rootReal, { bigint: true });
  } catch {
    return false;
  }
  let cursor = targetRealPath;
  for (let depth = 0; depth < 64; depth++) {
    try {
      const s = statSync(cursor, { bigint: true });
      if (s.dev === rootStat.dev && s.ino === rootStat.ino) return true;
    } catch {
      // Walk up until an existing ancestor is reached.
    }
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

/** Resolves a `.git` worktree/submodule `gitdir: <path>` pointer file when present in `workspaceRoot`. */
function resolveWorktreeGitDir(workspaceRoot: string): string | null {
  const dotGit = join(workspaceRoot, ".git");
  try {
    const info = statSync(dotGit);
    if (!info.isFile()) return null;
    const content = readFileSync(dotGit, "utf8");
    const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(content);
    if (match?.[1] === undefined) return null;
    const rawTarget = resolve(workspaceRoot, match[1]);
    try {
      return realpathSync.native(rawTarget);
    } catch {
      return rawTarget;
    }
  } catch {
    return null;
  }
}

function splitSegmentsLower(absPath: string, platform: NodeJS.Platform): string[] {
  const parsed = platform === "win32" ? win32.parse(absPath) : posix.parse(absPath);
  const rest = absPath.slice(parsed.root.length);
  return rest
    .split(/[\\/]+/)
    .filter((seg) => seg !== "")
    .map((seg) => seg.toLowerCase());
}

/** Strips a known prefix root from `absPath` so parent segments (such as `~/.sokami`) do not trigger false positives inside the session's own workspace. */
function suffixInsidePrefix(absPath: string, prefixRoot: string, platform: NodeJS.Platform): string[] | null {
  let rootReal = prefixRoot;
  try {
    rootReal = realpathSync.native(prefixRoot);
  } catch {
    // Keep lexical prefix.
  }
  for (const base of [rootReal, prefixRoot]) {
    if (!lexicalStartsWith(absPath, base, platform)) continue;
    const normCand = normalizeForCompare(absPath, platform);
    const normRoot = normalizeForCompare(base, platform);
    const tail = normCand.slice(normRoot.length);
    return tail
      .split(/[\\/]+/)
      .filter((seg) => seg !== "")
      .map((seg) => seg.toLowerCase());
  }
  return null;
}

/**
 * Classifies whether a path hits a protected security boundary (`.git` + worktree `gitdir`, `.sokami`,
 * Sokami's own data root outside the current session's scratch workspace, `.agents`/`.claude`/`.codex`,
 * `.env*` secrets, or OS credential stores). Inspects BOTH lexical and realpath components.
 */
export function classifyProtectedPath(
  lexicalPath: string,
  realPath: string,
  options: {
    workspaceRoot: string;
    sokamiDataRoot?: string;
    allowedSessionWorkspace?: string;
    platform?: NodeJS.Platform;
  },
): ProtectedPathResult {
  const platform = options.platform ?? process.platform;
  const inOwnWorkspace =
    options.allowedSessionWorkspace !== undefined &&
    isPathWithinRoot(realPath, options.allowedSessionWorkspace, platform) &&
    isPathWithinRoot(lexicalPath, options.allowedSessionWorkspace, platform);

  // 1. Sokami data root (SQLite DB, credentials, settings, logs) — except this session's own scratch workspace.
  if (options.sokamiDataRoot !== undefined) {
    const inDataRoot =
      isPathWithinRoot(realPath, options.sokamiDataRoot, platform) ||
      isPathWithinRoot(lexicalPath, options.sokamiDataRoot, platform);
    if (inDataRoot && !inOwnWorkspace) {
      return {
        protected: true,
        category: "sokami_home",
        reason: "Target lies inside Sokami's internal data directory",
      };
    }
  }

  // 2. Check segments of BOTH lexicalPath and realPath.
  // When operating inside the session's own scratch workspace (typically `~/.sokami/data/workspaces/<id>`),
  // inspect only segments relative to `allowedSessionWorkspace` so the parent `~/.sokami` segment is exempted
  // while `<scratch>/.sokami/...` remains protected!
  for (const candidate of [lexicalPath, realPath]) {
    const segments =
      inOwnWorkspace && options.allowedSessionWorkspace !== undefined
        ? (suffixInsidePrefix(candidate, options.allowedSessionWorkspace, platform) ??
          splitSegmentsLower(candidate, platform))
        : splitSegmentsLower(candidate, platform);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i] ?? "";
      const isLast = i === segments.length - 1;
      if (seg === ".git" || (isLast && (seg === ".gitmodules" || seg === ".gitconfig"))) {
        return { protected: true, category: "vcs", reason: `Target accesses VCS metadata "${seg}"` };
      }
      if (AGENT_CONFIG_NAMES.has(seg)) {
        return { protected: true, category: "agent_config", reason: `Target accesses agent configuration "${seg}"` };
      }
      if (SECRET_DIR_NAMES.has(seg)) {
        return { protected: true, category: "secret", reason: `Target accesses credential directory "${seg}"` };
      }
      if (isLast) {
        if ((seg === ".env" || seg.startsWith(".env.")) && !SAFE_ENV_TEMPLATES.has(seg)) {
          return { protected: true, category: "secret", reason: `Target accesses environment secret file "${seg}"` };
        }
        if (
          SECRET_FILE_NAMES.has(seg) ||
          seg.endsWith(".pem") ||
          seg.endsWith(".key") ||
          seg.endsWith(".p12") ||
          seg.endsWith(".pfx")
        ) {
          return {
            protected: true,
            category: "secret",
            reason: `Target accesses private key or credential file "${seg}"`,
          };
        }
      }
    }
  }

  // 3. Worktree/submodule `.git` pointer file target.
  const gitDir = resolveWorktreeGitDir(options.workspaceRoot);
  if (gitDir !== null && isPathWithinRoot(realPath, gitDir, platform)) {
    return { protected: true, category: "vcs", reason: "Target accesses resolved gitdir of worktree/submodule" };
  }

  return { protected: false };
}
