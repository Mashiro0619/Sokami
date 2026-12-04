// Tier 1 static diagnostic runner discovery and safe subprocess execution.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  parseBiomeRdjson,
  parseCargoJson,
  parseEslintJson,
  parseGenericOutput,
  parseGoVetOutput,
  parseOxlintJson,
  parseRuffJson,
  parseTscOutput,
  type RawDiagnostic,
} from "./parsers.ts";
import type { DiagnosticRunnerInfo, DiagnosticRunnerOrigin } from "./protocol.ts";

const execFileAsync = promisify(execFile);

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const BIOME_EXTS = new Set([...JS_TS_EXTS, ".json", ".jsonc", ".css"]);
const PY_EXTS = new Set([".py", ".pyi"]);
/** Runners that load/execute project-controlled JS/TS plugins, build scripts, compiler plugins, or shell commands even when invoked from PATH. */
const PROJECT_CODE_EXECUTING_RUNNERS = new Set(["oxlint", "eslint", "tsc", "cargo", "go", "custom"]);

const pathBinCache = new Map<string, string | null>();

function canonicalPathKey(targetPath: string): string {
  let abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      abs = realpathSync.native(abs);
    } catch {
      // Keep resolved path when realpath fails.
    }
  }
  const slashed = abs.replaceAll("\\", "/");
  const norm = /^[a-zA-Z]:\/+$/.test(slashed)
    ? `${slashed.slice(0, 2)}/`
    : slashed === "/"
      ? "/"
      : slashed.replace(/\/+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isInsideProjectRoot(projectRoot: string, candidatePath: string): boolean {
  const rootKey = canonicalPathKey(projectRoot);
  const candidateKey = canonicalPathKey(candidatePath);
  if (candidateKey === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return candidateKey.startsWith(prefix);
}

const WIN_EXE_PRIORITY = [".exe", ".com", ".cmd", ".bat"] as const;
const WIN_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

function unquotePathSegment(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitAbsolutePathSegments(pathValue: string, platform: NodeJS.Platform = process.platform): string[] {
  const delim = platform === "win32" ? ";" : ":";
  const out: string[] = [];
  for (const rawSeg of pathValue.split(delim)) {
    const seg = unquotePathSegment(rawSeg);
    if (seg === "") continue;
    if (platform === "win32") {
      if (!WIN_ABS_PATH_RE.test(seg)) continue;
    } else if (!seg.startsWith("/")) {
      continue;
    }
    out.push(seg);
  }
  return out;
}

function stripCwdFromPathValue(pathValue: string): string {
  const delim = process.platform === "win32" ? ";" : ":";
  return splitAbsolutePathSegments(pathValue).join(delim);
}

/** Builds a child environment that blocks Windows CWD-before-PATH binary hijacking (`NoDefaultCurrentDirectoryInExePath`). */
export function buildSafeDiagnosticEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (process.platform === "win32") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && typeof env[key] === "string") {
        env[key] = stripCwdFromPathValue(env[key]);
      }
    }
  } else if (typeof env.PATH === "string") {
    env.PATH = stripCwdFromPathValue(env.PATH);
  }
  return env;
}

/**
 * Selects the best Windows executable from `where.exe` output while strictly preserving `PATH` directory precedence:
 * prefers `.exe` > `.com` > `.cmd` > `.bat` *within* the first directory that holds a Windows executable.
 */
export function selectPreferredWindowsBinary(lines: readonly string[]): string | null {
  const groups = new Map<string, string[]>();
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    const dirKey = dirname(line).toLowerCase();
    const list = groups.get(dirKey);
    if (list === undefined) groups.set(dirKey, [line]);
    else list.push(line);
  }
  for (const candidates of groups.values()) {
    for (const ext of WIN_EXE_PRIORITY) {
      const hit = candidates.find((line) => line.toLowerCase().endsWith(ext));
      if (hit !== undefined) return hit;
    }
  }
  return null;
}

async function resolveWindowsBinaryInPath(bin: string, pathValue: string): Promise<string | null> {
  const lowerBin = bin.toLowerCase();
  const hasWinExt = WIN_EXE_PRIORITY.some((ext) => lowerBin.endsWith(ext));
  const names = hasWinExt ? [bin] : WIN_EXE_PRIORITY.map((ext) => `${bin}${ext}`);
  for (const dir of splitAbsolutePathSegments(pathValue, "win32")) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return null;
}

function safeCliFileTarget(relFile: string): string {
  const normalized = relFile.replaceAll("\\", "/");
  return normalized.startsWith("-") ? `./${normalized}` : normalized;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface ResolvedBinary {
  readonly command: string;
  readonly origin: DiagnosticRunnerOrigin;
}

async function resolveProjectOrPathBin(bin: string, projectRoot: string): Promise<ResolvedBinary | null> {
  // 1. Project-local `node_modules/.bin` and Python venvs (`.venv/Scripts`, `venv/Scripts`) require explicit trust.
  const isWin = process.platform === "win32";
  const localNames = isWin ? WIN_EXE_PRIORITY.map((ext) => `${bin}${ext}`) : [bin];
  const venvSubdir = isWin ? "Scripts" : "bin";
  const localDirs = [
    join(projectRoot, "node_modules", ".bin"),
    join(projectRoot, ".venv", venvSubdir),
    join(projectRoot, "venv", venvSubdir),
  ];
  for (const dir of localDirs) {
    for (const name of localNames) {
      const candidate = join(dir, name);
      if (await fileExists(candidate)) return { command: candidate, origin: "project" };
    }
  }

  // 2. Cached absolute-PATH-only lookup (never searches Host `process.cwd()`, works even with quoted entries or without System32).
  const safeEnv = buildSafeDiagnosticEnv();
  const pathKey =
    process.platform === "win32"
      ? (Object.entries(safeEnv).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "")
      : (safeEnv.PATH ?? "");
  const cacheKey = `${pathKey}\0${bin}`;
  let resolvedPath: string | null;
  if (pathBinCache.has(cacheKey)) {
    resolvedPath = pathBinCache.get(cacheKey) ?? null;
  } else if (process.platform === "win32") {
    resolvedPath = await resolveWindowsBinaryInPath(bin, pathKey);
    pathBinCache.set(cacheKey, resolvedPath);
  } else {
    try {
      const { stdout } = await execFileAsync("which", [bin], {
        env: safeEnv,
        timeout: 2500,
        windowsHide: true,
      });
      resolvedPath =
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line !== "") ?? null;
      pathBinCache.set(cacheKey, resolvedPath);
    } catch {
      resolvedPath = null;
      pathBinCache.set(cacheKey, null);
    }
  }

  if (resolvedPath === null) return null;
  // On Windows `where.exe` searches cwd before PATH; classify any hit inside `projectRoot` as project-local.
  const origin: DiagnosticRunnerOrigin = isInsideProjectRoot(projectRoot, resolvedPath) ? "project" : "path";
  return { command: resolvedPath, origin };
}

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

interface SafeSubprocessLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
}

const NODE_CMD_SHIM_RE =
  /^[ \t]*(?:@?call[ \t]+)?(?:"[^"\r\n]*[\\/])?node(?:\.exe)?"?[ \t]+"(?:%~dp0|%dp0%)\\?([^"\r\n]+)"[ \t]+%\*/im;
const NPM_PROG_NODE_DECL_RE =
  /^[ \t]*@?SET[ \t]+"?_prog=(?:node(?:\.exe)?|(?:"?(?:%~dp0|%dp0%)\\?node\.exe"?))"?[ \t]*$/im;
const NPM_PROG_CMD_SHIM_RE =
  /(?:^[ \t]*|&[ \t]*)(?:@?call[ \t]+)?"%_prog%"[ \t]+"(?:%~dp0|%dp0%)\\?([^"\r\n]+)"[ \t]+%\*/im;
const SHIM_NODE_PATH_RE = /^[ \t]*@?SET[ \t]+"?NODE_PATH=([^"\r\n]+)"?[ \t]*$/im;
const EXE_CMD_SHIM_RE = /^[ \t]*(?:@?call[ \t]+)?"(?:%~dp0|%dp0%)\\?([^"\r\n]+\.exe)"[ \t]+%\*/im;
// Inside double quotes with `cmd.exe /v:off`, `(` and `)` are literal (safe for `Program Files (x86)` & Next.js routes).
const UNSAFE_CMD_ARG_RE = /[&|<>^!"%\r\n\0]/;

function applyShimNodePath(shimText: string, binDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const match = SHIM_NODE_PATH_RE.exec(shimText);
  if (match?.[1] === undefined) return env;
  const binPrefix = binDir.endsWith("\\") || binDir.endsWith("/") ? binDir : `${binDir}\\`;
  const existing = env.NODE_PATH ?? "";
  const expanded = match[1]
    .replace(/%~dp0\\?|%dp0%\\?/gi, binPrefix)
    .replace(/%NODE_PATH%/gi, existing)
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "")
    .join(";");
  return expanded === "" ? env : { ...env, NODE_PATH: expanded };
}

function prependPathDirs(baseEnv: NodeJS.ProcessEnv, dirs: readonly string[]): NodeJS.ProcessEnv {
  const existing = dirs.filter((dir) => existsSync(dir));
  if (existing.length === 0) return baseEnv;
  const isWin = process.platform === "win32";
  const delim = isWin ? ";" : ":";
  const prefix = existing.join(delim);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (isWin) {
    let found = false;
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") {
        env[key] = env[key] ? `${prefix}${delim}${env[key]}` : prefix;
        found = true;
      }
    }
    if (!found) env.Path = prefix;
  } else {
    env.PATH = env.PATH ? `${prefix}${delim}${env.PATH}` : prefix;
  }
  return env;
}

function detectRunnerError(
  runnerId: string,
  res: ExecResult,
  parsedCount: number,
): { readonly runnerId: string; readonly message: string; readonly timedOut?: boolean } | null {
  if (res.timedOut) {
    return { runnerId, message: "execution timed out", timedOut: true };
  }
  if (res.code !== 0 && parsedCount === 0) {
    const raw = (res.stderr.trim() || res.stdout.trim()).replace(/\s+/g, " ");
    const message = raw !== "" ? raw.slice(0, 240) : `exited with code ${res.code}`;
    return { runnerId, message };
  }
  return null;
}

function quoteCmdArg(value: string): string {
  // Double trailing backslashes so they never escape the closing quote in Windows command-line parsing.
  return `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Resolves a command + argv into a shell-injection-free spawn spec on Windows.
 * - Unwraps pnpm/npm `.cmd` Node shims directly to `node` + `<script>` (`shell: false`).
 * - Unwraps simple `.cmd` `.exe` shims directly to `<target.exe>` (`shell: false`).
 * - For any remaining `.cmd`/`.bat`, rejects `["%\r\n\0]` metacharacters and passes verbatim quoted args to `cmd.exe`.
 */
export function resolveSafeSubprocessLaunch(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SafeSubprocessLaunch | { readonly error: string } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args };
  }

  try {
    const text = readFileSync(command, "utf8");
    const binDir = dirname(command);

    const nodeMatch =
      NODE_CMD_SHIM_RE.exec(text) ?? (NPM_PROG_NODE_DECL_RE.test(text) ? NPM_PROG_CMD_SHIM_RE.exec(text) : null);
    if (nodeMatch?.[1] !== undefined) {
      const scriptPath = resolve(binDir, nodeMatch[1]);
      if (existsSync(scriptPath)) {
        const localNode = join(binDir, "node.exe");
        const nodeExe = existsSync(localNode) ? localNode : process.execPath;
        const baseSafeEnv = applyShimNodePath(text, binDir, buildSafeDiagnosticEnv());
        const env =
          nodeExe === process.execPath && "electron" in process.versions
            ? { ...baseSafeEnv, ELECTRON_RUN_AS_NODE: "1" }
            : baseSafeEnv;
        return {
          command: nodeExe,
          args: [scriptPath, ...args],
          env,
        };
      }
    }

    const exeMatch = EXE_CMD_SHIM_RE.exec(text);
    if (exeMatch?.[1] !== undefined) {
      const exePath = resolve(binDir, exeMatch[1]);
      if (existsSync(exePath)) {
        return { command: exePath, args, env: buildSafeDiagnosticEnv() };
      }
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
    env: buildSafeDiagnosticEnv(),
    windowsVerbatimArguments: true,
  };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref?.();
    } catch {
      // Fall back to direct kill below.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore already exited process.
  }
}

async function runTool(
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; shell?: boolean; extraPathDirs?: readonly string[] },
): Promise<ExecResult> {
  const useExplicitShell = options.shell === true;
  let spawnCmd = command;
  let spawnArgs: readonly string[] = args;
  let spawnEnv: NodeJS.ProcessEnv | undefined;
  let windowsVerbatimArguments = false;

  if (!useExplicitShell) {
    const resolved = resolveSafeSubprocessLaunch(command, args);
    if ("error" in resolved) {
      return { code: 1, stdout: "", stderr: resolved.error, timedOut: false };
    }
    spawnCmd = resolved.command;
    spawnArgs = resolved.args;
    spawnEnv = resolved.env;
    windowsVerbatimArguments = resolved.windowsVerbatimArguments === true;
  }

  const finalEnv =
    options.extraPathDirs !== undefined && options.extraPathDirs.length > 0
      ? prependPathDirs(spawnEnv ?? buildSafeDiagnosticEnv(), options.extraPathDirs)
      : (spawnEnv ?? buildSafeDiagnosticEnv());

  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(spawnCmd, [...spawnArgs], {
      cwd: options.cwd,
      env: finalEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: useExplicitShell,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 4 * 1024 * 1024;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, options.timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        stdoutChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        stderrChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, stdout: "", stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

export interface ResolvedRunnerEntry {
  readonly command: string;
  readonly origin: DiagnosticRunnerOrigin;
  readonly requiresTrust: boolean;
}

export interface DetectedRunners {
  readonly infos: readonly DiagnosticRunnerInfo[];
  readonly resolved: Readonly<Record<string, ResolvedRunnerEntry>>;
  readonly commands: Readonly<Record<string, string>>;
  readonly hasTsConfig: boolean;
  readonly hasCargoToml: boolean;
  readonly hasGoMod: boolean;
}

export interface RunnerExecutionAuthorization {
  readonly allowProjectBinaries: boolean;
  readonly allowProjectCode: boolean;
}

export interface AuthorizedRunners {
  readonly commands: Readonly<Record<string, string>>;
  readonly blocked: readonly string[];
}

export function runnerRequiresTrust(id: string, origin: DiagnosticRunnerOrigin): boolean {
  return origin === "project" || origin === "custom" || PROJECT_CODE_EXECUTING_RUNNERS.has(id);
}

/**
 * Separates execution authorization from command resolution:
 * project-local binaries (`node_modules/.bin/*`) and project-code-executing runners
 * (`oxlint`, `eslint`, `tsc`, `cargo`, `go`, `custom`) require explicit project trust before execution.
 */
export function authorizeDiagnosticRunners(
  detected: DetectedRunners,
  authorization: RunnerExecutionAuthorization,
): AuthorizedRunners {
  const commands: Record<string, string> = {};
  const blocked: string[] = [];

  for (const [id, entry] of Object.entries(detected.resolved)) {
    const blockedByBinary = entry.origin === "project" && !authorization.allowProjectBinaries;
    const blockedByCode =
      (entry.requiresTrust || PROJECT_CODE_EXECUTING_RUNNERS.has(id)) && !authorization.allowProjectCode;
    if (blockedByBinary || blockedByCode) {
      blocked.push(id);
      continue;
    }
    commands[id] = entry.command;
  }

  return { commands, blocked };
}

/** Detects which Tier 1 diagnostic runners are installed and relevant for `projectRoot` (read-only; executes nothing). */
export async function detectProjectRunners(projectRoot: string, customCommand: string): Promise<DetectedRunners> {
  const [biome, oxlint, eslint, ruff, tsc, cargo, go, hasTsConfig, hasCargoToml, hasGoMod] = await Promise.all([
    resolveProjectOrPathBin("biome", projectRoot),
    resolveProjectOrPathBin("oxlint", projectRoot),
    resolveProjectOrPathBin("eslint", projectRoot),
    resolveProjectOrPathBin("ruff", projectRoot),
    resolveProjectOrPathBin("tsc", projectRoot),
    resolveProjectOrPathBin("cargo", projectRoot),
    resolveProjectOrPathBin("go", projectRoot),
    fileExists(join(projectRoot, "tsconfig.json")),
    fileExists(join(projectRoot, "Cargo.toml")),
    fileExists(join(projectRoot, "go.mod")),
  ]);

  const resolved: Record<string, ResolvedRunnerEntry> = {};
  const commands: Record<string, string> = {};
  const record = (id: string, hit: ResolvedBinary | null, condition = true): DiagnosticRunnerInfo["requiresTrust"] => {
    if (hit === null || !condition) return undefined;
    const requiresTrust = runnerRequiresTrust(id, hit.origin);
    resolved[id] = { command: hit.command, origin: hit.origin, requiresTrust };
    commands[id] = hit.command;
    return requiresTrust;
  };

  const biomeTrust = record("biome", biome);
  const oxlintTrust = record("oxlint", oxlint);
  const eslintTrust = record("eslint", eslint);
  const ruffTrust = record("ruff", ruff);
  const tscTrust = record("tsc", tsc, hasTsConfig);
  const cargoTrust = record("cargo", cargo, hasCargoToml);
  const goTrust = record("go", go, hasGoMod);

  const trimmedCustom = customCommand.trim();
  if (trimmedCustom !== "") {
    resolved.custom = { command: trimmedCustom, origin: "custom", requiresTrust: true };
    commands.custom = trimmedCustom;
  }

  const buildInfo = (
    id: string,
    name: string,
    scope: "file" | "project",
    hit: ResolvedBinary | null,
    requiresTrust: boolean | undefined,
    condition = true,
  ): DiagnosticRunnerInfo => {
    const available = hit !== null && condition;
    return {
      id,
      name,
      scope,
      available,
      ...(available && hit !== null ? { command: hit.command, origin: hit.origin } : {}),
      ...(available && requiresTrust !== undefined ? { requiresTrust } : {}),
    };
  };

  const infos: DiagnosticRunnerInfo[] = [
    buildInfo("biome", "Biome", "file", biome, biomeTrust),
    buildInfo("oxlint", "Oxlint", "file", oxlint, oxlintTrust),
    buildInfo("eslint", "ESLint", "file", eslint, eslintTrust),
    buildInfo("ruff", "Ruff", "file", ruff, ruffTrust),
    buildInfo("tsc", "TypeScript (tsc)", "project", tsc, tscTrust, hasTsConfig),
    buildInfo("cargo", "Cargo Check", "project", cargo, cargoTrust, hasCargoToml),
    buildInfo("go", "Go Vet", "project", go, goTrust, hasGoMod),
  ];

  if (trimmedCustom !== "") {
    infos.push({
      id: "custom",
      name: "Custom",
      scope: "project",
      available: true,
      command: trimmedCustom,
      origin: "custom",
      requiresTrust: true,
    });
  }

  return { infos, resolved, commands, hasTsConfig, hasCargoToml, hasGoMod };
}

/** Runs fast single-file Tier 1 runners for a modified file (6s timeout per runner), enforcing execution authorization. */
export async function runFastFileDiagnostics(
  projectRoot: string,
  absFilePath: string,
  customCommand: string,
  authorization: RunnerExecutionAuthorization,
): Promise<{ runnersUsed: string[]; blockedRunners: string[]; items: RawDiagnostic[] }> {
  const ext = extname(absFilePath).toLowerCase();
  const relFile = safeCliFileTarget(relative(projectRoot, absFilePath));
  const detected = await detectProjectRunners(projectRoot, customCommand);
  const authorized = authorizeDiagnosticRunners(detected, authorization);
  const blockedSet = new Set(authorized.blocked);
  const runnersUsed: string[] = [];
  const blockedRunners: string[] = [];
  const items: RawDiagnostic[] = [];

  if (BIOME_EXTS.has(ext) && detected.resolved.biome !== undefined) {
    if (blockedSet.has("biome")) {
      blockedRunners.push("biome");
    } else if (authorized.commands.biome !== undefined) {
      runnersUsed.push("biome");
      const res = await runTool(
        authorized.commands.biome,
        ["check", "--reporter=rdjson", "--no-errors-on-unmatched", "--", relFile],
        { cwd: projectRoot, timeoutMs: 6000 },
      );
      items.push(...parseBiomeRdjson(res.stdout));
    }
  } else if (JS_TS_EXTS.has(ext) && detected.resolved.oxlint !== undefined) {
    if (blockedSet.has("oxlint")) {
      blockedRunners.push("oxlint");
    } else if (authorized.commands.oxlint !== undefined) {
      runnersUsed.push("oxlint");
      const res = await runTool(authorized.commands.oxlint, ["--format=json", "--", relFile], {
        cwd: projectRoot,
        timeoutMs: 6000,
      });
      items.push(...parseOxlintJson(res.stdout));
    }
  } else if (JS_TS_EXTS.has(ext) && detected.resolved.eslint !== undefined) {
    if (blockedSet.has("eslint")) {
      blockedRunners.push("eslint");
    } else if (authorized.commands.eslint !== undefined) {
      runnersUsed.push("eslint");
      const res = await runTool(authorized.commands.eslint, ["--format=json", "--", relFile], {
        cwd: projectRoot,
        timeoutMs: 8000,
      });
      items.push(...parseEslintJson(res.stdout));
    }
  }

  if (PY_EXTS.has(ext) && detected.resolved.ruff !== undefined) {
    if (blockedSet.has("ruff")) {
      blockedRunners.push("ruff");
    } else if (authorized.commands.ruff !== undefined) {
      runnersUsed.push("ruff");
      const ruffArgs = [
        "check",
        "--output-format=json",
        "--no-fix",
        "--no-fix-only",
        ...(authorization.allowProjectBinaries && authorization.allowProjectCode ? [] : ["--no-cache", "--isolated"]),
        "--",
        relFile,
      ];
      const res = await runTool(authorized.commands.ruff, ruffArgs, {
        cwd: projectRoot,
        timeoutMs: 6000,
      });
      items.push(...parseRuffJson(res.stdout));
    }
  }

  return { runnersUsed, blockedRunners, items };
}

/** Runs project-wide Tier 1 diagnostic runners in parallel (25s timeout per runner), enforcing execution authorization. */
export async function runProjectDiagnostics(
  projectRoot: string,
  customCommand: string,
  authorization: RunnerExecutionAuthorization,
  runnerIds?: readonly string[],
): Promise<{
  runnersUsed: string[];
  blockedRunners: string[];
  runnerErrors: Array<{ readonly runnerId: string; readonly message: string; readonly timedOut?: boolean }>;
  items: RawDiagnostic[];
}> {
  const detected = await detectProjectRunners(projectRoot, customCommand);
  const authorized = authorizeDiagnosticRunners(detected, authorization);
  const blockedSet = new Set(authorized.blocked);
  const filter = runnerIds !== undefined && runnerIds.length > 0 ? new Set(runnerIds) : null;
  const allow = (id: string): boolean => (filter === null ? true : filter.has(id));

  type RunnerTaskResult = {
    id: string;
    items: RawDiagnostic[];
    error: { readonly runnerId: string; readonly message: string; readonly timedOut?: boolean } | null;
  };
  const wrapTask = (
    id: string,
    promise: Promise<ExecResult>,
    parse: (res: ExecResult) => RawDiagnostic[],
  ): Promise<RunnerTaskResult> =>
    promise.then((res) => {
      const items = parse(res);
      return { id, items, error: detectRunnerError(id, res, items.length) };
    });

  const tasks: Array<Promise<RunnerTaskResult>> = [];
  const blockedRunners: string[] = [];

  // Prefer one primary JS/TS linter automatically; run every requested linter when `runnerIds` is explicitly specified.
  let pickedAutoJsLinter = false;
  if (detected.resolved.biome !== undefined && allow("biome")) {
    pickedAutoJsLinter = true;
    if (blockedSet.has("biome")) {
      blockedRunners.push("biome");
    } else if (authorized.commands.biome !== undefined) {
      const cmd = authorized.commands.biome;
      tasks.push(
        wrapTask(
          "biome",
          runTool(cmd, ["check", "--reporter=rdjson", "--no-errors-on-unmatched", "."], {
            cwd: projectRoot,
            timeoutMs: 25_000,
          }),
          (res) => parseBiomeRdjson(res.stdout),
        ),
      );
    }
  }
  if (detected.resolved.oxlint !== undefined && allow("oxlint") && (filter !== null || !pickedAutoJsLinter)) {
    pickedAutoJsLinter = true;
    if (blockedSet.has("oxlint")) {
      blockedRunners.push("oxlint");
    } else if (authorized.commands.oxlint !== undefined) {
      const cmd = authorized.commands.oxlint;
      tasks.push(
        wrapTask("oxlint", runTool(cmd, ["--format=json", "."], { cwd: projectRoot, timeoutMs: 25_000 }), (res) =>
          parseOxlintJson(res.stdout),
        ),
      );
    }
  }
  if (detected.resolved.eslint !== undefined && allow("eslint") && (filter !== null || !pickedAutoJsLinter)) {
    pickedAutoJsLinter = true;
    if (blockedSet.has("eslint")) {
      blockedRunners.push("eslint");
    } else if (authorized.commands.eslint !== undefined) {
      const cmd = authorized.commands.eslint;
      tasks.push(
        wrapTask("eslint", runTool(cmd, ["--format=json", "."], { cwd: projectRoot, timeoutMs: 25_000 }), (res) =>
          parseEslintJson(res.stdout),
        ),
      );
    }
  }

  if (detected.resolved.ruff !== undefined && allow("ruff")) {
    if (blockedSet.has("ruff")) {
      blockedRunners.push("ruff");
    } else if (authorized.commands.ruff !== undefined) {
      const cmd = authorized.commands.ruff;
      const ruffArgs = [
        "check",
        "--output-format=json",
        "--no-fix",
        "--no-fix-only",
        ...(authorization.allowProjectBinaries && authorization.allowProjectCode ? [] : ["--no-cache", "--isolated"]),
        "--",
        ".",
      ];
      tasks.push(
        wrapTask("ruff", runTool(cmd, ruffArgs, { cwd: projectRoot, timeoutMs: 25_000 }), (res) =>
          parseRuffJson(res.stdout),
        ),
      );
    }
  }

  if (detected.resolved.tsc !== undefined && allow("tsc")) {
    if (blockedSet.has("tsc")) {
      blockedRunners.push("tsc");
    } else if (authorized.commands.tsc !== undefined) {
      const cmd = authorized.commands.tsc;
      tasks.push(
        wrapTask(
          "tsc",
          runTool(cmd, ["--noEmit", "--pretty", "false"], { cwd: projectRoot, timeoutMs: 30_000 }),
          (res) => parseTscOutput(`${res.stdout}\n${res.stderr}`),
        ),
      );
    }
  }

  if (detected.resolved.cargo !== undefined && allow("cargo")) {
    if (blockedSet.has("cargo")) {
      blockedRunners.push("cargo");
    } else if (authorized.commands.cargo !== undefined) {
      const cmd = authorized.commands.cargo;
      tasks.push(
        wrapTask(
          "cargo",
          runTool(cmd, ["check", "--message-format=json"], { cwd: projectRoot, timeoutMs: 45_000 }),
          (res) => parseCargoJson(res.stdout),
        ),
      );
    }
  }

  if (detected.resolved.go !== undefined && allow("go")) {
    if (blockedSet.has("go")) {
      blockedRunners.push("go");
    } else if (authorized.commands.go !== undefined) {
      const cmd = authorized.commands.go;
      tasks.push(
        wrapTask("go", runTool(cmd, ["vet", "./..."], { cwd: projectRoot, timeoutMs: 30_000 }), (res) =>
          parseGoVetOutput(`${res.stdout}\n${res.stderr}`),
        ),
      );
    }
  }

  if (detected.resolved.custom !== undefined && allow("custom")) {
    if (blockedSet.has("custom")) {
      blockedRunners.push("custom");
    } else if (authorized.commands.custom !== undefined) {
      const cmd = authorized.commands.custom;
      const venvSubdir = process.platform === "win32" ? "Scripts" : "bin";
      tasks.push(
        wrapTask(
          "custom",
          runTool(cmd, [], {
            cwd: projectRoot,
            timeoutMs: 30_000,
            shell: true,
            extraPathDirs: [
              join(projectRoot, "node_modules", ".bin"),
              join(projectRoot, ".venv", venvSubdir),
              join(projectRoot, "venv", venvSubdir),
            ],
          }),
          (res) => parseGenericOutput(`${res.stdout}\n${res.stderr}`, "custom"),
        ),
      );
    }
  }

  const settled = await Promise.all(tasks);
  return {
    runnersUsed: settled.map((s) => s.id),
    blockedRunners,
    runnerErrors: settled.map((s) => s.error).filter((e): e is NonNullable<typeof e> => e !== null),
    items: settled.flatMap((s) => s.items),
  };
}
