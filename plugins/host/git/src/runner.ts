// Hardened system `git` subprocess runner (non-interactive, unquoted UTF-8 paths, optional lock-free reads, stdin patch piping).

import { spawn, spawnSync } from "node:child_process";
import { attachProcessTreeGuard } from "@sokami/process-tree";

export interface GitRunOptions {
  readonly cwd: string;
  readonly readOnly?: boolean;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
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

function hasConfiguredCoreSshCommand(cwd: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const res = spawnSync("git", ["config", "--get", "core.sshCommand"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    return res.status === 0 && (res.stdout ?? "").trim() !== "";
  } catch {
    return false;
  }
}

export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "never",
    };
    const subcommand = firstGitSubcommand(args);
    const hasCustomSshEnv =
      (env.GIT_SSH_COMMAND !== undefined && env.GIT_SSH_COMMAND.trim() !== "") ||
      (env.GIT_SSH !== undefined && env.GIT_SSH.trim() !== "");
    if (!hasCustomSshEnv && REMOTE_GIT_SUBCOMMANDS.has(subcommand) && !hasConfiguredCoreSshCommand(options.cwd, env)) {
      env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    }
    if (options.readOnly === true) {
      env.GIT_OPTIONAL_LOCKS = "0";
    }
    if (options.env !== undefined) {
      Object.assign(env, options.env);
    }

    const fullArgs = ["-c", "core.quotepath=false", ...args];
    const child = spawn("git", fullArgs, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const guard = attachProcessTreeGuard(child.pid, {
      isExited: () => child.exitCode !== null || child.signalCode !== null,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      guard.terminate();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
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
      clearTimeout(timer);
      guard.close();
      reject(error);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      guard.close();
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
