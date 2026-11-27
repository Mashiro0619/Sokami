// Interactive shell detection and launch-argument resolution for Windows-first PTY terminals.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { SokamiError } from "@sokami/contracts";
import {
  type AvailableTerminalShell,
  TerminalErrorCode,
  type TerminalShellKind,
  type TerminalShellPreference,
} from "./protocol.ts";

export interface ResolvedTerminalShell {
  readonly kind: TerminalShellKind;
  readonly label: string;
  readonly executable: string;
  readonly args: readonly string[];
}

const pathProbeCache = new Map<string, string | null>();

function probeExecutable(name: string): string | null {
  const cached = pathProbeCache.get(name);
  if (cached !== undefined) return cached;
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(cmd, [name], { encoding: "utf8", windowsHide: true, timeout: 2500 });
  const found =
    res.status === 0 && typeof res.stdout === "string"
      ? (res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line !== "") ?? null)
      : null;
  pathProbeCache.set(name, found);
  return found;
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
  return probeExecutable("bash.exe");
}

/** Detects installed interactive shells available on this machine. */
export function detectAvailableShells(): AvailableTerminalShell[] {
  if (process.platform !== "win32") {
    const sh = process.env.SHELL || "/bin/bash";
    return [{ kind: "sh", label: "Shell", executable: sh }];
  }

  const out: AvailableTerminalShell[] = [];
  const pwsh = probeExecutable("pwsh.exe");
  if (pwsh !== null) {
    out.push({ kind: "pwsh", label: "PowerShell 7", executable: pwsh });
  }
  const winPs = probeExecutable("powershell.exe") ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  if (existsSync(winPs)) {
    out.push({ kind: "powershell", label: "Windows PowerShell", executable: winPs });
  }
  const comspec = process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe";
  if (existsSync(comspec)) {
    out.push({ kind: "cmd", label: "命令提示符 (CMD)", executable: comspec });
  }
  const gitBash = findGitBash();
  if (gitBash !== null) {
    out.push({ kind: "git-bash", label: "Git Bash", executable: gitBash });
  }
  const wsl = probeExecutable("wsl.exe");
  if (wsl !== null) {
    out.push({ kind: "wsl", label: "WSL", executable: wsl });
  }
  return out;
}

function argsForShell(kind: TerminalShellKind): readonly string[] {
  switch (kind) {
    case "pwsh":
      return ["-NoLogo"];
    case "powershell":
      return [
        "-NoLogo",
        "-NoExit",
        "-Command",
        "try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
      ];
    case "cmd":
      return ["/K", "chcp 65001 >nul"];
    case "git-bash":
      return ["--login", "-i"];
    case "wsl":
      return [];
    case "sh":
      return ["-l"];
  }
}

/** Resolves the concrete shell executable and interactive launch arguments for a preference. */
export function resolveTerminalShell(preference: TerminalShellPreference): ResolvedTerminalShell {
  const available = detectAvailableShells();
  if (available.length === 0) {
    throw new SokamiError(TerminalErrorCode.shellUnavailable, "No interactive shell is available on this machine");
  }

  if (preference === "auto") {
    const first = available[0];
    if (first === undefined) {
      throw new SokamiError(TerminalErrorCode.shellUnavailable, "No interactive shell is available");
    }
    return { ...first, args: argsForShell(first.kind) };
  }

  const matched = available.find((item) => item.kind === preference);
  if (matched === undefined) {
    throw new SokamiError(TerminalErrorCode.shellUnavailable, `Requested shell "${preference}" is not installed`, {
      details: { preference },
    });
  }
  return { ...matched, args: argsForShell(matched.kind) };
}

/** Builds a clean terminal environment with UTF-8/xterm flags and `ELECTRON_RUN_AS_NODE` stripped case-insensitively. */
export function buildCleanPtyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === "electron_run_as_node") continue;
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.LANG = env.LANG || "en_US.UTF-8";
  return env;
}
