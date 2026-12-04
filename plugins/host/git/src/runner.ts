// Hardened system `git` subprocess runner (non-interactive, unquoted UTF-8 paths, optional lock-free reads, stdin patch piping).

import { spawn } from "node:child_process";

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
  readonly truncated?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "never",
    };
    if (env.GIT_SSH_COMMAND === undefined || env.GIT_SSH_COMMAND.trim() === "") {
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

    const killChild = (): void => {
      const pid = child.pid;
      if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.unref?.();
        } catch {
          // ignore
        }
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        truncated = true;
        killChild();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (truncated) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        truncated = true;
        killChild();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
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
