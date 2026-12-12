// `ComputerUseBackend` abstraction and `AgentDesktopCliBackend` wrapping Vercel Labs `agent-desktop` (Apache-2.0).

import { spawn } from "node:child_process";
import { attachProcessTreeGuard, buildSafePathEnv, scrubbedChildEnv } from "@sokami/process-tree";

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 30_000;

export interface AgentDesktopEnvelopeError {
  readonly code: string;
  readonly message: string;
  readonly suggestion?: string;
  readonly details?: unknown;
  readonly disposition?: { readonly retry?: string };
}

export interface AgentDesktopEnvelope<T = unknown> {
  readonly version?: string;
  readonly ok: boolean;
  readonly command?: string;
  readonly data?: T;
  readonly error?: AgentDesktopEnvelopeError;
}

export interface DesktopCliCallOptions {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly headed?: boolean;
  readonly timeoutMs?: number;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
}

export interface ComputerUseBackend {
  runCommand<T = unknown>(args: readonly string[], options: DesktopCliCallOptions): Promise<AgentDesktopEnvelope<T>>;
}

/** Builds normalized `agent-desktop` CLI arguments with global `--session` and optional `--headed` flags. */
export function buildAgentDesktopArgv(args: readonly string[], options: DesktopCliCallOptions): string[] {
  const argv: string[] = [];
  if (options.headed === true) argv.push("--headed");
  if (options.sessionId.trim() !== "") argv.push("--session", options.sessionId.trim());
  if (options.agentId !== undefined && options.agentId.trim() !== "") argv.push("--agent-id", options.agentId.trim());
  argv.push(...args);
  return argv;
}

/** Parses `agent-desktop`'s single-envelope JSON stdout cleanly (tolerant of trailing newlines/diagnostic preamble). */
export function parseAgentDesktopEnvelope<T = unknown>(
  stdout: string,
  stderr: string,
  exitCode: number,
): AgentDesktopEnvelope<T> {
  const trimmed = stdout.trim();
  if (trimmed !== "") {
    try {
      const parsed = JSON.parse(trimmed) as AgentDesktopEnvelope<T>;
      if (typeof parsed === "object" && parsed !== null && typeof parsed.ok === "boolean") {
        return parsed;
      }
    } catch {
      // Fallback: locate the last JSON object line if stdout included warnings.
      const lines = trimmed.split(/\r?\n/).reverse();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("{") || !t.endsWith("}")) continue;
        try {
          const parsed = JSON.parse(t) as AgentDesktopEnvelope<T>;
          if (typeof parsed === "object" && parsed !== null && typeof parsed.ok === "boolean") {
            return parsed;
          }
        } catch {
          // keep scanning
        }
      }
    }
  }
  return {
    ok: false,
    error: {
      code: exitCode === 0 ? "INVALID_RESPONSE" : "PROCESS_FAILED",
      message: stderr.trim() || trimmed || `agent-desktop exited with code ${exitCode}`,
    },
  };
}

export class AgentDesktopCliBackend implements ComputerUseBackend {
  private readonly resolveBinaryPath: () => Promise<string | null>;

  constructor(resolveBinaryPath: () => Promise<string | null>) {
    this.resolveBinaryPath = resolveBinaryPath;
  }

  async runCommand<T = unknown>(
    args: readonly string[],
    options: DesktopCliCallOptions,
  ): Promise<AgentDesktopEnvelope<T>> {
    const binary = await this.resolveBinaryPath();
    if (binary === null) {
      return {
        ok: false,
        error: {
          code: "BINARY_MISSING",
          message: "agent-desktop native binary is not installed. Install it from Settings -> Computer Use.",
        },
      };
    }

    const argv = buildAgentDesktopArgv(args, options);
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

    return await new Promise<AgentDesktopEnvelope<T>>((resolvePromise) => {
      const env = scrubbedChildEnv({
        ...buildSafePathEnv(),
        ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
      });
      const child = spawn(binary, argv, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;

      const guard = attachProcessTreeGuard(child.pid, {
        isExited: () => child.exitCode !== null || child.signalCode !== null,
      });

      const onAbort = (): void => {
        aborted = true;
        guard.terminate();
      };
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        guard.terminate();
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (chunk: Buffer) => {
        if (truncated) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_STDOUT_BYTES) {
          truncated = true;
          guard.terminate();
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrChunks.length < 32) stderrChunks.push(chunk);
      });

      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        guard.close();
      };

      child.once("error", (err) => {
        cleanup();
        resolvePromise({
          ok: false,
          error: { code: "SPAWN_ERROR", message: err.message },
        });
      });

      child.once("close", (code) => {
        cleanup();
        if (aborted) {
          resolvePromise({ ok: false, error: { code: "CANCELLED", message: "Desktop action was cancelled." } });
          return;
        }
        if (timedOut) {
          resolvePromise({
            ok: false,
            error: { code: "TIMEOUT", message: `agent-desktop timed out after ${timeoutMs}ms.` },
          });
          return;
        }
        if (truncated) {
          resolvePromise({
            ok: false,
            error: { code: "OUTPUT_TOO_LARGE", message: "agent-desktop output exceeded 16 MiB limit." },
          });
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        resolvePromise(parseAgentDesktopEnvelope<T>(stdout, stderr, code ?? 1));
      });

      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) {
        child.stdin.end(options.stdin, "utf8");
      } else {
        child.stdin.end();
      }
    });
  }
}
