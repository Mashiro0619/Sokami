// Safe executable discovery, Windows `.cmd`/`.bat` shim unwrapping, PATH sanitization, Git Bash probing, and argv chunking.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const WIN_EXE_PRIORITY = [".exe", ".com", ".cmd", ".bat"] as const;
const WIN_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

const NODE_CMD_SHIM_RE =
  /^[ \t]*(?:@?call[ \t]+)?(?:"[^"\r\n]*[\\/])?node(?:\.exe)?"?[ \t]+"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+)"[ \t]+%\*/im;
const NPM_PROG_NODE_DECL_RE =
  /^[ \t]*@?SET[ \t]+"?_prog=(?:node(?:\.exe)?|(?:"?(?:%~dp0|%dp0%)[\\/]*node\.exe"?))"?[ \t]*$/im;
const NPM_PROG_CMD_SHIM_RE =
  /(?:^[ \t]*|&[ \t]*)(?:@?call[ \t]+)?"%_prog%"[ \t]+"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+)"[ \t]+%\*/im;
const SHIM_NODE_PATH_RE = /^[ \t]*@?SET[ \t]+"?NODE_PATH=([^"\r\n]+)"?[ \t]*$/im;
const EXE_CMD_SHIM_RE = /^[ \t]*(?:@?call[ \t]+)?"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+\.exe)"[ \t]+%\*/im;
// Inside double quotes with `cmd.exe /v:off`, `(` and `)` are literal (safe for `Program Files (x86)` & Next.js routes).
const UNSAFE_CMD_ARG_RE = /[&|<>^!"%\r\n\0]/;

export interface SafeSubprocessLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
}

/** Splits a `PATH` string, unquoting segments and dropping empty or relative entries (blocks CWD hijacking). */
export function splitAbsolutePathSegments(pathValue: string, platform: NodeJS.Platform = process.platform): string[] {
  const delim = platform === "win32" ? ";" : ":";
  const out: string[] = [];
  for (const rawSeg of pathValue.split(delim)) {
    const trimmed = rawSeg.trim();
    const seg =
      trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
    if (seg === "") continue;
    if (platform === "win32" ? !WIN_ABS_PATH_RE.test(seg) : !seg.startsWith("/")) continue;
    out.push(seg);
  }
  return out;
}

/** Builds a child environment blocking Windows CWD-before-PATH binary hijacking (`NoDefaultCurrentDirectoryInExePath`). */
export function buildSafePathEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const delim = platform === "win32" ? ";" : ":";
  if (platform === "win32") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && typeof env[key] === "string") {
        env[key] = splitAbsolutePathSegments(env[key], platform).join(delim);
      }
    }
  } else if (typeof env.PATH === "string") {
    env.PATH = splitAbsolutePathSegments(env.PATH, platform).join(delim);
  }
  return env;
}

/** Standard project-local tool directories (`node_modules/.bin`, `.venv`, `venv`). */
export function projectLocalBinDirs(projectRoot: string, platform: NodeJS.Platform = process.platform): string[] {
  const venvSubdir = platform === "win32" ? "Scripts" : "bin";
  return [
    join(projectRoot, "node_modules", ".bin"),
    join(projectRoot, ".venv", venvSubdir),
    join(projectRoot, "venv", venvSubdir),
  ];
}

async function fileAccessible(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function readPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return env.PATH ?? "";
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === "path" && typeof v === "string" && v !== "") return v;
  }
  return "";
}

function windowsCandidateNames(bin: string): readonly string[] {
  const lower = bin.toLowerCase();
  return WIN_EXE_PRIORITY.some((ext) => lower.endsWith(ext)) ? [bin] : WIN_EXE_PRIORITY.map((ext) => `${bin}${ext}`);
}

/**
 * Resolves `bin` first in project-local directories (`node_modules/.bin`, `.venv`, `venv`), then in sanitized
 * absolute `PATH` directories (never searching Host `process.cwd()`, preserving directory precedence).
 */
export async function resolveProjectOrPathBinary(
  bin: string,
  projectRoot: string,
  cache?: Map<string, string | null>,
): Promise<{ readonly command: string; readonly source: "local" | "path" } | null> {
  const isWin = process.platform === "win32";
  const candidateNames = isWin ? windowsCandidateNames(bin) : [bin];

  for (const dir of projectLocalBinDirs(projectRoot)) {
    for (const name of candidateNames) {
      const candidate = join(dir, name);
      if (await fileAccessible(candidate)) return { command: candidate, source: "local" };
    }
  }

  const safeEnv = buildSafePathEnv();
  const pathValue = readPathEnv(safeEnv, process.platform);
  const cacheKey = `${pathValue}\0${bin}`;

  let resolvedPath: string | null;
  if (cache?.has(cacheKey)) {
    resolvedPath = cache.get(cacheKey) ?? null;
  } else if (isWin) {
    resolvedPath = null;
    for (const dir of splitAbsolutePathSegments(pathValue, "win32")) {
      for (const name of candidateNames) {
        const candidate = join(dir, name);
        if (await fileAccessible(candidate)) {
          resolvedPath = candidate;
          break;
        }
      }
      if (resolvedPath !== null) break;
    }
    cache?.set(cacheKey, resolvedPath);
  } else {
    try {
      const { stdout } = await execFileAsync("which", [bin], { env: safeEnv, timeout: 2500, windowsHide: true });
      resolvedPath =
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line !== "") ?? null;
    } catch {
      resolvedPath = null;
    }
    cache?.set(cacheKey, resolvedPath);
  }

  return resolvedPath === null ? null : { command: resolvedPath, source: "path" };
}

function stripBatchComments(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^[ \t]*(?:@?rem(?:[ \t]|$)|::)/i.test(line))
    .join("\n");
}

function applyShimNodePath(shimText: string, binDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const match = SHIM_NODE_PATH_RE.exec(shimText);
  if (match?.[1] === undefined) return env;
  const binPrefix = binDir.endsWith("\\") || binDir.endsWith("/") ? binDir : `${binDir}\\`;
  const existing = env.NODE_PATH ?? "";
  const expanded = match[1]
    .replace(/%~dp0[\\/]*|%dp0%[\\/]*/gi, () => binPrefix)
    .replace(/%NODE_PATH%/gi, () => existing)
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "")
    .join(";");
  return expanded === "" ? env : { ...env, NODE_PATH: expanded };
}

function quoteCmdArg(value: string): string {
  // Double trailing backslashes so they never escape the closing quote in Windows command-line parsing.
  return `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Resolves a command + argv into a shell-injection-free spawn spec on Windows:
 * unwraps npm/pnpm `.cmd` Node or `.exe` shims directly (`shell: false`), or validates metacharacters and
 * passes verbatim quoted arguments to `cmd.exe /d /v:off /s /c`.
 */
export function resolveSafeSubprocessLaunch(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SafeSubprocessLaunch | { readonly error: string } {
  const safeEnv = buildSafePathEnv(process.env, platform);
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args, env: safeEnv };
  }

  try {
    const text = stripBatchComments(readFileSync(command, "utf8"));
    const binDir = dirname(command);

    const nodeMatch =
      NODE_CMD_SHIM_RE.exec(text) ?? (NPM_PROG_NODE_DECL_RE.test(text) ? NPM_PROG_CMD_SHIM_RE.exec(text) : null);
    if (nodeMatch?.[1] !== undefined) {
      const scriptPath = resolve(binDir, nodeMatch[1].replaceAll("\\", "/"));
      if (existsSync(scriptPath)) {
        const localNode = join(binDir, "node.exe");
        // Never substitute Electron's `process.execPath` with `ELECTRON_RUN_AS_NODE=1` because packaged builds
        // disable `electronFuses.runAsNode` (causing Electron to spawn a second GUI instance and exit 0 silently).
        const nodeExe = existsSync(localNode)
          ? localNode
          : "electron" in process.versions
            ? findExecutableOnPath("node.exe")
            : process.execPath;
        if (nodeExe !== null) {
          const withNodePath = applyShimNodePath(text, binDir, safeEnv);
          return { command: nodeExe, args: [scriptPath, ...args], env: withNodePath };
        }
      }
    }

    const exeMatch = EXE_CMD_SHIM_RE.exec(text);
    if (exeMatch?.[1] !== undefined) {
      const exePath = resolve(binDir, exeMatch[1].replaceAll("\\", "/"));
      if (existsSync(exePath)) return { command: exePath, args, env: safeEnv };
    }
  } catch {
    // Fall through to strict cmd.exe fallback below.
  }

  for (const part of [command, ...args]) {
    if (UNSAFE_CMD_ARG_RE.test(part)) {
      return { error: "Refused to invoke Windows batch shim with unsafe shell characters in arguments" };
    }
  }
  const cmdExe = process.env.ComSpec ?? "cmd.exe";
  const line = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
  return {
    command: cmdExe,
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    env: safeEnv,
    windowsVerbatimArguments: true,
  };
}

const executablePathCache = new Map<string, string | null>();

/**
 * Synchronously probes sanitized absolute `PATH` directories without checking CWD first:
 * scans Windows `PATH` directly (avoiding `where.exe`'s CWD-before-PATH search) or calls `which` on POSIX.
 * Results are cached per `(PATH, name)`.
 */
export function findExecutableOnPath(name: string): string | null {
  const safeEnv = buildSafePathEnv();
  const pathValue = readPathEnv(safeEnv, process.platform);
  const cacheKey = `${pathValue}\0${name}`;
  if (executablePathCache.has(cacheKey)) return executablePathCache.get(cacheKey) ?? null;

  let resolved: string | null = null;
  if (process.platform === "win32") {
    const candidates = windowsCandidateNames(name);
    for (const dir of splitAbsolutePathSegments(pathValue, "win32")) {
      for (const candidateName of candidates) {
        const full = join(dir, candidateName);
        if (existsSync(full)) {
          resolved = full;
          break;
        }
      }
      if (resolved !== null) break;
    }
  } else {
    const result = spawnSync("which", [name], { encoding: "utf8", env: safeEnv, windowsHide: true, timeout: 3000 });
    resolved =
      result.status === 0 && typeof result.stdout === "string"
        ? (result.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line !== "") ?? null)
        : null;
  }
  executablePathCache.set(cacheKey, resolved);
  return resolved;
}

/** Locates Git Bash (`bash.exe`) via `SOKAMI_GIT_BASH`, standard Windows Git install paths, or `PATH`. */
export function findGitBash(): string | null {
  const candidates = [
    process.env.SOKAMI_GIT_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && existsSync(candidate)) return candidate;
  }
  return findExecutableOnPath("bash.exe");
}

/** Splits file path lists into argv-length-safe batches to stay well under Windows' 32 KiB CreateProcess limit. */
export function chunkArgvPaths(paths: readonly string[], maxChars = 16_000): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const p of paths) {
    const cost = p.length + 4;
    if (current.length > 0 && chars + cost > maxChars) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(p);
    chars += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
