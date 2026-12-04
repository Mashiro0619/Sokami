// Safe command-hook process runner: stdin JSON, stdout JSON decision parser, exit code 2 blocking,
// Win32 Job Object / POSIX process-group guard, and metacharacter-safe projectDir expansion.

import { spawn } from "node:child_process";
import { type JsonObject, newId, type SessionId } from "@sokami/contracts";
import { attachProcessTreeGuard, type ProcessTreeGuard, scrubbedChildEnv } from "@sokami/process-tree";
import { expandHookCommandVars, hasHookProjectDirVar } from "./config.ts";
import type { HookEventName, HookRule, HookRunRecord, HookSource } from "./protocol.ts";

const DEFAULT_TIMEOUT_SEC = 15;
const MAX_TIMEOUT_SEC = 120;
const MAX_STDIO_BYTES = 64 * 1024;
const PREVIEW_CHARS = 800;

export interface HookExecutionPayload {
  readonly event: HookEventName;
  readonly sessionId?: SessionId;
  readonly cwd?: string;
  readonly projectDir?: string;
  readonly toolName?: string;
  readonly toolInput?: JsonObject;
  readonly toolResult?: { isError: boolean; textPreview: string };
  readonly prompt?: string;
  readonly approval?: { toolName: string; summary: string; riskLevel: string; reason: string };
  readonly stopHookActive?: boolean;
  readonly trigger?: string;
  readonly permissionMode?: string;
}

/** Builds stdin JSON carrying both Sokami camelCase fields and Claude Code snake_case equivalents. */
export function buildStdinHookPayload(payload: HookExecutionPayload): Record<string, unknown> {
  return {
    ...payload,
    hook_event_name: payload.event,
    ...(payload.sessionId === undefined ? {} : { session_id: payload.sessionId }),
    ...(payload.projectDir === undefined ? {} : { project_dir: payload.projectDir }),
    ...(payload.toolName === undefined ? {} : { tool_name: payload.toolName }),
    ...(payload.toolInput === undefined ? {} : { tool_input: payload.toolInput }),
    ...(payload.toolResult === undefined
      ? {}
      : {
          tool_response: {
            is_error: payload.toolResult.isError,
            content: payload.toolResult.textPreview,
          },
        }),
    ...(payload.stopHookActive === undefined ? {} : { stop_hook_active: payload.stopHookActive }),
    ...(payload.permissionMode === undefined ? {} : { permission_mode: payload.permissionMode }),
  };
}

export interface ParsedHookOutput {
  readonly decision?: "allow" | "deny" | "ask" | "block";
  readonly reason?: string;
  readonly updatedInput?: JsonObject;
  readonly additionalContext?: string;
  readonly systemMessage?: string;
}

export interface HookExecResult {
  readonly record: HookRunRecord;
  readonly output: ParsedHookOutput;
  readonly blocked: boolean;
}

function parseStdoutJson(raw: string, truncated: boolean): { output: ParsedHookOutput; parseError?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { output: {} };
  // Per Claude Code & Sokami exit-0 contract, plain-text stdout injects `additionalContext` (never fails closed as `deny`).
  if (!trimmed.startsWith("{")) {
    return { output: { additionalContext: trimmed } };
  }
  if (truncated) {
    return { output: {}, parseError: `Hook JSON stdout exceeded ${MAX_STDIO_BYTES}-byte cap and was truncated` };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch (error) {
    return {
      output: {},
      parseError: `Hook stdout contained malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { output: {}, parseError: "Hook stdout JSON must be an object" };
  }

  // Support both direct Sokami fields AND Claude Code `hookSpecificOutput` structure!
  const nested =
    typeof parsed.hookSpecificOutput === "object" &&
    parsed.hookSpecificOutput !== null &&
    !Array.isArray(parsed.hookSpecificOutput)
      ? (parsed.hookSpecificOutput as Record<string, unknown>)
      : undefined;

  const rawDecision = parsed.decision ?? nested?.permissionDecision;
  let decision: ParsedHookOutput["decision"];
  if (rawDecision === "allow" || rawDecision === "deny" || rawDecision === "ask" || rawDecision === "block") {
    decision = rawDecision;
  } else if (parsed.continue === false) {
    decision = "block";
  }

  const reason =
    typeof parsed.reason === "string"
      ? parsed.reason
      : typeof nested?.permissionDecisionReason === "string"
        ? nested.permissionDecisionReason
        : typeof parsed.stopReason === "string"
          ? parsed.stopReason
          : undefined;

  const rawUpdated = parsed.updatedInput ?? nested?.updatedInput;
  const updatedInput =
    typeof rawUpdated === "object" && rawUpdated !== null && !Array.isArray(rawUpdated)
      ? (rawUpdated as JsonObject)
      : undefined;

  const additionalContext =
    typeof parsed.additionalContext === "string"
      ? parsed.additionalContext
      : typeof nested?.additionalContext === "string"
        ? nested.additionalContext
        : undefined;

  const systemMessage = typeof parsed.systemMessage === "string" ? parsed.systemMessage : undefined;

  return {
    output: {
      ...(decision === undefined ? {} : { decision }),
      ...(reason === undefined ? {} : { reason }),
      ...(updatedInput === undefined ? {} : { updatedInput }),
      ...(additionalContext === undefined ? {} : { additionalContext }),
      ...(systemMessage === undefined ? {} : { systemMessage }),
    },
  };
}

/** Runs one command hook rule synchronously (awaited) or in background when `rule.async === true`. */
export function runHookCommand(options: {
  rule: HookRule;
  source: HookSource;
  payload: HookExecutionPayload;
  signal?: AbortSignal;
  activeGuards?: Set<ProcessTreeGuard>;
  onAsyncCompleted?: (record: HookRunRecord) => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}): Promise<HookExecResult> {
  const { rule, source, payload, signal, activeGuards, onAsyncCompleted, warn } = options;
  const runId = newId("hok", Date.now());
  const startedAt = Date.now();
  const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.max(1, rule.timeoutSec ?? DEFAULT_TIMEOUT_SEC));

  // Pre-aborted signal MUST NOT spawn the hook process at all.
  if (signal?.aborted) {
    const reason = "Hook aborted";
    const record: HookRunRecord = {
      id: runId,
      event: payload.event,
      source,
      command: rule.command,
      ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
      ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
      startedAt,
      durationMs: 0,
      exitCode: null,
      outcome: "error",
      decision: "deny",
      reason,
    };
    return Promise.resolve({ record, output: { decision: "deny", reason }, blocked: true });
  }

  const effectiveProjectDir = payload.projectDir ?? payload.cwd;
  const usesDelayedWinVar =
    process.platform === "win32" &&
    effectiveProjectDir !== undefined &&
    effectiveProjectDir !== "" &&
    hasHookProjectDirVar(rule.command);
  const command = expandHookCommandVars(rule.command, effectiveProjectDir);

  const env = scrubbedChildEnv({
    SOKAMI_HOOK_EVENT: payload.event,
    ...(effectiveProjectDir !== undefined
      ? { SOKAMI_PROJECT_DIR: effectiveProjectDir, CLAUDE_PROJECT_DIR: effectiveProjectDir }
      : {}),
    ...(payload.sessionId !== undefined ? { SOKAMI_SESSION_ID: payload.sessionId } : {}),
    ...(payload.toolName !== undefined ? { SOKAMI_TOOL_NAME: payload.toolName } : {}),
  });

  const execPromise = new Promise<HookExecResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const spawnCwd = payload.cwd ?? payload.projectDir ?? process.cwd();
    const child = usesDelayedWinVar
      ? spawn(process.env.COMSPEC ?? "cmd.exe", ["/d", "/v:on", "/s", "/c", `"${command}"`], {
          cwd: spawnCwd,
          env,
          shell: false,
          windowsVerbatimArguments: true,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(command, {
          cwd: spawnCwd,
          env,
          shell: true,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });

    // Prevent unhandled async EPIPE errors when fast-exiting hooks close stdin early!
    child.stdin?.on("error", () => {});

    const guard = attachProcessTreeGuard(child.pid, warn === undefined ? undefined : { warn });
    activeGuards?.add(guard);

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      activeGuards?.delete(guard);
      if (timedOut || aborted || signal?.aborted) {
        guard.terminate();
      } else {
        guard.close();
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      const stdoutText = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
      const stderrText = (spawnError ?? Buffer.concat(stderrChunks, stderrBytes).toString("utf8")).trim();

      if (aborted) {
        const reason = "Hook aborted";
        resolve({
          record: {
            id: runId,
            event: payload.event,
            source,
            command: rule.command,
            ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
            ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
            startedAt,
            durationMs,
            exitCode: null,
            outcome: "error",
            decision: "deny",
            reason,
            ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
          },
          output: { decision: "deny", reason },
          blocked: true,
        });
        return;
      }

      if (timedOut) {
        const reason = `Hook timed out after ${timeoutSec}s`;
        const blocked = rule.failClosed === true;
        resolve({
          record: {
            id: runId,
            event: payload.event,
            source,
            command: rule.command,
            ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
            ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
            startedAt,
            durationMs,
            exitCode: null,
            outcome: "timeout",
            ...(blocked ? { decision: "deny" } : {}),
            reason,
            ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
          },
          output: blocked ? { decision: "deny", reason } : {},
          blocked,
        });
        return;
      }

      if (exitCode === 2) {
        const reason = stderrText || stdoutText.trim() || "Blocked by lifecycle hook (exit code 2)";
        resolve({
          record: {
            id: runId,
            event: payload.event,
            source,
            command: rule.command,
            ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
            ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
            startedAt,
            durationMs,
            exitCode: 2,
            outcome: "blocked",
            decision: "deny",
            reason,
            ...(stdoutText.trim() !== "" ? { stdoutPreview: stdoutText.trim().slice(0, PREVIEW_CHARS) } : {}),
            ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
          },
          output: { decision: "deny", reason },
          blocked: true,
        });
        return;
      }

      if (exitCode === 0) {
        const { output: parsed, parseError } = parseStdoutJson(stdoutText, stdoutTruncated);
        if (parseError !== undefined && rule.failClosed === true) {
          resolve({
            record: {
              id: runId,
              event: payload.event,
              source,
              command: rule.command,
              ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
              ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
              startedAt,
              durationMs,
              exitCode: 0,
              outcome: "error",
              decision: "deny",
              reason: parseError,
              ...(stdoutText.trim() !== "" ? { stdoutPreview: stdoutText.trim().slice(0, PREVIEW_CHARS) } : {}),
              ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
            },
            output: { decision: "deny", reason: parseError },
            blocked: true,
          });
          return;
        }
        const blocked = parsed.decision === "deny" || parsed.decision === "block";
        resolve({
          record: {
            id: runId,
            event: payload.event,
            source,
            command: rule.command,
            ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
            ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
            startedAt,
            durationMs,
            exitCode: 0,
            outcome: blocked ? "blocked" : "ok",
            ...(parsed.decision === undefined ? {} : { decision: parsed.decision }),
            ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
            ...(stdoutText.trim() !== "" ? { stdoutPreview: stdoutText.trim().slice(0, PREVIEW_CHARS) } : {}),
            ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
          },
          output: parsed,
          blocked,
        });
        return;
      }

      const reason = stderrText || `Hook exited with code ${String(exitCode)}`;
      const blocked = rule.failClosed === true;
      resolve({
        record: {
          id: runId,
          event: payload.event,
          source,
          command: rule.command,
          ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
          ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
          startedAt,
          durationMs,
          exitCode,
          outcome: "error",
          ...(blocked ? { decision: "deny" } : {}),
          reason,
          ...(stdoutText.trim() !== "" ? { stdoutPreview: stdoutText.trim().slice(0, PREVIEW_CHARS) } : {}),
          ...(stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {}),
        },
        output: blocked ? { decision: "deny", reason } : {},
        blocked,
      });
    };

    const onAbort = (): void => {
      aborted = true;
      guard.terminate();
      finish(null, "Hook aborted");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      guard.terminate();
      finish(null);
    }, timeoutSec * 1000);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDIO_BYTES) {
        stdoutTruncated = true;
        return;
      }
      if (stdoutBytes + chunk.byteLength > MAX_STDIO_BYTES) {
        stdoutTruncated = true;
      }
      const take = chunk.subarray(0, MAX_STDIO_BYTES - stdoutBytes);
      stdoutChunks.push(take);
      stdoutBytes += take.byteLength;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDIO_BYTES) return;
      const take = chunk.subarray(0, MAX_STDIO_BYTES - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.byteLength;
    });
    child.once("error", (err) => {
      finish(null, err.message);
    });
    child.once("close", (code) => {
      finish(code);
    });

    try {
      child.stdin?.end(`${JSON.stringify(buildStdinHookPayload(payload))}\n`);
    } catch {
      // Ignore broken pipe if child exited immediately.
    }
  });

  if (rule.async === true) {
    void execPromise.then((res) => {
      onAsyncCompleted?.(res.record);
    });
    return Promise.resolve({
      record: {
        id: runId,
        event: payload.event,
        source,
        command: rule.command,
        ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
        ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
        startedAt,
        durationMs: 0,
        exitCode: null,
        outcome: "async_started",
      },
      output: {},
      blocked: false,
    });
  }

  return execPromise;
}
