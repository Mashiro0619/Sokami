// The Host `tools` plugin contract: categories, concurrency modes, error codes and shared limits.
// Types and constants only.

import type { JsonObject, ResourceId, SessionId, StepId, TurnId } from "@sokami/contracts";
import type { ModelContentPart } from "@sokami/host-models/protocol";

/** Broad security/display class of a tool. */
export type ToolCategory = "read" | "write" | "execute" | "meta";

/**
 * Scheduling mode within a single multi-tool step:
 * - `shared`: may execute concurrently with adjacent `shared` tools (bounded pool).
 * - `exclusive`: acts as a full barrier; executes alone in call order.
 */
export type ToolConcurrency = "shared" | "exclusive";

/** Descriptor of what a tool call intends to touch, used by permission guards (Slice 1C). */
export interface ToolTargetDescriptor {
  kind: "read_file" | "write_file" | "list_dir" | "search" | "shell_command" | "meta";
  /** Target paths (raw or resolved) touched by the call, if applicable. */
  paths?: string[];
  /** Resource ID directly targeted by the call (e.g. `read` on an offloaded tool output or attachment). */
  resourceId?: ResourceId;
  /** Raw shell command string, when `kind === "shell_command"`. */
  command?: string;
  /** Shell flavor when `kind === "shell_command"`. */
  shell?: "powershell" | "pwsh" | "cmd" | "bash" | "wsl";
  /** Human-readable one-line summary for approval/audit logs. */
  summary: string;
}

/** Execution context supplied by the Agent Loop when running one tool call. */
export interface ToolExecutionContext {
  sessionId: SessionId;
  turnId: TurnId;
  stepId: StepId;
  callId: string;
  /** Active working directory (project root, or `<dataDir>/workspaces/<sessionId>` when no project). */
  cwd: string;
  /** Effective workspace boundary root (normally equal to `cwd`). */
  workspaceRoot: string;
  /** Sokami data directory root (protected from arbitrary access outside this session's own workspace). */
  sokamiDataRoot: string;
  /** Whether the active session model accepts image parts in tool results. */
  modelSupportsImages: boolean;
  signal: AbortSignal;
  /** Emits incremental live preview output (e.g. shell stdout/stderr) to subscribed clients. */
  onDelta(delta: { stream?: "stdout" | "stderr" | "info"; text: string }): void;
}

/** Normalized return value of a tool invocation. */
export interface ToolResult {
  content: ModelContentPart[];
  isError: boolean;
  /** Canonical file paths read or modified (used by AGENTS.md discovery & compaction tracking). */
  paths?: { read?: string[]; modified?: string[] };
  /** Structured display payload persisted alongside `tool.result` for rich UI cards (e.g. diff, match count, jobId). */
  details?: JsonObject;
  /** Offloaded resource IDs when output exceeded inline budget. */
  resourceIds?: ResourceId[];
  truncated?: boolean;
  /** Explicit terminal outcome when not inferred from `isError`. */
  outcome?: "completed" | "error" | "interrupted" | "denied";
}

/** Complete specification of one registered Host tool. */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the arguments accepted by the tool. */
  parameters: JsonObject;
  category: ToolCategory;
  concurrency: ToolConcurrency;
  /** Optional target extractor invoked before execution for permission/plan checks. */
  describeTarget?(args: JsonObject, cwd: string): ToolTargetDescriptor;
  execute(args: JsonObject, ctx: ToolExecutionContext): Promise<ToolResult>;
}

/** Decision returned by a registered pre-execute guard (e.g. `@sokami/host-permissions`). */
export type ToolGuardDecision =
  | { decision: "allow" }
  | { decision: "deny"; reason: string; outcome?: "denied" | "interrupted" };

/** Pre-execution hook invoked before a tool runs. */
export type ToolGuard = (input: {
  tool: ToolDefinition;
  args: JsonObject;
  target: ToolTargetDescriptor;
  ctx: ToolExecutionContext;
}) => Promise<ToolGuardDecision> | ToolGuardDecision;

/** Hook invoked strictly AFTER all permission guards allow and BEFORE `tool.execute()` runs. */
export type ToolPreExecuteHook = (input: {
  tool: ToolDefinition;
  args: JsonObject;
  target: ToolTargetDescriptor;
  ctx: ToolExecutionContext;
}) => Promise<void> | void;

/** Hook invoked AFTER `tool.execute()` returns and BEFORE output budget truncation (may return an enriched `ToolResult`). */
export type ToolPostExecuteHook = (input: {
  tool: ToolDefinition;
  args: JsonObject;
  target: ToolTargetDescriptor;
  ctx: ToolExecutionContext;
  result: ToolResult;
}) => Promise<ToolResult | undefined> | ToolResult | undefined;

/** `code` values of `SokamiError` thrown by `tools`. */
export const ToolErrorCode = {
  notFound: "tool.not_found",
  duplicate: "tool.duplicate",
  invalidArgs: "tool.invalid_args",
  pathBlocked: "tool.path_blocked",
  executionFailed: "tool.execution_failed",
  denied: "tool.denied",
} as const;
export type ToolErrorCode = (typeof ToolErrorCode)[keyof typeof ToolErrorCode];

/** Shared execution and output-budget limits. */
export const ToolLimits = {
  /** Default inline text budget per tool output before offloading to `@sokami/host-resources` (32 KiB). */
  defaultMaxOutputBytes: 32 * 1024,
  /** Default inline line count cap before offloading. */
  defaultMaxOutputLines: 500,
  /** Maximum concurrent `shared` tools executing simultaneously within one step. */
  maxConcurrentShared: 8,
} as const;
export type ToolLimits = typeof ToolLimits;
