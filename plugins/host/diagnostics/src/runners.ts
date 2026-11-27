// Tier 1 static diagnostic runner discovery and safe subprocess execution.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
import type { DiagnosticRunnerInfo } from "./protocol.ts";

const execFileAsync = promisify(execFile);

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const BIOME_EXTS = new Set([...JS_TS_EXTS, ".json", ".jsonc", ".css"]);
const PY_EXTS = new Set([".py", ".pyi"]);

const pathBinCache = new Map<string, string | null>();

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveProjectOrPathBin(bin: string, projectRoot: string): Promise<string | null> {
  // 1. Project-local `node_modules/.bin`.
  const localNames = process.platform === "win32" ? [`${bin}.cmd`, `${bin}.exe`, bin] : [bin];
  for (const name of localNames) {
    const candidate = join(projectRoot, "node_modules", ".bin", name);
    if (await fileExists(candidate)) return candidate;
  }

  // 2. Cached PATH lookup (only already-installed binaries).
  if (pathBinCache.has(bin)) return pathBinCache.get(bin) ?? null;

  const tool = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(tool, [bin], { timeout: 2500, windowsHide: true });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    const resolved = first ?? null;
    pathBinCache.set(bin, resolved);
    return resolved;
  } catch {
    pathBinCache.set(bin, null);
    return null;
  }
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

const NODE_CMD_SHIM_RE = /(?:node(?:\.exe)?"?\s+)"(?:%~dp0|%dp0%)\\([^"]+)"\s+%\*/i;
const EXE_CMD_SHIM_RE = /"(?:%~dp0|%dp0%)\\([^"]+\.exe)"\s+%\*/i;
const UNSAFE_CMD_ARG_RE = /["%\r\n\0]/;

function quoteCmdArg(value: string): string {
  return `"${value}"`;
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

    const nodeMatch = NODE_CMD_SHIM_RE.exec(text);
    if (nodeMatch?.[1] !== undefined) {
      const scriptPath = resolve(binDir, nodeMatch[1]);
      if (existsSync(scriptPath)) {
        const localNode = join(binDir, "node.exe");
        const nodeExe = existsSync(localNode) ? localNode : process.execPath;
        const env =
          nodeExe === process.execPath && "electron" in process.versions
            ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
            : undefined;
        return {
          command: nodeExe,
          args: [scriptPath, ...args],
          ...(env !== undefined ? { env } : {}),
        };
      }
    }

    const exeMatch = EXE_CMD_SHIM_RE.exec(text);
    if (exeMatch?.[1] !== undefined) {
      const exePath = resolve(binDir, exeMatch[1]);
      if (existsSync(exePath)) {
        return { command: exePath, args };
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
    args: ["/d", "/s", "/c", `"${line}"`],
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
  options: { cwd: string; timeoutMs: number; shell?: boolean },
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

  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(spawnCmd, [...spawnArgs], {
      cwd: options.cwd,
      ...(spawnEnv !== undefined ? { env: spawnEnv } : {}),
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

export interface DetectedRunners {
  readonly infos: readonly DiagnosticRunnerInfo[];
  readonly commands: Readonly<Record<string, string>>;
  readonly hasTsConfig: boolean;
  readonly hasCargoToml: boolean;
  readonly hasGoMod: boolean;
}

/** Detects which Tier 1 diagnostic runners are installed and relevant for `projectRoot`. */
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

  const commands: Record<string, string> = {};
  if (biome !== null) commands.biome = biome;
  if (oxlint !== null) commands.oxlint = oxlint;
  if (eslint !== null) commands.eslint = eslint;
  if (ruff !== null) commands.ruff = ruff;
  if (tsc !== null && hasTsConfig) commands.tsc = tsc;
  if (cargo !== null && hasCargoToml) commands.cargo = cargo;
  if (go !== null && hasGoMod) commands.go = go;
  if (customCommand.trim() !== "") commands.custom = customCommand.trim();

  const infos: DiagnosticRunnerInfo[] = [
    {
      id: "biome",
      name: "Biome",
      scope: "file",
      available: biome !== null,
      ...(biome !== null ? { command: biome } : {}),
    },
    {
      id: "oxlint",
      name: "Oxlint",
      scope: "file",
      available: oxlint !== null,
      ...(oxlint !== null ? { command: oxlint } : {}),
    },
    {
      id: "eslint",
      name: "ESLint",
      scope: "file",
      available: eslint !== null,
      ...(eslint !== null ? { command: eslint } : {}),
    },
    { id: "ruff", name: "Ruff", scope: "file", available: ruff !== null, ...(ruff !== null ? { command: ruff } : {}) },
    {
      id: "tsc",
      name: "TypeScript (tsc)",
      scope: "project",
      available: tsc !== null && hasTsConfig,
      ...(tsc !== null && hasTsConfig ? { command: tsc } : {}),
    },
    {
      id: "cargo",
      name: "Cargo Check",
      scope: "project",
      available: cargo !== null && hasCargoToml,
      ...(cargo !== null && hasCargoToml ? { command: cargo } : {}),
    },
    {
      id: "go",
      name: "Go Vet",
      scope: "project",
      available: go !== null && hasGoMod,
      ...(go !== null && hasGoMod ? { command: go } : {}),
    },
  ];

  if (customCommand.trim() !== "") {
    infos.push({
      id: "custom",
      name: "Custom",
      scope: "project",
      available: true,
      command: customCommand.trim(),
    });
  }

  return { infos, commands, hasTsConfig, hasCargoToml, hasGoMod };
}

/** Runs fast single-file Tier 1 runners for a modified file (6s timeout per runner). */
export async function runFastFileDiagnostics(
  projectRoot: string,
  absFilePath: string,
  customCommand: string,
): Promise<{ runnersUsed: string[]; items: RawDiagnostic[] }> {
  const ext = extname(absFilePath).toLowerCase();
  const relFile = relative(projectRoot, absFilePath);
  const detected = await detectProjectRunners(projectRoot, customCommand);
  const runnersUsed: string[] = [];
  const items: RawDiagnostic[] = [];

  if (BIOME_EXTS.has(ext) && detected.commands.biome !== undefined) {
    runnersUsed.push("biome");
    const res = await runTool(
      detected.commands.biome,
      ["check", "--reporter=rdjson", "--no-errors-on-unmatched", relFile],
      { cwd: projectRoot, timeoutMs: 6000 },
    );
    items.push(...parseBiomeRdjson(res.stdout));
  } else if (JS_TS_EXTS.has(ext) && detected.commands.oxlint !== undefined) {
    runnersUsed.push("oxlint");
    const res = await runTool(detected.commands.oxlint, ["--format=json", relFile], {
      cwd: projectRoot,
      timeoutMs: 6000,
    });
    items.push(...parseOxlintJson(res.stdout));
  } else if (JS_TS_EXTS.has(ext) && detected.commands.eslint !== undefined) {
    runnersUsed.push("eslint");
    const res = await runTool(detected.commands.eslint, ["--format=json", relFile], {
      cwd: projectRoot,
      timeoutMs: 8000,
    });
    items.push(...parseEslintJson(res.stdout));
  }

  if (PY_EXTS.has(ext) && detected.commands.ruff !== undefined) {
    runnersUsed.push("ruff");
    const res = await runTool(detected.commands.ruff, ["check", "--output-format=json", relFile], {
      cwd: projectRoot,
      timeoutMs: 6000,
    });
    items.push(...parseRuffJson(res.stdout));
  }

  return { runnersUsed, items };
}

/** Runs project-wide Tier 1 diagnostic runners in parallel (25s timeout per runner). */
export async function runProjectDiagnostics(
  projectRoot: string,
  customCommand: string,
  runnerIds?: readonly string[],
): Promise<{ runnersUsed: string[]; items: RawDiagnostic[] }> {
  const detected = await detectProjectRunners(projectRoot, customCommand);
  const filter = runnerIds !== undefined && runnerIds.length > 0 ? new Set(runnerIds) : null;
  const allow = (id: string): boolean => (filter === null ? true : filter.has(id));

  const tasks: Array<Promise<{ id: string; items: RawDiagnostic[] }>> = [];

  // Prefer one primary JS/TS linter automatically; run every requested linter when `runnerIds` is explicitly specified.
  let pickedAutoJsLinter = false;
  if (detected.commands.biome !== undefined && allow("biome")) {
    pickedAutoJsLinter = true;
    const cmd = detected.commands.biome;
    tasks.push(
      runTool(cmd, ["check", "--reporter=rdjson", "--no-errors-on-unmatched", "."], {
        cwd: projectRoot,
        timeoutMs: 25_000,
      }).then((res) => ({ id: "biome", items: parseBiomeRdjson(res.stdout) })),
    );
  }
  if (detected.commands.oxlint !== undefined && allow("oxlint") && (filter !== null || !pickedAutoJsLinter)) {
    pickedAutoJsLinter = true;
    const cmd = detected.commands.oxlint;
    tasks.push(
      runTool(cmd, ["--format=json", "."], { cwd: projectRoot, timeoutMs: 25_000 }).then((res) => ({
        id: "oxlint",
        items: parseOxlintJson(res.stdout),
      })),
    );
  }
  if (detected.commands.eslint !== undefined && allow("eslint") && (filter !== null || !pickedAutoJsLinter)) {
    const cmd = detected.commands.eslint;
    tasks.push(
      runTool(cmd, ["--format=json", "."], { cwd: projectRoot, timeoutMs: 25_000 }).then((res) => ({
        id: "eslint",
        items: parseEslintJson(res.stdout),
      })),
    );
  }

  if (detected.commands.ruff !== undefined && allow("ruff")) {
    const cmd = detected.commands.ruff;
    tasks.push(
      runTool(cmd, ["check", "--output-format=json", "."], { cwd: projectRoot, timeoutMs: 25_000 }).then((res) => ({
        id: "ruff",
        items: parseRuffJson(res.stdout),
      })),
    );
  }

  if (detected.commands.tsc !== undefined && allow("tsc")) {
    const cmd = detected.commands.tsc;
    tasks.push(
      runTool(cmd, ["--noEmit", "--pretty", "false"], { cwd: projectRoot, timeoutMs: 30_000 }).then((res) => ({
        id: "tsc",
        items: parseTscOutput(`${res.stdout}\n${res.stderr}`),
      })),
    );
  }

  if (detected.commands.cargo !== undefined && allow("cargo")) {
    const cmd = detected.commands.cargo;
    tasks.push(
      runTool(cmd, ["check", "--message-format=json"], { cwd: projectRoot, timeoutMs: 45_000 }).then((res) => ({
        id: "cargo",
        items: parseCargoJson(res.stdout),
      })),
    );
  }

  if (detected.commands.go !== undefined && allow("go")) {
    const cmd = detected.commands.go;
    tasks.push(
      runTool(cmd, ["vet", "./..."], { cwd: projectRoot, timeoutMs: 30_000 }).then((res) => ({
        id: "go",
        items: parseGoVetOutput(`${res.stdout}\n${res.stderr}`),
      })),
    );
  }

  if (detected.commands.custom !== undefined && allow("custom")) {
    const cmd = detected.commands.custom;
    tasks.push(
      runTool(cmd, [], { cwd: projectRoot, timeoutMs: 30_000, shell: true }).then((res) => ({
        id: "custom",
        items: parseGenericOutput(`${res.stdout}\n${res.stderr}`, "custom"),
      })),
    );
  }

  const settled = await Promise.all(tasks);
  return {
    runnersUsed: settled.map((s) => s.id),
    items: settled.flatMap((s) => s.items),
  };
}
