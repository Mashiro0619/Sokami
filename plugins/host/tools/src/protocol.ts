// The Host `tools` plugin contract: categories, concurrency modes, error codes and shared limits.
// Types and constants only.

import type { JsonObject, ProjectId, ResourceId, SessionId, StepId, TurnId } from "@sokami/contracts";
import type { ModelContentPart } from "@sokami/host-models/protocol";

/** Broad security/display class of a tool. */
export type ToolCategory = "read" | "write" | "execute" | "meta";

/**
 * Scheduling mode within a single multi-tool step:
 * - `shared`: may execute concurrently with adjacent `shared` tools (bounded pool).
 * - `exclusive`: acts as a full barrier; executes alone in call order.
 */
export type ToolConcurrency = "shared" | "exclusive";

/** MCP-style behavioral annotations used by permission guards and UI badges. */
export interface ToolBehavioralAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Session-level scope passed when resolving dynamic per-session tools. */
export interface ToolScopeContext {
  sessionId: SessionId;
  projectId: ProjectId | null;
  cwd: string;
  delegationDepth?: number;
}

/** Provider that supplies dynamic tools scoped to a specific session (e.g. deferred MCP, toggleable web_fetch, subagent tools). */
export type DynamicToolProvider = (scope: ToolScopeContext) => readonly ToolDefinition[];

/** Descriptor of what a tool call intends to touch, used by permission guards (Slice 1C) and lifecycle hooks. */
export interface ToolTargetDescriptor {
  kind:
    | "read_file"
    | "write_file"
    | "list_dir"
    | "search"
    | "shell_command"
    | "network_fetch"
    | "mcp_tool"
    | "subagent"
    | "meta";
  /** Target paths (raw or resolved) touched by the call, if applicable. */
  paths?: string[];
  /** Resource ID directly targeted by the call (e.g. `read` on an offloaded tool output or attachment). */
  resourceId?: ResourceId;
  /** Raw shell command string, when `kind === "shell_command"`. */
  command?: string;
  /** Shell flavor when `kind === "shell_command"`. */
  shell?: "powershell" | "pwsh" | "cmd" | "bash" | "wsl";
  /** Target URL when `kind === "network_fetch"`. */
  url?: string;
  /** Owning MCP server name when `kind === "mcp_tool"`. */
  mcpServer?: string;
  /** Optional MCP behavioral hints for risk evaluation. */
  mcpAnnotations?: ToolBehavioralAnnotations;
  /** Optional flag for multi-action internal `meta` tools indicating this specific call is read-only. */
  readOnly?: boolean;
  /** Set by a pre-guard lifecycle hook (`ask`) to force interactive approval even when normally auto-allowed. */
  forceAsk?: boolean;
  /** Human-readable reason accompanying `forceAsk`. */
  forceAskReason?: string;
  /** Human-readable one-line summary for approval/audit logs. */
  summary: string;
}

/** Transient pre-execution phase reported by guards (e.g. Guardian review or manual approval). */
export type ToolExecutionPhase = "guardian_reviewing" | "awaiting_approval";

/** Execution context supplied by the Agent Loop when running one tool call. */
export interface ToolExecutionContext {
  sessionId: SessionId;
  turnId: TurnId;
  stepId: StepId;
  callId: string;
  /** Project ID of the owning session, or `null` when unscoped. */
  projectId?: ProjectId | null;
  /** Active working directory (project root, session worktree, or `<dataDir>/workspaces/<sessionId>`). */
  cwd: string;
  /** Effective workspace boundary root (normally equal to `cwd`). */
  workspaceRoot: string;
  /** Sokami data directory root (protected from arbitrary access outside this session's own workspace). */
  sokamiDataRoot: string;
  /** Subagent nesting depth (`0` for root sessions). */
  delegationDepth?: number;
  /** Whether the active session model accepts image parts in tool results. */
  modelSupportsImages: boolean;
  signal: AbortSignal;
  /**
   * Cooperative yield signal fired when a mid-turn user `steer` message is queued or promoted for this session.
   * Passive waiting tools (`wait_agents`, `shell_wait`) should yield early with their live snapshot so the Agent Loop
   * drains the steer immediately; mutating/destructive tools must NOT abort on this signal.
   */
  steerSignal?: AbortSignal;
  /** Emits incremental live preview output (e.g. shell stdout/stderr) to subscribed clients. */
  onDelta(delta: { stream?: "stdout" | "stderr" | "info"; text: string }): void;
  /** Reports a transient pre-execution phase (e.g. `"guardian_reviewing"` or `"awaiting_approval"`, or `null` to clear). */
  onPhase?(phase: ToolExecutionPhase | null): void;
}

/** Additional model-visible context returned by a lifecycle hook to be persisted as `context.message` post-batch. */
export interface ToolHookContextEntry {
  source: string;
  text: string;
}

/** Normalized return value of a tool invocation. */
export interface ToolResult {
  /** Host-only, synchronous acknowledgement inside the same SQLite transaction as the successful tool result. */
  onPersist?(): void;
  content: ModelContentPart[];
  isError: boolean;
  /** Canonical file paths read or modified (used by AGENTS.md discovery & compaction tracking). */
  paths?: { read?: string[]; modified?: string[] };
  /** Structured display payload persisted alongside `tool.result` for rich UI cards (e.g. diff, match count, jobId). */
  details?: JsonObject;
  /** Offloaded resource IDs when output exceeded inline budget. */
  resourceIds?: ResourceId[];
  /** Immutable text backing the compact preview. The handle survives forks of this event. */
  outputRef?: { resourceId: ResourceId; handleId: string; sha256: string };
  truncated?: boolean;
  /** Explicit terminal outcome when not inferred from `isError`. */
  outcome?: "completed" | "error" | "interrupted" | "denied";
  /** Optional hook-injected model-visible context entries recorded post-batch as `context.message`. */
  hookContext?: ToolHookContextEntry[];
}

/** Complete specification of one registered Host tool. */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the arguments accepted by the tool. */
  parameters: JsonObject;
  category: ToolCategory;
  concurrency: ToolConcurrency;
  /**
   * When `true`, the tool enforces its own pagination and UTF-8 byte budget (e.g. `read`) so `ToolService`
   * skips head/tail truncation and avoids re-offloading paginated output into nested `res_...` blobs.
   */
  selfManagedOutputBudget?: boolean;
  /**
   * Optional per-tool execution timeout in milliseconds (`0` disables the uniform fallback timeout for
   * interactive / self-timed tools such as `shell`, `shell_wait`, `wait_agents`, `ask_user`, `exit_plan_mode`).
   */
  timeoutMs?: number;
  /** Optional target extractor invoked before execution for permission/plan checks. */
  describeTarget?(args: JsonObject, cwd: string, sessionId?: SessionId): ToolTargetDescriptor;
  execute(args: JsonObject, ctx: ToolExecutionContext): Promise<ToolResult>;
}

/** Decision returned by a pre-guard lifecycle hook (`PreToolUse`). Cannot bypass downstream permission guards. */
export type ToolPreGuardDecision =
  | { decision: "allow"; updatedArgs?: JsonObject; additionalContext?: string; source?: string }
  | { decision: "ask"; reason?: string; updatedArgs?: JsonObject; additionalContext?: string; source?: string }
  | {
      decision: "deny";
      reason: string;
      outcome?: "denied" | "interrupted";
      additionalContext?: string;
      source?: string;
    };

/** Hook invoked BEFORE permission guards so lifecycle hooks can deny, force approval, or rewrite args before checking. */
export type ToolPreGuardHook = (input: {
  tool: ToolDefinition;
  args: JsonObject;
  target: ToolTargetDescriptor;
  ctx: ToolExecutionContext;
}) => Promise<ToolPreGuardDecision | undefined> | ToolPreGuardDecision | undefined;

/** Decision returned by a registered pre-execute guard (e.g. `@sokami/host-permissions`). */
export type ToolGuardDecision =
  | { decision: "allow"; details?: JsonObject }
  | { decision: "deny"; reason: string; outcome?: "denied" | "interrupted"; details?: JsonObject };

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
  duplicate: "tool.duplicate",
} as const;
export type ToolErrorCode = (typeof ToolErrorCode)[keyof typeof ToolErrorCode];

/** Optional lossless FTS5 tool-output indexer registered by `@sokami/host-search`. */
export interface ToolOutputIndexer {
  /** Returns `false` when search indexing or `tool_output_search` is disabled/unavailable (F-P1-34). */
  isAvailable?(sessionId: SessionId): boolean;
  describeOutput(text: string): string | null;
  hasLostBet(sessionId: SessionId, toolKey: string): boolean;
  markLostBet(sessionId: SessionId, toolKey: string): void;
}

/** Shared execution and output-budget limits. */
export const ToolLimits = {
  /** Default inline text budget per tool output before offloading to `@sokami/host-resources` (32 KiB). */
  defaultMaxOutputBytes: 32 * 1024,
  /** Default inline line count cap before offloading. */
  defaultMaxOutputLines: 500,
  /** Maximum concurrent `shared` tools executing simultaneously within one step. */
  maxConcurrentShared: 8,
  /** Uniform fallback execution timeout for tools that do not manage their own timeout (5 minutes, F-P1-13). */
  defaultExecutionTimeoutMs: 5 * 60 * 1000,
} as const;
export type ToolLimits = typeof ToolLimits;
