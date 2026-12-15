// Hardened system `git` subprocess runner (non-interactive, unquoted UTF-8 paths, optional lock-free reads, stdin patch piping).

import { spawn, spawnSync } from "node:child_process";
import { attachProcessTreeGuard, buildSafePathEnv, findExecutableOnPath, scrubbedChildEnv } from "@sokami/process-tree";

function resolveGitBinary(): string {
  return findExecutableOnPath("git") ?? "git";
}

export interface GitRunOptions {
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
  readonly readOnly?: boolean;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** Consume stdout incrementally. The caller owns its output budget, stderr remains bounded. */
  readonly onStdout?: (chunk: Buffer) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface GitRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const REMOTE_GIT_SUBCOMMANDS = new Set(["fetch", "pull", "push", "clone", "ls-remote", "submodule"]);

function firstGitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-c" || arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return "";
}

function hasConfiguredCoreSshCommand(gitBin: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const res = spawnSync(
      gitBin,
      ["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "config", "--get", "core.sshCommand"],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
      },
    );
    return res.status === 0 && (res.stdout ?? "").trim() !== "";
  } catch {
    return false;
  }
}

/**
 * Strips ambient `GIT_*` / `SSH_ASKPASS*` environment variables that can hijack repo paths, config, hooks,
 * or diff/upload helpers (F-P1-49), while preserving legitimate user-configured `GIT_SSH_COMMAND`/`GIT_SSH`.
 */
function stripInheritedGitEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "GIT_SSH_COMMAND" || upper === "GIT_SSH") continue;
    if (upper.startsWith("GIT_") || upper === "SSH_ASKPASS" || upper === "SSH_ASKPASS_REQUIRE") {
      delete env[key];
    }
  }
}

export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const subcommand = firstGitSubcommand(args);
    const isRemoteSub = REMOTE_GIT_SUBCOMMANDS.has(subcommand);
    const safePath = buildSafePathEnv();
    const gitBin = resolveGitBinary();
    const env: NodeJS.ProcessEnv = scrubbedChildEnv(
      {
        GCM_INTERACTIVE: "never",
        ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
        ...(isRemoteSub && process.env.SSH_AUTH_SOCK !== undefined ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
      },
      safePath,
    );
    stripInheritedGitEnv(env);
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_ASKPASS = "";
    const hasCustomSshEnv =
      (env.GIT_SSH_COMMAND !== undefined && env.GIT_SSH_COMMAND.trim() !== "") ||
      (env.GIT_SSH !== undefined && env.GIT_SSH.trim() !== "");
    if (!hasCustomSshEnv && isRemoteSub && !hasConfiguredCoreSshCommand(gitBin, options.cwd, env)) {
      env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    }
    if (options.readOnly === true) {
      env.GIT_OPTIONAL_LOCKS = "0";
    }
    if (options.env !== undefined) {
      for (const [k, v] of Object.entries(options.env)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }

    const fullArgs = [
      "-c",
      "core.quotepath=false",
      "-c",
      "safe.bareRepository=explicit",
      "-c",
      "core.fsmonitor=false",
      ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
      ...args,
    ];
    const child = spawn(gitBin, fullArgs, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    let totalBytes = 0;
    let truncated = false;
    let consumerError: Error | undefined;
    let timedOut = false;

    const guard = attachProcessTreeGuard(child.pid, {
      isExited: () => child.exitCode !== null || child.signalCode !== null,
    });
    const cancel = () => guard.terminate();
    options.signal?.addEventListener("abort", cancel, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      guard.terminate();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated || consumerError) return;
      if (options.onStdout) {
        try {
          options.onStdout(chunk);
        } catch (error) {
          consumerError = error instanceof Error ? error : new Error(String(error));
          guard.terminate();
        }
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        truncated = true;
        guard.terminate();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (truncated) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        truncated = true;
        guard.terminate();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      options.signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
      guard.close();
      reject(error);
    });

    child.once("close", (code) => {
      options.signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
      guard.close();
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      if (consumerError) {
        reject(consumerError);
        return;
      }
      if (timedOut) {
        reject(new Error(`git ${args[0] ?? ""} timed out`));
        return;
      }
      if (truncated) {
        reject(new Error(`git ${args[0] ?? ""} output exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit`));
        return;
      }
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when git exits early (e.g. invalid patch or quick failure while stdin is still writing).
    });
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}
