// Windows-first smart shell resolution (`pwsh` -> `powershell.exe` 5.1 -> Git Bash -> WSL) and UTF-8 command wrapping.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { type ResolvedShellKind, ShellErrorCode, type ShellPreference } from "./protocol.ts";

export interface ShellInvocation {
  kind: ResolvedShellKind;
  executable: string;
  args: string[];
  displayName: string;
  env?: NodeJS.ProcessEnv;
  /** Optional cleanup hook (e.g. removing a temporary `.ps1` file for large or `param`/`using` commands). */
  cleanup?: () => void;
}

const executablePathCache = new Map<string, string | null>();

/** Clears cached PATH lookups (useful in tests). */
export function clearShellDetectCache(): void {
  executablePathCache.clear();
}

function findExecutableOnPath(name: string): string | null {
  const cached = executablePathCache.get(name);
  if (cached !== undefined) return cached;
  const probe = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(probe, [name], { encoding: "utf8", windowsHide: true, timeout: 3000 });
  const resolved =
    result.status === 0 && typeof result.stdout === "string"
      ? (result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line !== "") ?? null)
      : null;
  executablePathCache.set(name, resolved);
  return resolved;
}

function findGitBash(): string | null {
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

// Commands exceeding ~6 KiB (which inflate ~2.7x as UTF-16LE Base64 toward Win32's 32 KiB limit) or containing
// top-level `param()`, `using`, or `#requires` directives execute cleanly via a temporary UTF-8-BOM `.ps1` file.
const PS_INLINE_MAX_CHARS = 6_000;
const PS_TOP_LEVEL_DIRECTIVE_RE = /(?:^|[\r\n])\s*(?:#requires\b|using\s+(?:namespace|module|assembly)\b|param\s*\()/i;

const PS_PREAMBLE = [
  "$ErrorActionPreference = 'Continue'",
  "$ProgressPreference = 'SilentlyContinue'",
  "try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$global:LASTEXITCODE = 0",
];

// Only treat `$LASTEXITCODE` as failure when `$?` is false (fixes `cmd /c exit 1; Write-Output ok` false failures
// while still propagating `cmd /c 'exit 7'` exact exit code 7!).
const PS_EPILOGUE = [
  "$__sokami_ok = $?",
  "if (-not $__sokami_ok) {",
  "  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
  "  exit 1",
  "}",
  "exit 0",
];

/**
 * Wraps a PowerShell command with `-OutputFormat Text`, UTF-8 stdio encoding (no BOM), `$ProgressPreference = 'SilentlyContinue'`,
 * and PS 5.1 native `$LASTEXITCODE` preservation, encoded as UTF-16LE Base64 for `-EncodedCommand`.
 */
export function buildPowerShellEncodedArgs(command: string): string[] {
  const wrapped = [...PS_PREAMBLE, command, ...PS_EPILOGUE].join("\n");
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded];
}

function buildPowerShellArgsWithTempFileFallback(command: string): { args: string[]; cleanup?: () => void } {
  if (command.length <= PS_INLINE_MAX_CHARS && !PS_TOP_LEVEL_DIRECTIVE_RE.test(command)) {
    return { args: buildPowerShellEncodedArgs(command) };
  }
  const scriptPath = join(tmpdir(), `sokami-ps-${randomBytes(8).toString("hex")}.ps1`);
  // Write UTF-8 with BOM so Windows PowerShell 5.1 always decodes non-ASCII script source as UTF-8.
  writeFileSync(scriptPath, `\uFEFF${command}`, "utf8");
  const escapedPath = scriptPath.replaceAll("'", "''");
  const launcher = [...PS_PREAMBLE, `& '${escapedPath}'`, ...PS_EPILOGUE].join("\n");
  const encoded = Buffer.from(launcher, "utf16le").toString("base64");
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      unlinkSync(scriptPath);
    } catch {
      // Already removed.
    }
  };
  return {
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      encoded,
    ],
    cleanup,
  };
}

/** Detects the active shell binary and constructs process spawn arguments for `command`. */
export function resolveShellInvocation(
  preference: ShellPreference,
  command: string,
  platform: NodeJS.Platform = process.platform,
): ShellInvocation {
  if (platform !== "win32") {
    const bash = findExecutableOnPath("bash") ?? "/bin/sh";
    return { kind: "bash", executable: bash, args: ["-lc", command], displayName: bash };
  }

  if (preference === "git-bash") {
    const bash = findGitBash();
    if (bash === null) {
      throw new SokamiError(
        ShellErrorCode.shellUnavailable,
        "Configured shell 'git-bash' was not found. Install Git for Windows or switch shell preference to 'auto'.",
      );
    }
    return {
      kind: "bash",
      executable: bash,
      args: ["-lc", command],
      displayName: "Git Bash",
      // Prevent Git Bash login shell from `cd $HOME` away from requested cwd.
      env: { ...process.env, CHERE_INVOKING: "1" },
    };
  }

  if (preference === "wsl") {
    const wsl = findExecutableOnPath("wsl.exe");
    if (wsl === null) {
      throw new SokamiError(
        ShellErrorCode.shellUnavailable,
        "Configured shell 'wsl' was not found. Install WSL or switch shell preference to 'auto'.",
      );
    }
    return { kind: "wsl", executable: wsl, args: ["bash", "-lc", command], displayName: "WSL" };
  }

  if (preference === "auto" || preference === "pwsh") {
    const pwsh = findExecutableOnPath("pwsh.exe");
    if (pwsh !== null) {
      const { args, cleanup } = buildPowerShellArgsWithTempFileFallback(command);
      return {
        kind: "pwsh",
        executable: pwsh,
        args,
        displayName: "PowerShell 7",
        ...(cleanup === undefined ? {} : { cleanup }),
      };
    }
    if (preference === "pwsh") {
      throw new SokamiError(
        ShellErrorCode.shellUnavailable,
        "Configured shell 'pwsh' (PowerShell 7) was not found. Install PowerShell 7 or switch shell preference to 'auto'.",
      );
    }
  }

  const ps51 =
    findExecutableOnPath("powershell.exe") ??
    `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const { args, cleanup } = buildPowerShellArgsWithTempFileFallback(command);
  return {
    kind: "powershell",
    executable: ps51,
    args,
    displayName: "Windows PowerShell 5.1",
    ...(cleanup === undefined ? {} : { cleanup }),
  };
}

/** Returns a short static summary of the currently resolved default shell for system/environment context. */
export function describeActiveShell(preference: ShellPreference = "auto"): {
  kind: ResolvedShellKind;
  displayName: string;
} {
  try {
    const resolved = resolveShellInvocation(preference, "");
    resolved.cleanup?.();
    return { kind: resolved.kind, displayName: resolved.displayName };
  } catch {
    if (preference === "git-bash") return { kind: "bash", displayName: "Git Bash" };
    if (preference === "wsl") return { kind: "wsl", displayName: "WSL" };
    if (preference === "pwsh") return { kind: "pwsh", displayName: "PowerShell 7" };
    return { kind: "powershell", displayName: "Windows PowerShell 5.1" };
  }
}
