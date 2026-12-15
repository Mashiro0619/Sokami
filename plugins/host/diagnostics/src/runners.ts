// Tier 1 static diagnostic runner discovery and safe subprocess execution.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import {
  attachProcessTreeGuard,
  buildSafePathEnv,
  projectLocalBinDirs,
  resolveProjectOrPathBinary,
  resolveSafeSubprocessLaunch,
  scrubbedChildEnv,
} from "@sokami/process-tree";
import { isWithinPath } from "@sokami/text-io";
import {
  emptyReportIsValid,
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
import type { DiagnosticRunnerError, DiagnosticRunnerInfo, DiagnosticRunnerOrigin } from "./protocol.ts";

export { buildSafePathEnv as buildSafeDiagnosticEnv, resolveSafeSubprocessLaunch };

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const BIOME_EXTS = new Set([...JS_TS_EXTS, ".json", ".jsonc", ".css"]);
const PY_EXTS = new Set([".py", ".pyi"]);
/** Runners that load/execute project-controlled JS/TS plugins, build scripts, compiler plugins, or shell commands even when invoked from PATH. */
const PROJECT_CODE_EXECUTING_RUNNERS = new Set(["oxlint", "eslint", "tsc", "cargo", "go", "custom"]);

const pathBinCache = new Map<string, string | null>();

const isInsideProjectRoot = (projectRoot: string, candidatePath: string): boolean =>
  isWithinPath(candidatePath, projectRoot, { canonicalize: true });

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
  const hit = await resolveProjectOrPathBinary(bin, projectRoot, pathBinCache);
  if (hit === null) return null;
  // Classify any PATH hit residing inside `projectRoot` as project-local so trust checks still apply.
  const origin: DiagnosticRunnerOrigin =
    hit.source === "local" || isInsideProjectRoot(projectRoot, hit.command) ? "project" : "path";
  return { command: hit.command, origin };
}

interface ExecResult {
  readonly code: number | null;
  readonly truncated?: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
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

/** A nonzero status can be a finding only for expected runner statuses and usable diagnostics. */
export function detectRunnerError(
  runnerId: string,
  res: ExecResult,
  parsedCount: number,
): DiagnosticRunnerError | null {
  if (res.timedOut) return { runnerId, message: "execution timed out", timedOut: true };
  if (res.truncated) return { runnerId, message: "output limit exceeded", kind: "truncated" };
  if (res.code === null) return { runnerId, message: "process terminated without an exit code", kind: "interrupted" };
  if (res.code !== 0) {
    const findings =
      (res.code === 1 && ["biome", "eslint", "oxlint", "ruff", "tsc", "go"].includes(runnerId)) ||
      (runnerId === "tsc" && res.code === 2) ||
      (runnerId === "cargo" && res.code === 101);
    if (findings && parsedCount > 0) return null;
    const detail = (res.stderr.trim() || res.stdout.trim()).replace(/\s+/g, " ").slice(0, 240);
    return { runnerId, message: detail || `exited with code ${res.code}`, kind: "exit" };
  }
  if (!parsedCount && !emptyReportIsValid(runnerId, res.stdout))
    return { runnerId, message: "invalid diagnostic output", kind: "parse" };
  return null;
}

function runnerOutcome(runnerId: string, result: ExecResult, parse: (result: ExecResult) => RawDiagnostic[]) {
  let items: RawDiagnostic[] = [];
  if (!result.truncated && !result.timedOut) {
    try {
      items = parse(result);
    } catch (error) {
      return {
        items: [],
        error: { runnerId, kind: "parse" as const, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }
  const error = detectRunnerError(runnerId, result, items.length);
  return { items: error ? [] : items, error };
}

async function runTool(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    shell?: boolean;
    extraPathDirs?: readonly string[];
    signal?: AbortSignal | undefined;
  },
): Promise<ExecResult> {
  if (options.signal?.aborted) return { code: null, stdout: "", stderr: "", timedOut: false };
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

  const scrubbedBase = scrubbedChildEnv(
    process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : undefined,
    spawnEnv ?? buildSafePathEnv(),
  );
  const finalEnv =
    options.extraPathDirs !== undefined && options.extraPathDirs.length > 0
      ? prependPathDirs(scrubbedBase, options.extraPathDirs)
      : scrubbedBase;

  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(spawnCmd, [...spawnArgs], {
      cwd: options.cwd,
      env: finalEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: useExplicitShell,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const guard = attachProcessTreeGuard(child.pid, {
      isExited: () => child.exitCode !== null || child.signalCode !== null,
    });

    const cancel = () => guard.terminate();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 4 * 1024 * 1024;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      guard.terminate();
    }, options.timeoutMs);
    timer.unref?.();

    let truncated = false;
    const append = (chunks: Buffer[]) => (chunk: Buffer) => {
      const remaining = maxBytes - totalBytes;
      if (chunk.length > remaining) truncated = true;
      if (remaining <= 0) return;
      const piece = chunk.subarray(0, remaining);
      chunks.push(piece);
      totalBytes += piece.length;
    };
    child.stdout.on("data", append(stdoutChunks));
    child.stderr.on("data", append(stderrChunks));
    child.on("error", (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      guard.close();
      resolvePromise({ code: 1, stdout: "", stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      guard.close();
      resolvePromise({
        code,
        truncated,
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
  const record = (id: string, hit: ResolvedBinary | null, condition = true): DiagnosticRunnerInfo["requiresTrust"] => {
    if (hit === null || !condition) return undefined;
    const requiresTrust = runnerRequiresTrust(id, hit.origin);
    resolved[id] = { command: hit.command, origin: hit.origin, requiresTrust };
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

  return { infos, resolved };
}

function buildRuffArgs(authorization: RunnerExecutionAuthorization, target: string): string[] {
  return [
    "check",
    "--output-format=json",
    "--no-fix",
    "--no-fix-only",
    ...(authorization.allowProjectBinaries && authorization.allowProjectCode ? [] : ["--no-cache", "--isolated"]),
    "--",
    target,
  ];
}

const BIOME_CONFIG_FILES = ["biome.json", "biome.jsonc"] as const;
const OXLINT_CONFIG_FILES = [".oxlintrc.json", "oxlint.json"] as const;
const ESLINT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
] as const;

async function hasAnyFile(root: string, candidates: readonly string[]): Promise<boolean> {
  const hits = await Promise.all(candidates.map((name) => fileExists(join(root, name))));
  return hits.some(Boolean);
}

/**
 * Ranks available JS/TS linters by project configuration & local installation so a global PATH `biome`
 * never hijacks an ESLint/Oxlint repository (F-P1-50).
 */
export async function rankJsLinterOrder(
  projectRoot: string,
  resolved: Readonly<Record<string, ResolvedRunnerEntry>>,
): Promise<Array<"biome" | "oxlint" | "eslint">> {
  const [hasBiomeCfg, hasOxlintCfg, hasEslintCfg] = await Promise.all([
    hasAnyFile(projectRoot, BIOME_CONFIG_FILES),
    hasAnyFile(projectRoot, OXLINT_CONFIG_FILES),
    hasAnyFile(projectRoot, ESLINT_CONFIG_FILES),
  ]);
  const candidates: Array<{
    readonly id: "biome" | "oxlint" | "eslint";
    readonly hasCfg: boolean;
    readonly baseOrder: number;
  }> = [
    { id: "biome", hasCfg: hasBiomeCfg, baseOrder: 0 },
    { id: "oxlint", hasCfg: hasOxlintCfg, baseOrder: 1 },
    { id: "eslint", hasCfg: hasEslintCfg, baseOrder: 2 },
  ];
  return candidates
    .filter((c) => resolved[c.id] !== undefined)
    .sort((a, b) => {
      const aEntry = resolved[a.id];
      const bEntry = resolved[b.id];
      const score = (hasCfg: boolean, entry: ResolvedRunnerEntry | undefined): number => {
        const local = entry?.origin === "project" ? 1 : 0;
        return (hasCfg ? 4 : 0) + local * 2;
      };
      return score(b.hasCfg, bEntry) - score(a.hasCfg, aEntry) || a.baseOrder - b.baseOrder;
    })
    .map((c) => c.id);
}

/** Detects solution-style `tsconfig.json` (`files: []` + non-empty `references`) requiring `tsc -b --noEmit` (F-P1-50). */
export async function isSolutionTsConfig(projectRoot: string): Promise<boolean> {
  try {
    const raw = await readFile(join(projectRoot, "tsconfig.json"), "utf8");
    // Strip JS line/block comments and trailing commas for JSONC parsing.
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,\s*([}\]])/g, "$1");
    const parsed = JSON.parse(stripped) as { files?: unknown; references?: unknown };
    return (
      Array.isArray(parsed.references) &&
      parsed.references.length > 0 &&
      Array.isArray(parsed.files) &&
      parsed.files.length === 0
    );
  } catch {
    return false;
  }
}

/** Runs fast single-file Tier 1 runners for a modified file (6s timeout per runner), enforcing execution authorization. */
export async function runFastFileDiagnostics(
  projectRoot: string,
  absFilePath: string,
  customCommand: string,
  authorization: RunnerExecutionAuthorization,
  signal?: AbortSignal,
): Promise<{
  runnersUsed: string[];
  blockedRunners: string[];
  items: RawDiagnostic[];
  runnerErrors?: DiagnosticRunnerError[];
}> {
  const ext = extname(absFilePath).toLowerCase();
  const relFile = safeCliFileTarget(relative(projectRoot, absFilePath));
  const detected = await detectProjectRunners(projectRoot, customCommand);
  const authorized = authorizeDiagnosticRunners(detected, authorization);
  const blockedSet = new Set(authorized.blocked);
  const runnersUsed: string[] = [];
  const blockedRunners: string[] = [];
  const items: RawDiagnostic[] = [];
  const runnerErrors: DiagnosticRunnerError[] = [];

  const runOne = async (
    id: keyof typeof detected.resolved,
    args: string[],
    timeoutMs: number,
    parse: (res: ExecResult) => RawDiagnostic[],
  ): Promise<void> => {
    if (blockedSet.has(id)) {
      blockedRunners.push(id);
      return;
    }
    const cmd = authorized.commands[id];
    if (cmd === undefined) return;
    runnersUsed.push(id);
    const outcome = runnerOutcome(id, await runTool(cmd, args, { cwd: projectRoot, timeoutMs, signal }), parse);
    if (outcome.error) runnerErrors.push({ ...outcome.error, filePath: absFilePath });
    else items.push(...outcome.items);
  };

  const jsOrder = await rankJsLinterOrder(projectRoot, detected.resolved);
  for (const linter of jsOrder) {
    if (linter === "biome" && BIOME_EXTS.has(ext)) {
      await runOne("biome", ["check", "--reporter=rdjson", "--no-errors-on-unmatched", "--", relFile], 6000, (res) =>
        parseBiomeRdjson(res.stdout, absFilePath),
      );
      break;
    }
    if (linter === "oxlint" && JS_TS_EXTS.has(ext)) {
      await runOne("oxlint", ["--format=json", "--", relFile], 6000, (res) => parseOxlintJson(res.stdout));
      break;
    }
    if (linter === "eslint" && JS_TS_EXTS.has(ext)) {
      await runOne("eslint", ["--format=json", "--", relFile], 8000, (res) => parseEslintJson(res.stdout));
      break;
    }
  }
  if (PY_EXTS.has(ext) && detected.resolved.ruff !== undefined) {
    await runOne("ruff", buildRuffArgs(authorization, relFile), 6000, (res) => parseRuffJson(res.stdout));
  }

  return { runnersUsed, blockedRunners, items, runnerErrors };
}

/** Runs project-wide Tier 1 diagnostic runners in parallel (25s timeout per runner), enforcing execution authorization. */
export async function runProjectDiagnostics(
  projectRoot: string,
  customCommand: string,
  authorization: RunnerExecutionAuthorization,
  control: { signal: AbortSignal; schedule: (task: () => Promise<ExecResult>) => Promise<ExecResult> },
  runnerIds?: readonly string[],
): Promise<{
  runnersUsed: string[];
  blockedRunners: string[];
  runnerErrors: DiagnosticRunnerError[];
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
    error: DiagnosticRunnerError | null;
  };
  const tasks: Array<Promise<RunnerTaskResult>> = [];
  const blockedRunners: string[] = [];

  const enqueue = (
    id: keyof typeof detected.resolved,
    args: string[],
    opts: { timeoutMs: number; shell?: boolean; extraPathDirs?: string[] },
    parse: (res: ExecResult) => RawDiagnostic[],
  ): boolean => {
    if (detected.resolved[id] === undefined || !allow(id)) return false;
    if (blockedSet.has(id)) {
      blockedRunners.push(id);
      return true;
    }
    const cmd = authorized.commands[id];
    if (cmd !== undefined) {
      tasks.push(
        control
          .schedule(() => runTool(cmd, args, { cwd: projectRoot, ...opts, signal: control.signal }))
          .then((res) => {
            return { id, ...runnerOutcome(id, res, parse) };
          }),
      );
    }
    return true;
  };

  // Prefer one primary JS/TS linter ranked by project config/local install; run every requested linter when `runnerIds` is specified (F-P1-50).
  const [jsOrder, solutionTs] = await Promise.all([
    rankJsLinterOrder(projectRoot, detected.resolved),
    detected.resolved.tsc !== undefined ? isSolutionTsConfig(projectRoot) : Promise.resolve(false),
  ]);
  let pickedAutoJsLinter = false;
  for (const linter of jsOrder) {
    if (filter === null && pickedAutoJsLinter) break;
    if (linter === "biome") {
      pickedAutoJsLinter =
        enqueue(
          "biome",
          ["check", "--reporter=rdjson", "--no-errors-on-unmatched", "."],
          { timeoutMs: 25_000 },
          (res) => parseBiomeRdjson(res.stdout),
        ) || pickedAutoJsLinter;
    } else if (linter === "oxlint") {
      pickedAutoJsLinter =
        enqueue("oxlint", ["--format=json", "."], { timeoutMs: 25_000 }, (res) => parseOxlintJson(res.stdout)) ||
        pickedAutoJsLinter;
    } else if (linter === "eslint") {
      pickedAutoJsLinter =
        enqueue("eslint", ["--format=json", "."], { timeoutMs: 25_000 }, (res) => parseEslintJson(res.stdout)) ||
        pickedAutoJsLinter;
    }
  }
  enqueue("ruff", buildRuffArgs(authorization, "."), { timeoutMs: 25_000 }, (res) => parseRuffJson(res.stdout));
  const tscArgs = solutionTs ? ["-b", "--noEmit", "--pretty", "false"] : ["--noEmit", "--pretty", "false"];
  enqueue("tsc", tscArgs, { timeoutMs: 30_000 }, (res) => parseTscOutput(`${res.stdout}\n${res.stderr}`));
  enqueue("cargo", ["check", "--message-format=json"], { timeoutMs: 45_000 }, (res) => parseCargoJson(res.stdout));
  enqueue("go", ["vet", "./..."], { timeoutMs: 30_000 }, (res) => parseGoVetOutput(`${res.stdout}\n${res.stderr}`));
  enqueue("custom", [], { timeoutMs: 30_000, shell: true, extraPathDirs: projectLocalBinDirs(projectRoot) }, (res) =>
    parseGenericOutput(`${res.stdout}\n${res.stderr}`, "custom"),
  );

  const settled = await Promise.all(tasks);
  return {
    runnersUsed: settled.map((s) => s.id),
    blockedRunners,
    runnerErrors: settled.map((s) => s.error).filter((e): e is NonNullable<typeof e> => e !== null),
    items: settled.flatMap((s) => s.items),
  };
}
