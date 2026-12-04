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
  /** Optional cleanup hook removing temporary `.ps1` wrapper/command files once the process finishes. */
  cleanup?: () => void;
}

interface DetectedShell {
  kind: ResolvedShellKind;
  executable: string;
  displayName: string;
  env?: NodeJS.ProcessEnv;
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

function unlinkQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Already removed or never created.
  }
}

/**
 * Executes a PowerShell command via a two-file UTF-8-BOM `-File` wrapper invoking `& '<user.ps1>'`:
 * 1. Avoids Windows PowerShell 5.1 `-EncodedCommand` bugs (unconditional `#< CLIXML` stderr pollution,
 *    pre-preamble CP936 parse-error Chinese mojibake, and Win32 32 KiB command-line length cap).
 * 2. Prevents `Write-Error` from dumping internal harness wrapper lines.
 * 3. Propagates non-zero native `$LASTEXITCODE` unconditionally (even across `2>&1 | Select-Object`,
 *    `2>&1 | Out-String`, or trailing `;` statements) while keeping exit 0 for native stderr warnings
 *    and explicit `exit 0` overrides, and failing cleanly on cmdlet errors, `Write-Error`, `throw`, and parse errors.
 */
export function buildPowerShellFileInvocation(
  command: string,
  loadProfile = false,
): { args: string[]; cleanup: () => void } {
  const token = randomBytes(8).toString("hex");
  const userScriptPath = join(tmpdir(), `sokami-ps-cmd-${token}.ps1`);
  const wrapperScriptPath = join(tmpdir(), `sokami-ps-run-${token}.ps1`);

  // Append `$global:__sokami_ok = $?` on a fresh line so `& '<user.ps1>'` preserves the user script's own final `$?`
  // (which PowerShell otherwise resets to `$true` on non-terminating errors inside a child script call).
  const userSource = `\uFEFF${command}\n\n$global:__sokami_ok = $?\n`;
  const escapedUserPath = userScriptPath.replaceAll("'", "''");
  const wrapperLines = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "if ($PSVersionTable.PSVersion.Major -ge 7) { $ErrorView = 'ConciseView' }",
    "try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$global:LASTEXITCODE = 0",
    "$global:__sokami_ok = $true",
    "$Error.Clear()",
    `& '${escapedUserPath}'`,
    "$__sokami_outer_ok = $?",
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "if (-not $__sokami_outer_ok -or -not $global:__sokami_ok) {",
    "  $__sokami_non_native = @($Error | Where-Object { $_.FullyQualifiedErrorId -ne 'NativeCommandError' -and $_.FullyQualifiedErrorId -ne 'NativeCommandErrorMessage' })",
    "  if ($__sokami_non_native.Count -gt 0 -or $Error.Count -eq 0) { exit 1 }",
    "}",
    "exit 0",
  ];
  const wrapperSource = `\uFEFF${wrapperLines.join("\n")}\n`;

  writeFileSync(userScriptPath, userSource, "utf8");
  try {
    writeFileSync(wrapperScriptPath, wrapperSource, "utf8");
  } catch (error) {
    unlinkQuietly(userScriptPath);
    throw error;
  }

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    unlinkQuietly(wrapperScriptPath);
    unlinkQuietly(userScriptPath);
  };

  return {
    args: [
      ...(loadProfile ? [] : ["-NoProfile"]),
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      wrapperScriptPath,
    ],
    cleanup,
  };
}

function detectShell(preference: ShellPreference, platform: NodeJS.Platform = process.platform): DetectedShell {
  if (platform !== "win32") {
    const bash = findExecutableOnPath("bash") ?? "/bin/sh";
    return { kind: "bash", executable: bash, displayName: bash };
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
    return { kind: "wsl", executable: wsl, displayName: "WSL" };
  }

  if (preference === "auto" || preference === "pwsh") {
    const pwsh = findExecutableOnPath("pwsh.exe");
    if (pwsh !== null) {
      return { kind: "pwsh", executable: pwsh, displayName: "PowerShell 7" };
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
  return { kind: "powershell", executable: ps51, displayName: "Windows PowerShell 5.1" };
}

/** Detects the active shell binary and constructs process spawn arguments for `command`. */
export function resolveShellInvocation(
  preference: ShellPreference,
  command: string,
  platform: NodeJS.Platform = process.platform,
  options?: { loadProfile?: boolean },
): ShellInvocation {
  const detected = detectShell(preference, platform);
  if (detected.kind === "bash") {
    return {
      kind: "bash",
      executable: detected.executable,
      args: ["-lc", command],
      displayName: detected.displayName,
      ...(detected.env === undefined ? {} : { env: detected.env }),
    };
  }
  if (detected.kind === "wsl") {
    return {
      kind: "wsl",
      executable: detected.executable,
      args: ["bash", "-lc", command],
      displayName: detected.displayName,
    };
  }
  const { args, cleanup } = buildPowerShellFileInvocation(command, options?.loadProfile === true);
  return {
    kind: detected.kind,
    executable: detected.executable,
    args,
    displayName: detected.displayName,
    cleanup,
  };
}

/** Returns a short cached summary of the currently resolved default shell with zero disk I/O. */
export function describeActiveShell(preference: ShellPreference = "auto"): {
  kind: ResolvedShellKind;
  displayName: string;
} {
  try {
    const detected = detectShell(preference);
    return { kind: detected.kind, displayName: detected.displayName };
  } catch {
    if (preference === "git-bash") return { kind: "bash", displayName: "Git Bash" };
    if (preference === "wsl") return { kind: "wsl", displayName: "WSL" };
    if (preference === "pwsh") return { kind: "pwsh", displayName: "PowerShell 7" };
    return { kind: "powershell", displayName: "Windows PowerShell 5.1" };
  }
}
