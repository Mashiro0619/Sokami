// Windows-first smart shell resolution (`pwsh` -> `powershell.exe` 5.1 -> Git Bash -> WSL) and UTF-8 command wrapping.

import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { findExecutableOnPath, findGitBash } from "@sokami/process-tree";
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
  cwd?: string,
  tempDir?: string,
): { args: string[]; cleanup: () => void } {
  const token = randomBytes(8).toString("hex");
  const baseDir = tempDir !== undefined && tempDir !== "" ? tempDir : tmpdir();
  const userScriptPath = join(baseDir, `sokami-ps-cmd-${token}.ps1`);
  const wrapperScriptPath = join(baseDir, `sokami-ps-run-${token}.ps1`);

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
    ...(loadProfile && cwd !== undefined && cwd !== ""
      ? [`Set-Location -LiteralPath '${cwd.replaceAll("'", "''")}'`]
      : []),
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
      // Prevent Git Bash login shell from `cd $HOME` away from requested cwd (merged atop `scrubbedChildEnv` in jobs.ts).
      env: { CHERE_INVOKING: "1" },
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

/** Parses a Windows WSL2 UNC path (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`) for `-d` / `--cd`. */
export function parseWslCwd(cwd: string | undefined): { readonly distro: string; readonly linuxPath: string } | null {
  if (cwd === undefined || cwd === "") return null;
  const m = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:[\\/](.*))?$/iu.exec(cwd);
  if (m === null) return null;
  const distro = m[1] ?? "";
  if (distro === "." || distro === "..") return null;
  const rawRest = (m[2] ?? "").replace(/\\/gu, "/");
  const normalized = posix.normalize(`/${rawRest}`).replace(/\/+$/u, "");
  return { distro, linuxPath: normalized === "" ? "/" : normalized };
}

/** Detects the active shell binary and constructs process spawn arguments for `command`. */
export function resolveShellInvocation(
  preference: ShellPreference,
  command: string,
  platform: NodeJS.Platform = process.platform,
  options?: { loadProfile?: boolean; cwd?: string; tempDir?: string },
): ShellInvocation {
  const wslCwd = platform === "win32" ? parseWslCwd(options?.cwd) : null;
  // Always route WSL2 UNC working directories through `wsl.exe -d <distro> --cd <linuxPath>` regardless of preference.
  const effectivePref: ShellPreference = wslCwd !== null ? "wsl" : preference;
  const detected = detectShell(effectivePref, platform);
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
    const wslArgs =
      wslCwd !== null
        ? ["-d", wslCwd.distro, "--cd", wslCwd.linuxPath, "--", "bash", "-lc", command]
        : ["bash", "-lc", command];
    return {
      kind: "wsl",
      executable: detected.executable,
      args: wslArgs,
      displayName: wslCwd !== null ? `WSL (${wslCwd.distro})` : detected.displayName,
    };
  }
  const { args, cleanup } = buildPowerShellFileInvocation(
    command,
    options?.loadProfile === true,
    options?.cwd,
    options?.tempDir,
  );
  return {
    kind: detected.kind,
    executable: detected.executable,
    args,
    displayName: detected.displayName,
    cleanup,
  };
}

/** Returns a short cached summary of the currently resolved default shell with zero disk I/O. */
export function describeActiveShell(
  preference: ShellPreference = "auto",
  cwd?: string,
): {
  kind: ResolvedShellKind;
  displayName: string;
} {
  if (process.platform === "win32") {
    const wslCwd = parseWslCwd(cwd);
    if (wslCwd !== null) {
      return { kind: "wsl", displayName: `WSL (${wslCwd.distro})` };
    }
  }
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
