// Safe command-hook process runner: stdin JSON, stdout JSON decision parser, exit code 2 blocking,
// Win32 Job Object / POSIX process-group guard, and metacharacter-safe projectDir expansion.

import { spawn } from "node:child_process";
import { type JsonObject, newId, type SessionId } from "@sokami/contracts";
import type { SandboxService } from "@sokami/host-sandbox";
import {
  attachProcessTreeGuard,
  buildSafePathEnv,
  type ProcessTreeGuard,
  scrubbedChildEnv,
} from "@sokami/process-tree";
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

const MAX_PLAIN_TEXT_CONTEXT_CHARS = 8_192;
const STRICT_GATING_HOOK_EVENTS = new Set(["PreToolUse", "Stop"]);
const JSON_LITERAL_PREFIX_RE = /^(?:\[|"|true\b|false\b|null\b|-?\d)/;

function isNonObjectJsonLiteral(trimmed: string): boolean {
  if (!JSON_LITERAL_PREFIX_RE.test(trimmed)) return false;
  try {
    const val: unknown = JSON.parse(trimmed);
    return typeof val !== "object" || val === null || Array.isArray(val);
  } catch {
    return trimmed.startsWith("[");
  }
}

function containsTrailingOrEmbeddedJsonObjectLine(trimmed: string): boolean {
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return false;
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (line === "") continue;
    if (line.startsWith("{")) return true;
  }
  return false;
}

function capPlainTextContext(text: string, stdoutTruncated: boolean): string {
  if (text.length <= MAX_PLAIN_TEXT_CONTEXT_CHARS && !stdoutTruncated) return text;
  const sliced = text.slice(0, MAX_PLAIN_TEXT_CONTEXT_CHARS);
  return `${sliced}\n…[hook stdout truncated to ${MAX_PLAIN_TEXT_CONTEXT_CHARS} chars]`;
}

function parseStdoutJson(
  raw: string,
  truncated: boolean,
  options?: { readonly failClosed?: boolean; readonly event?: HookEventName },
): { output: ParsedHookOutput; parseError?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { output: {} };
  if (!trimmed.startsWith("{")) {
    if (isNonObjectJsonLiteral(trimmed)) {
      return { output: {}, parseError: "Hook stdout JSON must be an object" };
    }
    if (containsTrailingOrEmbeddedJsonObjectLine(trimmed)) {
      return {
        output: {},
        parseError: "Hook stdout mixed non-JSON text before a JSON object line; emit clean JSON only",
      };
    }
    if (truncated && options?.failClosed === true) {
      return {
        output: {},
        parseError: `Hook stdout exceeded ${MAX_STDIO_BYTES}-byte cap and was truncated under failClosed mode`,
      };
    }
    if (options?.failClosed === true && options.event !== undefined && STRICT_GATING_HOOK_EVENTS.has(options.event)) {
      return {
        output: {},
        parseError: `failClosed ${options.event} hook emitted non-JSON stdout; return a JSON object or exit 2`,
      };
    }
    return { output: { additionalContext: capPlainTextContext(trimmed, truncated) } };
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
export async function runHookCommand(options: {
  rule: HookRule;
  source: HookSource;
  payload: HookExecutionPayload;
  signal?: AbortSignal;
  activeGuards?: Set<ProcessTreeGuard>;
  sandbox?: Pick<SandboxService, "prepareProcessExecution" | "getMode">;
  onAsyncCompleted?: (record: HookRunRecord) => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}): Promise<HookExecResult> {
  const { rule, source, payload, signal, activeGuards, sandbox, onAsyncCompleted, warn } = options;
  const runId = newId("hok", Date.now());
  const startedAt = Date.now();
  const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.max(1, rule.timeoutSec ?? DEFAULT_TIMEOUT_SEC));

  const rawCommand =
    process.platform === "win32" && rule.command_windows !== undefined && rule.command_windows.trim() !== ""
      ? rule.command_windows
      : rule.command;

  const baseRecord = {
    id: runId,
    event: payload.event,
    source,
    command: rawCommand,
    ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
    ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
    startedAt,
  };

  // Pre-aborted signal MUST NOT spawn the hook process at all.
  if (signal?.aborted) {
    const reason = "Hook aborted";
    const record: HookRunRecord = {
      ...baseRecord,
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
    hasHookProjectDirVar(rawCommand) &&
    /[&|<>^%"\r\n!]/.test(effectiveProjectDir);
  const command = expandHookCommandVars(rawCommand, effectiveProjectDir);

  const baseEnv: Record<string, string> = {
    SOKAMI_HOOK_EVENT: payload.event,
    ...(effectiveProjectDir !== undefined
      ? { SOKAMI_PROJECT_DIR: effectiveProjectDir, CLAUDE_PROJECT_DIR: effectiveProjectDir }
      : {}),
    ...(payload.sessionId !== undefined ? { SOKAMI_SESSION_ID: payload.sessionId } : {}),
    ...(payload.toolName !== undefined ? { SOKAMI_TOOL_NAME: payload.toolName } : {}),
  };

  const spawnCwd = payload.cwd ?? payload.projectDir ?? process.cwd();
  let sandboxWrapped:
    | {
        readonly executable: string;
        readonly args: string[];
        readonly extraEnv: Record<string, string>;
        readonly cleanup?: () => void;
      }
    | undefined;
  if (sandbox !== undefined && sandbox.getMode() !== "off") {
    try {
      const shellExe = process.platform === "win32" ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh";
      const shellArgs =
        process.platform === "win32"
          ? usesDelayedWinVar
            ? ["/d", "/v:on", "/s", "/c", `"${command}"`]
            : ["/d", "/s", "/c", `"${command}"`]
          : ["-c", command];
      const prepared = await sandbox.prepareProcessExecution({
        scopeKey: `hook_${runId}`,
        workspaceRoot: effectiveProjectDir ?? spawnCwd,
        executable: shellExe,
        args: shellArgs,
      });
      sandboxWrapped = prepared;
      Object.assign(baseEnv, prepared.extraEnv);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      warn?.("hook sandbox preparation failed; blocking hook execution (fail-closed)", {
        runId,
        error: msg,
      });
      const reason = `Sandbox blocked hook execution: ${msg}`;
      const record: HookRunRecord = {
        ...baseRecord,
        durationMs: Math.max(0, Date.now() - startedAt),
        exitCode: null,
        outcome: "error",
        decision: "deny",
        reason,
      };
      return { record, output: { decision: "deny", reason }, blocked: true };
    }
  }
  if (signal?.aborted) {
    sandboxWrapped?.cleanup?.();
    const reason = "Hook aborted";
    const record: HookRunRecord = {
      ...baseRecord,
      durationMs: Math.max(0, Date.now() - startedAt),
      exitCode: null,
      outcome: "error",
      decision: "deny",
      reason,
    };
    return { record, output: { decision: "deny", reason }, blocked: true };
  }

  const env = scrubbedChildEnv(
    {
      ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
      ...baseEnv,
    },
    buildSafePathEnv(),
  );

  const execPromise = new Promise<HookExecResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child =
      sandboxWrapped !== undefined
        ? spawn(sandboxWrapped.executable, sandboxWrapped.args, {
            cwd: spawnCwd,
            env,
            shell: false,
            detached: process.platform !== "win32",
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          })
        : usesDelayedWinVar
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
      sandboxWrapped?.cleanup?.();

      const durationMs = Math.max(0, Date.now() - startedAt);
      const stdoutText = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
      const trimmedStdout = stdoutText.trim();
      const stderrText = (spawnError ?? Buffer.concat(stderrChunks, stderrBytes).toString("utf8")).trim();
      const stderrPart = stderrText !== "" ? { stderrPreview: stderrText.slice(0, PREVIEW_CHARS) } : {};
      const stdioPart = {
        ...(trimmedStdout !== "" ? { stdoutPreview: trimmedStdout.slice(0, PREVIEW_CHARS) } : {}),
        ...stderrPart,
      };
      const complete = (
        fields: Omit<HookRunRecord, keyof typeof baseRecord | "durationMs">,
        output: HookExecResult["output"],
        blocked: boolean,
      ): void => resolve({ record: { ...baseRecord, durationMs, ...fields }, output, blocked });

      if (aborted) {
        const reason = "Hook aborted";
        complete(
          { exitCode: null, outcome: "error", decision: "deny", reason, ...stderrPart },
          { decision: "deny", reason },
          true,
        );
        return;
      }

      if (timedOut) {
        const reason = `Hook timed out after ${timeoutSec}s`;
        const blocked = rule.failClosed === true;
        complete(
          { exitCode: null, outcome: "timeout", ...(blocked ? { decision: "deny" } : {}), reason, ...stderrPart },
          blocked ? { decision: "deny", reason } : {},
          blocked,
        );
        return;
      }

      if (exitCode === 2) {
        const reason = stderrText || trimmedStdout || "Blocked by lifecycle hook (exit code 2)";
        complete(
          { exitCode: 2, outcome: "blocked", decision: "deny", reason, ...stdioPart },
          { decision: "deny", reason },
          true,
        );
        return;
      }

      if (exitCode === 0) {
        const { output: parsed, parseError } = parseStdoutJson(stdoutText, stdoutTruncated, {
          failClosed: rule.failClosed === true,
          event: payload.event,
        });
        if (parseError !== undefined && rule.failClosed === true) {
          complete(
            { exitCode: 0, outcome: "error", decision: "deny", reason: parseError, ...stdioPart },
            { decision: "deny", reason: parseError },
            true,
          );
          return;
        }
        const blocked = parsed.decision === "deny" || parsed.decision === "block";
        complete(
          {
            exitCode: 0,
            outcome: blocked ? "blocked" : "ok",
            ...(parsed.decision === undefined ? {} : { decision: parsed.decision }),
            ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
            ...stdioPart,
          },
          parsed,
          blocked,
        );
        return;
      }

      const reason = stderrText || `Hook exited with code ${String(exitCode)}`;
      const blocked = rule.failClosed === true;
      complete(
        { exitCode, outcome: "error", ...(blocked ? { decision: "deny" } : {}), reason, ...stdioPart },
        blocked ? { decision: "deny", reason } : {},
        blocked,
      );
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
      record: { ...baseRecord, durationMs: 0, exitCode: null, outcome: "async_started" },
      output: {},
      blocked: false,
    });
  }

  return execPromise;
}
