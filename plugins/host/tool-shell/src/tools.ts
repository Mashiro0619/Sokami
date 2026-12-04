// Built-in shell tools (`shell`, `shell_status`, `shell_wait`, `shell_kill`) registered on `ctx.tools`.

import { stat } from "node:fs/promises";
import { isId, type JsonObject } from "@sokami/contracts";
import type { ToolDefinition, ToolResult, ToolService } from "@sokami/host-tools";
import { z } from "zod";
import type { ShellJobManager } from "./jobs.ts";
import { type ResolvedShellKind, ShellLimits, type ShellPreference } from "./protocol.ts";
import { describeActiveShell } from "./shell-detect.ts";

export interface ShellToolsDeps {
  tools: Pick<ToolService, "validatePath">;
  jobs: ShellJobManager;
  getPreference(): ShellPreference;
  getAutoBackgroundMs(): number;
  getLoadProfile?(): boolean;
}

const PS51_CHAIN_PARSE_ERROR_RE =
  /InvalidEndOfLine|(?:token\s+['"“]?(&&|\|\|)['"”]?\s+is not a valid statement separator|标记[“"' ]*(&&|\|\|)[”"' ]*不是此版本中的有效语句分隔符)/i;

/** Static, cache-stable tool description for `shell` (active shell details travel via append-only `environment-shell` context). */
export const STATIC_SHELL_TOOL_DESCRIPTION =
  "Execute a shell command in the workspace using the session's active shell (see the environment context message for shell kind and syntax rules). " +
  "Both stdout and stderr are captured automatically, and long-running commands auto-promote to a managed background job instead of being killed.";

/** Builds a concise active-shell runtime description suitable for append-only `context.message(source: "environment-shell")`. */
export function buildShellEnvironmentContext(preference: ShellPreference): string {
  const active = describeActiveShell(preference);
  if (active.kind === "powershell") {
    return (
      "Active shell: Windows PowerShell 5.1 (UTF-8).\n" +
      "Syntax note: PowerShell 5.1 does NOT support `&&` or `||` statement chaining — use `;` and check `$LASTEXITCODE` " +
      "(e.g. `cmd1; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; cmd2`). Avoid `2>&1` unless piping stderr into a PowerShell cmdlet."
    );
  }
  if (active.kind === "pwsh") {
    return "Active shell: PowerShell 7 (pwsh, UTF-8). Supports `&&` / `||` statement chaining.";
  }
  return `Active shell: ${active.displayName} (bash -lc, UTF-8).`;
}

/** Builds a live tool description telling the model the exact active shell and its syntax rules. */
export function buildShellToolDescription(preference: ShellPreference): string {
  const active = describeActiveShell(preference);
  if (active.kind === "powershell") {
    return (
      "Execute a shell command in the workspace. Active shell: Windows PowerShell 5.1 (UTF-8). " +
      "IMPORTANT: PowerShell 5.1 does NOT support '&&' or '||' statement chaining — use ';' and check '$LASTEXITCODE' " +
      "(e.g. 'cmd1; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; cmd2'). " +
      "Both stdout and stderr are already captured automatically, so avoid '2>&1' unless piping stderr into a PowerShell cmdlet. " +
      "Long-running commands auto-promote to a managed background job instead of being killed."
    );
  }
  if (active.kind === "pwsh") {
    return (
      "Execute a shell command in the workspace. Active shell: PowerShell 7 (pwsh, UTF-8). " +
      "Supports '&&' / '||' chaining; both stdout and stderr are already captured automatically. " +
      "Long-running commands auto-promote to a managed background job instead of being killed."
    );
  }
  return (
    `Execute a shell command in the workspace. Active shell: ${active.displayName} (bash -lc, UTF-8). ` +
    "Both stdout and stderr are already captured automatically. " +
    "Long-running commands auto-promote to a managed background job instead of being killed."
  );
}

function appendShellErrorHints(shell: ResolvedShellKind, output: string): string {
  if (shell === "powershell" && PS51_CHAIN_PARSE_ERROR_RE.test(output)) {
    return (
      `${output.trimEnd()}\n\n` +
      "[Hint: Active shell is Windows PowerShell 5.1, which does not support '&&' or '||'. " +
      "Use ';' with explicit exit-code checks (e.g. 'cmd1; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; cmd2') instead.]"
    );
  }
  return output;
}

const shellParamsSchema = z.object({
  command: z.string().min(1).max(ShellLimits.maxCommandLength),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(ShellLimits.maxForegroundWaitMs).optional(),
  background: z.boolean().optional(),
});

const jobIdSchema = z.object({
  jobId: z.string().min(1),
});

const waitJobSchema = z.object({
  jobId: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(ShellLimits.maxForegroundWaitMs).optional(),
});

function errResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true, outcome: "error" };
}

/** Creates the `shell` tool and its three background-job companions (`shell_status`, `shell_wait`, `shell_kill`). */
export function createShellTools(deps: ShellToolsDeps): ToolDefinition[] {
  const shellTool: ToolDefinition = {
    name: "shell",
    description: STATIC_SHELL_TOOL_DESCRIPTION,
    category: "execute",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command string to execute." },
        cwd: { type: "string", description: "Optional working directory relative to workspace or absolute." },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: ShellLimits.maxForegroundWaitMs,
          description: "Foreground wait before promoting to a background job (default 30000 ms).",
        },
        background: {
          type: "boolean",
          description: "Start immediately as a background job and return its jobId.",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    describeTarget(args, cwd) {
      const command = typeof args.command === "string" ? args.command : "";
      const targetCwd = typeof args.cwd === "string" ? args.cwd : cwd;
      const active = describeActiveShell(deps.getPreference());
      return {
        kind: "shell_command",
        command,
        shell: active.kind,
        // Pass raw targetCwd so permissions checks BOTH `lexicalPath` (e.g. `.git` symlink) and `realPath`!
        paths: [targetCwd],
        summary: command.length > 80 ? `${command.slice(0, 80)}…` : command,
      };
    },
    async execute(args, ctx) {
      const parsed = shellParamsSchema.safeParse(args);
      if (!parsed.success) {
        return errResult(`Invalid arguments for shell: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      }
      const cwdCandidate = parsed.data.cwd ?? ctx.cwd;
      const validatedCwd = deps.tools.validatePath(cwdCandidate, ctx.cwd);
      if (!validatedCwd.ok) return errResult(`Invalid working directory: ${validatedCwd.message}`);
      if (!validatedCwd.exists) return errResult(`Working directory does not exist: ${cwdCandidate}`);
      const cwdInfo = await stat(validatedCwd.realPath);
      if (!cwdInfo.isDirectory()) return errResult(`Working directory is not a directory: ${cwdCandidate}`);

      const autoBgMs = parsed.data.background === true ? 0 : (parsed.data.timeoutMs ?? deps.getAutoBackgroundMs());
      const outcome = await deps.jobs.run({
        sessionId: ctx.sessionId,
        callId: ctx.callId,
        command: parsed.data.command,
        cwd: validatedCwd.realPath,
        preference: deps.getPreference(),
        loadProfile: deps.getLoadProfile?.() === true,
        autoBackgroundMs: autoBgMs,
        signal: ctx.signal,
        onDelta: ctx.onDelta,
      });

      if (outcome.kind === "aborted") {
        const body =
          outcome.output.trim() === "" ? "Command stopped by user." : `${outcome.output}\n\n[Command stopped by user]`;
        return {
          content: [{ type: "text", text: body }],
          isError: true,
          outcome: "interrupted",
          details: {
            command: parsed.data.command,
            shell: outcome.shell,
            aborted: true,
            durationMs: outcome.durationMs,
          },
        };
      }

      if (outcome.kind === "backgrounded") {
        const snippet = outcome.outputSoFar.trim();
        const text = [
          `Command is still running after ${Math.round(outcome.durationMs / 1000)}s and was moved to a background job (${outcome.job.id}).`,
          snippet === "" ? "(No output yet)" : `Output so far:\n${snippet}`,
          `Use shell_status(jobId="${outcome.job.id}"), shell_wait(jobId="${outcome.job.id}"), or shell_kill(jobId="${outcome.job.id}") to monitor or stop it.`,
        ].join("\n\n");
        const details: JsonObject = {
          command: parsed.data.command,
          shell: outcome.job.shell,
          backgrounded: true,
          jobId: outcome.job.id,
          durationMs: outcome.durationMs,
        };
        return { content: [{ type: "text", text }], isError: false, details };
      }

      // Treat `exitCode === null` (terminated by signal / crashed) as an error, NEVER as exit 0!
      const isError = outcome.exitCode === null || outcome.exitCode !== 0;
      const exitLabel = outcome.exitCode === null ? "terminated abnormally" : `exit code ${outcome.exitCode}`;
      const rawBody = outcome.output.trim() === "" ? `(No output, ${exitLabel})` : outcome.output;
      const body = isError ? appendShellErrorHints(outcome.shell, rawBody) : rawBody;
      const text = isError
        ? `${outcome.exitCode === null ? "Process terminated abnormally" : `Exit code ${outcome.exitCode}`}\n${body}`
        : body;
      return {
        content: [{ type: "text", text }],
        isError,
        outcome: isError ? "error" : "completed",
        details: {
          command: parsed.data.command,
          shell: outcome.shell,
          exitCode: outcome.exitCode,
          durationMs: outcome.durationMs,
        },
      };
    },
  };

  const statusTool: ToolDefinition = {
    name: "shell_status",
    description: "Check the status and latest output of a background shell job in this session.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Background job ID (`job_...`)." },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    describeTarget(args) {
      return { kind: "meta", summary: `shell_status ${String(args.jobId ?? "")}` };
    },
    async execute(args, ctx) {
      const parsed = jobIdSchema.safeParse(args);
      if (!parsed.success || !isId("job", parsed.data.jobId)) {
        return errResult(`Invalid jobId: ${String(args.jobId ?? "")}`);
      }
      const data = deps.jobs.readOutput(parsed.data.jobId);
      if (data === undefined || data.info.sessionId !== ctx.sessionId) {
        return errResult(`Background job not found: ${parsed.data.jobId}`);
      }
      const { info, output } = data;
      const header = `Job ${info.id}: status=${info.status}${info.exitCode !== null ? `, exitCode=${info.exitCode}` : ""}`;
      return {
        content: [{ type: "text", text: output === "" ? `${header}\n(No output yet)` : `${header}\n${output}` }],
        isError: false,
        details: { jobId: info.id, status: info.status, exitCode: info.exitCode },
      };
    },
  };

  const waitTool: ToolDefinition = {
    name: "shell_wait",
    description:
      "Wait for a background shell job in this session to finish (up to timeoutMs) and return its status and output.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Background job ID (`job_...`)." },
        timeoutMs: {
          type: "integer",
          minimum: 100,
          maximum: ShellLimits.maxForegroundWaitMs,
          description: "Maximum wait time in milliseconds (default 30000).",
        },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    describeTarget(args) {
      return { kind: "meta", summary: `shell_wait ${String(args.jobId ?? "")}` };
    },
    async execute(args, ctx) {
      const parsed = waitJobSchema.safeParse(args);
      if (!parsed.success || !isId("job", parsed.data.jobId)) {
        return errResult("Invalid arguments for shell_wait.");
      }
      const existing = deps.jobs.get(parsed.data.jobId);
      if (existing === undefined || existing.sessionId !== ctx.sessionId) {
        return errResult(`Background job not found: ${parsed.data.jobId}`);
      }
      const waited = await deps.jobs.wait(
        parsed.data.jobId,
        parsed.data.timeoutMs ?? 30_000,
        ctx.signal,
        ctx.steerSignal,
      );
      if (waited === undefined || waited.sessionId !== ctx.sessionId) {
        return errResult(`Background job not found: ${parsed.data.jobId}`);
      }
      const full = deps.jobs.readOutput(parsed.data.jobId);
      const output = full?.output ?? waited.outputTail;
      const steered = !ctx.signal.aborted && ctx.steerSignal?.aborted === true && waited.status === "running";
      const isError = waited.status === "exited" && (waited.exitCode === null || waited.exitCode !== 0);
      const header = `Job ${waited.id}: status=${waited.status}${waited.exitCode !== null ? `, exitCode=${waited.exitCode}` : ""}`;
      const note = steered
        ? "\n[Wait paused because the user sent a steering message; the background job is still running.]"
        : "";
      return {
        content: [
          {
            type: "text",
            text: `${header}${note}\n${output}`,
          },
        ],
        isError,
        outcome: ctx.signal.aborted ? "interrupted" : isError ? "error" : "completed",
        details: {
          jobId: waited.id,
          status: waited.status,
          exitCode: waited.exitCode,
          ...(steered ? { steered: true } : {}),
        },
      };
    },
  };

  const killTool: ToolDefinition = {
    name: "shell_kill",
    description:
      "Terminate a running background shell job belonging to this session and its entire child process tree.",
    category: "execute",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Background job ID (`job_...`)." },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    describeTarget(args) {
      return { kind: "meta", summary: `shell_kill ${String(args.jobId ?? "")}` };
    },
    async execute(args, ctx) {
      const parsed = jobIdSchema.safeParse(args);
      if (!parsed.success || !isId("job", parsed.data.jobId)) {
        return errResult(`Invalid jobId: ${String(args.jobId ?? "")}`);
      }
      const existing = deps.jobs.get(parsed.data.jobId);
      if (existing === undefined || existing.sessionId !== ctx.sessionId) {
        return errResult(`Background job not found: ${parsed.data.jobId}`);
      }
      const killed = deps.jobs.kill(parsed.data.jobId);
      return {
        content: [
          {
            type: "text",
            text: killed
              ? `Terminated background job ${parsed.data.jobId} and its process tree.`
              : `Background job ${parsed.data.jobId} was not running or does not exist.`,
          },
        ],
        isError: !killed,
        details: { jobId: parsed.data.jobId, killed },
      };
    },
  };

  return [shellTool, statusTool, waitTool, killTool];
}
