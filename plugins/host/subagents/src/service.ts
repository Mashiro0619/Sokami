// SubagentService (`ctx.subagents`): non-blocking spawn, monotonic permission clamping, event-driven wait_agents, and mailbox delivery.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ProjectId, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { GitService } from "@sokami/host-git";
import type { ModelService } from "@sokami/host-models";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { PermissionService } from "@sokami/host-permissions";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { SessionSummary, SessionWorktreeInfo } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { ToolDefinition, ToolScopeContext } from "@sokami/host-tools";
import { z } from "zod";
import { type SubagentCompletionReceipt, SubagentMailbox } from "./mailbox.ts";
import { SubagentErrorCode, type SubagentInfo, SubagentSettingsKey, type SubagentStatus } from "./protocol.ts";

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  workspace_auto: 2,
  auto_review: 3,
  full_access: 4,
};

/** Monotonic security invariant: a child subagent can NEVER exceed its parent's permission mode. */
export function clampChildPermissionMode(parentMode: PermissionMode, requested?: PermissionMode): PermissionMode {
  if (requested === undefined) return parentMode;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[parentMode] ? requested : parentMode;
}

const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_CONCURRENT = 5;
const MAX_GLOBAL_CONCURRENT_CAP = 30;
const DEFAULT_WAIT_TIMEOUT_SEC = 60;
const MAX_WAIT_TIMEOUT_SEC = 300;
const MAX_REPLY_PREVIEW_CHARS = 1_600;

const spawnArgsSchema = z.strictObject({
  role: z.string().min(1).max(64),
  task: z.string().min(1).max(16_000),
  model: z.string().min(1).max(128).optional(),
  reasoning: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  isolation: z.enum(["inherit", "worktree"]).optional(),
  inheritContext: z.enum(["fresh", "fork"]).optional(),
  permissionMode: z.enum(["plan", "ask", "workspace_auto", "auto_review", "full_access"]).optional(),
});

const sendMessageArgsSchema = z.strictObject({
  agentSessionId: z.custom<SessionId>((v) => isId("ses", v)),
  message: z.string().min(1).max(16_000),
  mode: z.enum(["steer", "followup"]).optional(),
});

const waitArgsSchema = z.strictObject({
  agentSessionIds: z
    .array(z.custom<SessionId>((v) => isId("ses", v)))
    .max(32)
    .optional(),
  mode: z.enum(["any", "all"]).optional(),
  timeoutSeconds: z.number().min(1).max(MAX_WAIT_TIMEOUT_SEC).optional(),
});

const stopArgsSchema = z.strictObject({
  agentSessionId: z.custom<SessionId>((v) => isId("ses", v)),
});

const cleanupWorktreeArgsSchema = z.strictObject({
  agentSessionId: z.custom<SessionId>((v) => isId("ses", v)),
  deleteBranch: z.boolean().optional(),
  force: z.boolean().optional(),
});

export interface SubagentServiceDeps {
  sessions: Pick<
    SessionService,
    | "list"
    | "getSummary"
    | "getEvents"
    | "create"
    | "rename"
    | "startTurn"
    | "enqueueTurn"
    | "stopTurn"
    | "delete"
    | "appendContextMessage"
  > &
    Partial<
      Pick<
        SessionService,
        "isRunning" | "isCompacting" | "startSystemTurn" | "deliverTurnContext" | "updateMeta" | "createSubagentFork"
      >
    >;
  getPermissions: () => Pick<PermissionService, "getMode" | "initSessionMode" | "listPending"> | undefined;
  getModels: () => Pick<ModelService, "listProviders" | "getModel"> | undefined;
  getGit: () => Pick<GitService, "createManagedWorktree" | "cleanupManagedWorktree"> | undefined;
  getSettings: () => Pick<SettingsService, "get"> | undefined;
  getRpc: () => Pick<RpcService, "notify"> | undefined;
  coalesceMs?: number;
}

export class SubagentService extends Service {
  private readonly deps: SubagentServiceDeps;
  private readonly mailbox: SubagentMailbox;
  private readonly terminalWaiters = new Set<
    (
      event:
        | { kind: "receipt"; receipt: SubagentCompletionReceipt }
        | { kind: "deleted"; sessionId: SessionId }
        | { kind: "dispose" },
    ) => void
  >();
  private readonly latestTerminalTurn = new Map<SessionId, TurnId>();
  private readonly replyPreviewCache = new Map<
    SessionId,
    { turnId: TurnId | null; text: string | undefined; errorMessage: string | undefined }
  >();
  private readonly pendingSpawnsByParent = new Map<SessionId, number>();
  private pendingSpawnsTotal = 0;

  constructor(ctx: Context, deps: SubagentServiceDeps) {
    super(ctx, "subagents");
    this.deps = deps;
    this.mailbox = new SubagentMailbox({
      ...(deps.coalesceMs === undefined ? {} : { coalesceMs: deps.coalesceMs }),
      isParentRunning: (pid) => this.isSessionRunning(pid),
      parentExists: (pid) => this.deps.sessions.getSummary(pid) !== undefined,
      deliverWhileRunning: (pid, text) => {
        if (this.deps.sessions.deliverTurnContext !== undefined) {
          return this.deps.sessions.deliverTurnContext(pid, { source: "subagent-result", text });
        }
        this.deps.sessions.appendContextMessage(pid, { source: "subagent-result", text });
        return true;
      },
      deliverIdleWakeup: (pid, text) => {
        if (this.deps.sessions.isCompacting?.(pid) === true) return false;
        try {
          if (this.deps.sessions.startSystemTurn !== undefined) {
            this.deps.sessions.startSystemTurn(pid, [{ source: "subagent-result", text }]);
          } else {
            this.deps.sessions.startTurn(pid, {
              text: "[Subagent completion]",
              extraContexts: [{ source: "subagent-result", text }],
            });
          }
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  private isSessionRunning(sessionId: SessionId): boolean {
    if (this.deps.sessions.isRunning !== undefined) {
      return this.deps.sessions.isRunning(sessionId);
    }
    return this.deps.sessions.getSummary(sessionId)?.lastTurn?.status === "running";
  }

  getMaxDepth(): number {
    const val = this.deps.getSettings()?.get(SubagentSettingsKey.maxDepth);
    return typeof val === "number" && Number.isInteger(val) && val >= 1 ? val : DEFAULT_MAX_DEPTH;
  }

  getMaxConcurrent(): number {
    const val = this.deps.getSettings()?.get(SubagentSettingsKey.maxConcurrent);
    return typeof val === "number" && Number.isInteger(val) && val >= 1 ? val : DEFAULT_MAX_CONCURRENT;
  }

  getGlobalMaxConcurrent(): number {
    return Math.min(MAX_GLOBAL_CONCURRENT_CAP, Math.max(this.getMaxConcurrent() * 3, 15));
  }

  private extractLastAssistantOutcome(sessionId: SessionId): {
    text: string | undefined;
    errorMessage: string | undefined;
  } {
    let text: string | undefined;
    let errorMessage: string | undefined;
    try {
      const events = this.deps.sessions.getEvents(sessionId);
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev?.type !== "assistant.message") continue;
        if (errorMessage === undefined && ev.body.output.outcome === "failed" && ev.body.output.error !== undefined) {
          errorMessage = ev.body.output.error.message || ev.body.output.error.code;
        }
        if (text === undefined) {
          const joined = ev.body.output.blocks
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n")
            .trim();
          if (joined !== "") {
            text = joined.length > MAX_REPLY_PREVIEW_CHARS ? `${joined.slice(0, MAX_REPLY_PREVIEW_CHARS)}...` : joined;
          }
        }
        if (text !== undefined && errorMessage !== undefined) break;
      }
    } catch {
      // Session may be deleted.
    }
    return { text, errorMessage };
  }

  private getCachedLastAssistantOutcome(summary: SessionSummary): {
    text: string | undefined;
    errorMessage: string | undefined;
  } {
    const turnId = summary.lastTurn?.id ?? null;
    const cached = this.replyPreviewCache.get(summary.id);
    if (cached !== undefined && cached.turnId === turnId) {
      return { text: cached.text, errorMessage: cached.errorMessage };
    }
    const outcome = this.extractLastAssistantOutcome(summary.id);
    this.replyPreviewCache.set(summary.id, { turnId, ...outcome });
    return outcome;
  }

  private resolveModelName(modelId: ModelId): string {
    return this.deps.getModels()?.getModel(modelId)?.name ?? modelId;
  }

  private toSubagentInfo(summary: SessionSummary): SubagentInfo | null {
    if (summary.kind !== "subagent" || summary.parentSessionId === undefined) return null;
    const pending = this.deps.getPermissions()?.listPending(summary.id);
    const pendingApprovalCount =
      (pending?.approvals.length ?? 0) + (pending?.clarifications.length ?? 0) + (pending?.plans.length ?? 0);

    const turnStatus = summary.lastTurn?.status;
    let status: SubagentStatus;
    if (pendingApprovalCount > 0) status = "awaiting_approval";
    else if (turnStatus === "running" || this.deps.sessions.isRunning?.(summary.id) === true) status = "running";
    else if (turnStatus === "failed") status = "failed";
    else if (turnStatus === "interrupted") status = "interrupted";
    else status = "completed";

    const interruptReason = status === "interrupted" ? summary.lastTurn?.interruptReason : undefined;
    const outcome = status === "running" ? undefined : this.getCachedLastAssistantOutcome(summary);
    const errorMessage = status === "failed" ? outcome?.errorMessage : undefined;
    return {
      sessionId: summary.id,
      parentSessionId: summary.parentSessionId,
      role: summary.agentRole ?? "worker",
      title: summary.title,
      status,
      ...(interruptReason === undefined ? {} : { interruptReason }),
      ...(errorMessage === undefined ? {} : { errorMessage }),
      modelId: summary.modelId,
      modelName: this.resolveModelName(summary.modelId),
      reasoning: summary.reasoning,
      delegationDepth: summary.delegationDepth ?? 1,
      ...(summary.worktree === undefined ? {} : { worktree: summary.worktree }),
      pendingApprovalCount,
      startedAt: summary.createdAt,
      lastActivityAt: summary.lastActivityAt,
      ...(outcome?.text === undefined ? {} : { lastReplyPreview: outcome.text }),
    };
  }

  listSubagents(parentSessionId?: SessionId): SubagentInfo[] {
    const out: SubagentInfo[] = [];
    for (const s of this.deps.sessions.list()) {
      if (s.kind !== "subagent") continue;
      if (parentSessionId !== undefined && s.parentSessionId !== parentSessionId) continue;
      const info = this.toSubagentInfo(s);
      if (info !== null) out.push(info);
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out;
  }

  /** Collects all descendant subagent sessions (BFS with cycle guard). */
  private collectDescendantSubagents(rootSessionId: SessionId): SessionSummary[] {
    const all = this.deps.sessions.list().filter((s) => s.kind === "subagent" && s.parentSessionId !== undefined);
    const byParent = new Map<SessionId, SessionSummary[]>();
    for (const s of all) {
      if (s.parentSessionId === undefined) continue;
      let list = byParent.get(s.parentSessionId);
      if (list === undefined) {
        list = [];
        byParent.set(s.parentSessionId, list);
      }
      list.push(s);
    }
    const visited = new Set<SessionId>([rootSessionId]);
    const queue: SessionId[] = [rootSessionId];
    const descendants: SessionSummary[] = [];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      const children = byParent.get(current);
      if (children === undefined) continue;
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        descendants.push(child);
        queue.push(child.id);
      }
    }
    return descendants;
  }

  async stopSubagent(sessionId: SessionId): Promise<void> {
    const summary = this.deps.sessions.getSummary(sessionId);
    if (summary === undefined || summary.kind !== "subagent") {
      throw new SokamiError(SubagentErrorCode.notFound, `Subagent session "${sessionId}" not found`);
    }
    await this.deps.sessions.stopTurn(sessionId);
    if (summary.parentSessionId !== undefined) {
      this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: summary.parentSessionId });
    }
  }

  async stopAllSubagents(parentSessionId: SessionId): Promise<number> {
    const descendants = this.collectDescendantSubagents(parentSessionId);
    const active = descendants.filter((s) => {
      const info = this.toSubagentInfo(s);
      return info !== null && (info.status === "running" || info.status === "awaiting_approval");
    });
    await Promise.allSettled(active.map((s) => this.deps.sessions.stopTurn(s.id)));
    const affectedParents = new Set<SessionId>([parentSessionId]);
    for (const s of active) {
      if (s.parentSessionId !== undefined) affectedParents.add(s.parentSessionId);
    }
    for (const pid of affectedParents) {
      this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: pid });
    }
    return active.length;
  }

  /** Creates a root session isolated inside a freshly allocated managed Git worktree. */
  async createWorktreeSession(input: {
    projectId: ProjectId;
    modelId: ModelId;
    protocol?: ModelProtocol | null;
    reasoning: ReasoningLevel;
    baseRef?: string;
    slug?: string;
  }): Promise<SessionSummary> {
    const git = this.deps.getGit();
    if (git === undefined) {
      throw new SokamiError(SubagentErrorCode.worktreeUnavailable, "Git service is unavailable");
    }
    const wt = await git.createManagedWorktree(input.projectId, {
      ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
      ...(input.slug === undefined ? {} : { slug: input.slug }),
    });
    try {
      return this.deps.sessions.create({
        projectId: input.projectId,
        modelId: input.modelId,
        ...(input.protocol === undefined ? {} : { protocol: input.protocol }),
        reasoning: input.reasoning,
        kind: "root",
        worktree: {
          id: wt.worktreeId,
          path: wt.path,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
        },
      });
    } catch (error) {
      await git
        .cleanupManagedWorktree(input.projectId, { path: wt.path, deleteBranch: true, force: true })
        .catch(() => {});
      throw error;
    }
  }

  private resolveRequestedModel(
    parentSummary: SessionSummary,
    requested?: string,
  ): {
    modelId: ModelId;
    protocol: ModelProtocol | null;
    reasoning: ReasoningLevel;
    reasoningLevels?: readonly ReasoningLevel[];
    fallbackWarning?: string;
  } {
    const models = this.deps.getModels();
    const resolveFallback = (): {
      modelId: ModelId;
      protocol: ModelProtocol | null;
      reasoning: ReasoningLevel;
      reasoningLevels?: readonly ReasoningLevel[];
    } => {
      const configuredDefault = this.deps.getSettings()?.get(SubagentSettingsKey.defaultModel);
      if (models !== undefined && typeof configuredDefault === "string" && isId("mdl", configuredDefault)) {
        const defModel = models.getModel(configuredDefault);
        if (defModel !== undefined) {
          const reasoning: ReasoningLevel =
            parentSummary.reasoning !== "off" && defModel.reasoningLevels.includes(parentSummary.reasoning)
              ? parentSummary.reasoning
              : "off";
          return { modelId: defModel.id, protocol: null, reasoning, reasoningLevels: defModel.reasoningLevels };
        }
      }
      const parentModel = models?.getModel(parentSummary.modelId);
      return {
        modelId: parentSummary.modelId,
        protocol: parentSummary.protocol,
        reasoning: parentSummary.reasoning,
        ...(parentModel === undefined ? {} : { reasoningLevels: parentModel.reasoningLevels }),
      };
    };

    if (requested === undefined || requested.trim() === "" || models === undefined) {
      return resolveFallback();
    }
    const q = requested.trim();
    if (isId("mdl", q)) {
      const m = models.getModel(q);
      if (m !== undefined) {
        const reasoning: ReasoningLevel =
          parentSummary.reasoning !== "off" && m.reasoningLevels.includes(parentSummary.reasoning)
            ? parentSummary.reasoning
            : "off";
        return { modelId: m.id, protocol: null, reasoning, reasoningLevels: m.reasoningLevels };
      }
    }
    const lower = q.toLowerCase();
    for (const provider of models.listProviders()) {
      for (const m of provider.models) {
        if (m.name.toLowerCase() === lower || m.modelId.toLowerCase() === lower) {
          const reasoning: ReasoningLevel =
            parentSummary.reasoning !== "off" && m.reasoningLevels.includes(parentSummary.reasoning)
              ? parentSummary.reasoning
              : "off";
          return { modelId: m.id, protocol: null, reasoning, reasoningLevels: m.reasoningLevels };
        }
      }
    }
    const fallback = resolveFallback();
    const fallbackName = this.resolveModelName(fallback.modelId);
    return {
      ...fallback,
      fallbackWarning: `Requested model "${q}" was not found; fell back to "${fallbackName}".`,
    };
  }

  /** Called when any turn finishes; routes subagent completion receipts into parent mailbox & wakes `wait_agents`. */
  handleTurnCompleted(
    summary: SessionSummary,
    status: "completed" | "failed" | "interrupted",
    turnId?: TurnId,
    hasQueuedMessages?: boolean,
  ): void {
    if (summary.kind !== "subagent" || summary.parentSessionId === undefined) return;
    // Update reply preview cache right away for O(1) subsequent `subagents/list` queries.
    const resolvedTurnId = turnId ?? summary.lastTurn?.id;
    const outcome = this.extractLastAssistantOutcome(summary.id);
    this.replyPreviewCache.set(summary.id, { turnId: resolvedTurnId ?? null, ...outcome });

    // If a queued follow-up turn is starting immediately on this child, do NOT emit premature terminal completion!
    if (hasQueuedMessages === true) {
      this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: summary.parentSessionId });
      return;
    }
    if (resolvedTurnId === undefined) return;

    const interruptReason = status === "interrupted" ? summary.lastTurn?.interruptReason : undefined;
    const errorMessage = status === "failed" ? outcome.errorMessage : undefined;
    const completedAt = Date.now();
    this.latestTerminalTurn.set(summary.id, resolvedTurnId);
    const receipt: SubagentCompletionReceipt = {
      childSessionId: summary.id,
      parentSessionId: summary.parentSessionId,
      turnId: resolvedTurnId,
      role: summary.agentRole ?? "worker",
      status,
      ...(interruptReason === undefined ? {} : { interruptReason }),
      ...(errorMessage === undefined ? {} : { errorMessage }),
      summaryText:
        outcome.text ?? (errorMessage !== undefined ? `(subagent failed: ${errorMessage})` : `(subagent ${status})`),
      ...(summary.worktree?.branch === undefined ? {} : { worktreeBranch: summary.worktree.branch }),
      completedAt,
    };
    // Wake active `wait_agents` callers FIRST so they can mark receipts consumed before mailbox wakes an idle parent!
    for (const listener of [...this.terminalWaiters]) {
      listener({ kind: "receipt", receipt });
    }
    this.mailbox.enqueue(receipt);
    this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: summary.parentSessionId });
  }

  handleApprovalChanged(sessionId: SessionId): void {
    const summary = this.deps.sessions.getSummary(sessionId);
    if (summary?.kind === "subagent" && summary.parentSessionId !== undefined) {
      this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: summary.parentSessionId });
    }
  }

  /** Cascade-stops and deletes all descendants concurrently and cleans up clean managed worktrees on session deletion. */
  async handleSessionDeleted(sessionId: SessionId, deletedSummary?: SessionSummary): Promise<void> {
    this.mailbox.clearParent(sessionId);
    this.latestTerminalTurn.delete(sessionId);
    this.replyPreviewCache.delete(sessionId);
    for (const listener of [...this.terminalWaiters]) {
      listener({ kind: "deleted", sessionId });
    }

    // Stop ALL descendants concurrently first so siblings/grandchildren cannot keep running or spawn new children.
    const descendants = this.collectDescendantSubagents(sessionId);
    if (descendants.length > 0) {
      await Promise.allSettled(descendants.map((d) => this.deps.sessions.stopTurn(d.id)));
      const directChildren = descendants.filter((d) => d.parentSessionId === sessionId);
      await Promise.allSettled(directChildren.map((child) => this.deps.sessions.delete(child.id)));
    }

    // Clean up managed worktree owned by the deleted session (non-forced so dirty user work is never destroyed silently).
    if (deletedSummary?.worktree !== undefined && deletedSummary.projectId !== null) {
      const git = this.deps.getGit();
      if (git !== undefined) {
        await git
          .cleanupManagedWorktree(deletedSummary.projectId, {
            path: deletedSummary.worktree.path,
            deleteBranch: true,
            force: false,
          })
          .catch((error) => {
            this.ctx.logger.warn("skipped managed worktree cleanup on session delete", {
              sessionId,
              worktreePath: deletedSummary.worktree?.path,
              error,
            });
          });
      }
    }

    if (deletedSummary?.kind === "subagent" && deletedSummary.parentSessionId !== undefined) {
      this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: deletedSummary.parentSessionId });
    }
  }

  private countActiveSubagents(parentSessionId?: SessionId): number {
    return this.listSubagents(parentSessionId).filter((c) => c.status === "running" || c.status === "awaiting_approval")
      .length;
  }

  /**
   * Builds subagent coordination tools identically across all delegation depths so root and child sessions share
   * the exact same `tools` KV-cache prefix. Depth caps (`delegationDepth >= maxDepth`) are enforced inside
   * `spawn_agent.execute()` and announced via the child's trailing `subagent-policy` context message.
   */
  buildToolsForSession(scope: ToolScopeContext): ToolDefinition[] {
    const tools: ToolDefinition[] = [];

    tools.push({
      name: "spawn_agent",
      description:
        "Spawn an asynchronous parallel subagent session to work on an independent subtask. Returns immediately with the child agentSessionId; use wait_agents, list_agents, or send_agent_message to coordinate.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["role", "task"],
        properties: {
          role: { type: "string", description: "Short role label (e.g. 'explorer', 'coder', 'reviewer', 'tester')." },
          task: { type: "string", description: "Complete, self-contained instructions for the subagent." },
          model: { type: "string", description: "Optional model ID or model name override." },
          reasoning: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
          isolation: {
            type: "string",
            enum: ["inherit", "worktree"],
            description:
              "Use 'worktree' to isolate code edits in a dedicated Git worktree branch. After integrating its branch, recycle it via cleanup_agent_worktree.",
          },
          inheritContext: {
            type: "string",
            enum: ["fresh", "fork"],
            description:
              "Context mode: 'fresh' (default) starts clean sharing static tool/system/rules cache; 'fork' clones the parent's balanced conversation history before this step to reuse warm KV cache for review/follow-up subtasks.",
          },
          permissionMode: {
            type: "string",
            enum: ["plan", "ask", "workspace_auto", "auto_review", "full_access"],
            description:
              "Optional permission mode cap (cannot exceed parent session permission mode). Note: 'plan' is strictly read-only planning and blocks file writes as well as non-readonly shell commands (such as node, npm, python, or test runners) without prompting; omit or use 'ask'/'workspace_auto' if the subagent needs to run tests or CLI commands.",
          },
        },
      },
      category: "meta",
      concurrency: "exclusive",
      describeTarget: (args) => ({
        kind: "subagent",
        summary: `Spawn subagent "${String(args.role ?? "worker")}" (${String(args.isolation ?? "inherit")})`,
      }),
      execute: async (rawArgs, execCtx) => {
        const parsed = spawnArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            content: [{ type: "text", text: `Invalid spawn_agent arguments: ${parsed.error.message}` }],
            isError: true,
            outcome: "error",
          };
        }
        const parent = this.deps.sessions.getSummary(execCtx.sessionId);
        if (parent === undefined) {
          return { content: [{ type: "text", text: "Parent session not found." }], isError: true, outcome: "error" };
        }
        const parentDepth = parent.delegationDepth ?? 0;
        if (parentDepth >= this.getMaxDepth()) {
          return {
            content: [{ type: "text", text: `Subagent delegation depth limit (${this.getMaxDepth()}) reached.` }],
            isError: true,
            outcome: "denied",
          };
        }
        if (parsed.data.isolation === "worktree" && parent.projectId === null) {
          return {
            content: [
              {
                type: "text",
                text: "Worktree isolation requires a registered Git project; this session has no project.",
              },
            ],
            isError: true,
            outcome: "error",
          };
        }

        const selection = this.resolveRequestedModel(parent, parsed.data.model);
        const reasoning = parsed.data.reasoning ?? selection.reasoning;
        if (
          reasoning !== "off" &&
          selection.reasoningLevels !== undefined &&
          !selection.reasoningLevels.includes(reasoning)
        ) {
          return {
            content: [
              {
                type: "text",
                text: `Reasoning level "${reasoning}" is not supported by the selected subagent model (supported: ${selection.reasoningLevels.join(", ") || "off"}).`,
              },
            ],
            isError: true,
            outcome: "error",
          };
        }

        // Synchronously reserve per-parent and global concurrency slots BEFORE any `await` to eliminate TOCTOU races.
        const pendingForParent = this.pendingSpawnsByParent.get(parent.id) ?? 0;
        const activeForParent = this.countActiveSubagents(parent.id);
        if (activeForParent + pendingForParent >= this.getMaxConcurrent()) {
          return {
            content: [
              {
                type: "text",
                text: `Maximum concurrent subagents (${this.getMaxConcurrent()}) reached; wait for or stop an active subagent first.`,
              },
            ],
            isError: true,
            outcome: "error",
          };
        }
        const activeTotal = this.countActiveSubagents();
        if (activeTotal + this.pendingSpawnsTotal >= this.getGlobalMaxConcurrent()) {
          return {
            content: [
              {
                type: "text",
                text: `Global concurrent subagent limit (${this.getGlobalMaxConcurrent()}) reached; wait for or stop active subagents first.`,
              },
            ],
            isError: true,
            outcome: "error",
          };
        }

        this.pendingSpawnsByParent.set(parent.id, pendingForParent + 1);
        this.pendingSpawnsTotal += 1;

        let worktree: SessionWorktreeInfo | undefined;
        let childId: SessionId | undefined;
        try {
          if (parsed.data.isolation === "worktree" && parent.projectId !== null) {
            const git = this.deps.getGit();
            if (git === undefined) {
              return {
                content: [{ type: "text", text: "Git worktree isolation is unavailable in this Host profile." }],
                isError: true,
                outcome: "error",
              };
            }
            const wt = await git.createManagedWorktree(parent.projectId, { slug: parsed.data.role });
            worktree = { id: wt.worktreeId, path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch };
            if (execCtx.signal.aborted) {
              await git
                .cleanupManagedWorktree(parent.projectId, { path: wt.path, deleteBranch: true, force: true })
                .catch(() => {});
              return {
                content: [{ type: "text", text: "Subagent spawn cancelled because the parent turn was stopped." }],
                isError: true,
                outcome: "interrupted",
              };
            }
          }

          const childDepth = parentDepth + 1;
          const requestedInherit = parsed.data.inheritContext ?? "fresh";
          const usedFork = requestedInherit === "fork" && this.deps.sessions.createSubagentFork !== undefined;
          const child = usedFork
            ? (
                this.deps.sessions.createSubagentFork as NonNullable<
                  SubagentServiceDeps["sessions"]["createSubagentFork"]
                >
              )({
                parentSessionId: parent.id,
                beforeStepId: execCtx.stepId,
                modelId: selection.modelId,
                protocol: selection.protocol,
                reasoning,
                agentRole: parsed.data.role,
                delegationDepth: childDepth,
                ...(worktree === undefined ? {} : { worktree }),
              })
            : this.deps.sessions.create({
                projectId: parent.projectId,
                modelId: selection.modelId,
                protocol: selection.protocol,
                reasoning,
                parentSessionId: parent.id,
                kind: "subagent",
                agentRole: parsed.data.role,
                delegationDepth: childDepth,
                ...(worktree === undefined ? {} : { worktree }),
              });
          childId = child.id;

          const compactTitle = `[${parsed.data.role}] ${parsed.data.task.replace(/\s+/g, " ").slice(0, 48)}`;
          this.deps.sessions.rename(child.id, compactTitle);

          const perms = this.deps.getPermissions();
          if (perms !== undefined) {
            const parentMode = perms.getMode(parent.id);
            const childMode = clampChildPermissionMode(parentMode, parsed.data.permissionMode);
            perms.initSessionMode(child.id, childMode, { override: true });
          }

          const policyLines = [
            `You are a delegated subagent (role: "${parsed.data.role}", depth: ${childDepth}/${this.getMaxDepth()}).`,
            "- `memory_save` and `memory_delete` are restricted to the root session; report durable findings in your final reply.",
            ...(childDepth >= this.getMaxDepth()
              ? ["- Maximum delegation depth reached: do NOT call `spawn_agent` (calls will be denied)."]
              : []),
            ...(usedFork
              ? [
                  "- Earlier parent conversation messages were inherited for context; focus strictly on the new delegated task below.",
                ]
              : []),
          ];
          this.deps.sessions.startTurn(child.id, {
            text: parsed.data.task,
            extraContexts: [{ source: "subagent-policy", text: policyLines.join("\n") }],
          });
          this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: parent.id });

          const payload = {
            agentSessionId: child.id,
            role: parsed.data.role,
            status: "running",
            modelName: this.resolveModelName(child.modelId),
            inheritContext: usedFork ? "fork" : "fresh",
            ...(worktree === undefined ? {} : { worktreePath: worktree.path, branch: worktree.branch }),
            ...(selection.fallbackWarning === undefined ? {} : { warning: selection.fallbackWarning }),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: false,
            details: payload,
          };
        } catch (error) {
          if (childId !== undefined) {
            await this.deps.sessions.delete(childId).catch(() => {});
          }
          if (worktree !== undefined && parent.projectId !== null) {
            await this.deps
              .getGit()
              ?.cleanupManagedWorktree(parent.projectId, { path: worktree.path, deleteBranch: true, force: true })
              .catch(() => {});
          }
          throw error;
        } finally {
          const cur = (this.pendingSpawnsByParent.get(parent.id) ?? 1) - 1;
          if (cur <= 0) this.pendingSpawnsByParent.delete(parent.id);
          else this.pendingSpawnsByParent.set(parent.id, cur);
          this.pendingSpawnsTotal = Math.max(0, this.pendingSpawnsTotal - 1);
        }
      },
    });

    tools.push(
      {
        name: "send_agent_message",
        description:
          "Send a live steering message (`steer`) to a running subagent or start a follow-up turn (`followup`) on a finished subagent.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["agentSessionId", "message"],
          properties: {
            agentSessionId: { type: "string", description: "Target subagent sessionId returned by spawn_agent." },
            message: { type: "string", description: "Instruction or steering message." },
            mode: { type: "string", enum: ["steer", "followup"] },
          },
        },
        category: "meta",
        concurrency: "exclusive",
        describeTarget: (args) => ({
          kind: "subagent",
          summary: `Send ${String(args.mode ?? "steer")} message to subagent ${String(args.agentSessionId ?? "")}`,
        }),
        execute: async (rawArgs, execCtx) => {
          const parsed = sendMessageArgsSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
          }
          const child = this.deps.sessions.getSummary(parsed.data.agentSessionId);
          if (child === undefined || child.parentSessionId !== execCtx.sessionId) {
            return {
              content: [
                { type: "text", text: `Subagent "${parsed.data.agentSessionId}" does not belong to this session.` },
              ],
              isError: true,
              outcome: "error",
            };
          }
          if (this.isSessionRunning(child.id)) {
            const queueMode = parsed.data.mode === "followup" ? "queue" : "steer";
            this.deps.sessions.enqueueTurn(child.id, { text: parsed.data.message, mode: queueMode });
            return {
              content: [{ type: "text", text: `Delivered ${queueMode} message to running subagent ${child.id}.` }],
              isError: false,
              details: {
                agentSessionId: child.id,
                role: child.agentRole ?? "worker",
                mode: queueMode,
                message: parsed.data.message,
              },
            };
          }
          // Enforce concurrency limits when reactivating a finished subagent.
          const activeForParent = this.countActiveSubagents(execCtx.sessionId);
          const pendingForParent = this.pendingSpawnsByParent.get(execCtx.sessionId) ?? 0;
          if (activeForParent + pendingForParent >= this.getMaxConcurrent()) {
            return {
              content: [
                {
                  type: "text",
                  text: `Maximum concurrent subagents (${this.getMaxConcurrent()}) reached; wait for or stop an active subagent first.`,
                },
              ],
              isError: true,
              outcome: "error",
            };
          }
          const activeTotal = this.countActiveSubagents();
          if (activeTotal + this.pendingSpawnsTotal >= this.getGlobalMaxConcurrent()) {
            return {
              content: [
                {
                  type: "text",
                  text: `Global concurrent subagent limit (${this.getGlobalMaxConcurrent()}) reached; wait for or stop active subagents first.`,
                },
              ],
              isError: true,
              outcome: "error",
            };
          }
          this.deps.sessions.startTurn(child.id, { text: parsed.data.message });
          this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: execCtx.sessionId });
          return {
            content: [{ type: "text", text: `Started follow-up turn on subagent ${child.id}.` }],
            isError: false,
            details: {
              agentSessionId: child.id,
              role: child.agentRole ?? "worker",
              mode: "followup",
              message: parsed.data.message,
            },
          };
        },
      },
      {
        name: "wait_agents",
        description:
          "Event-driven wait for one (`any`) or all (`all`) spawned subagents to finish, returning their final status and reply summaries. Yields immediately if the user sends a mid-turn steering message while leaving running subagents active.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            agentSessionIds: {
              type: "array",
              items: { type: "string" },
              description: "Specific subagent IDs to wait for (defaults to all currently running subagents).",
            },
            mode: {
              type: "string",
              enum: ["any", "all"],
              description: "Wait for any single agent or all (default 'all').",
            },
            timeoutSeconds: {
              type: "number",
              description: `Max seconds to wait before returning current snapshot (default ${DEFAULT_WAIT_TIMEOUT_SEC}, max ${MAX_WAIT_TIMEOUT_SEC}).`,
            },
          },
        },
        category: "read",
        concurrency: "shared",
        describeTarget: (args) => ({
          kind: "subagent",
          summary: `Wait for subagents (mode=${String(args.mode ?? "all")})`,
        }),
        execute: async (rawArgs, execCtx) => {
          if (execCtx.signal.aborted) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ timedOut: false, aborted: true, steered: false, agents: [] }, null, 2),
                },
              ],
              isError: false,
              outcome: "interrupted",
              details: { timedOut: false, aborted: true, steered: false, agents: [] },
            };
          }
          const parsed = waitArgsSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
          }
          const mode = parsed.data.mode ?? "all";
          const timeoutSec = Math.min(
            MAX_WAIT_TIMEOUT_SEC,
            Math.max(1, parsed.data.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SEC),
          );
          const allChildren = this.listSubagents(execCtx.sessionId);
          const isActive = (info: SubagentInfo): boolean =>
            info.status === "running" || info.status === "awaiting_approval";
          const targets =
            parsed.data.agentSessionIds !== undefined && parsed.data.agentSessionIds.length > 0
              ? allChildren.filter((c) => parsed.data.agentSessionIds?.includes(c.sessionId))
              : allChildren.filter(isActive);

          if (targets.length === 0) {
            return {
              content: [{ type: "text", text: "No active matching subagents to wait for." }],
              isError: false,
              details: { timedOut: false, aborted: false, steered: false, agents: [] },
            };
          }
          const targetIds = new Set(targets.map((t) => t.sessionId));
          const isTerminal = (info: SubagentInfo): boolean =>
            info.status === "completed" || info.status === "failed" || info.status === "interrupted";

          const checkSatisfied = (): SubagentInfo[] | null => {
            const current = this.listSubagents(execCtx.sessionId).filter((c) => targetIds.has(c.sessionId));
            if (current.length === 0) return [];
            if (mode === "any" && current.some(isTerminal)) return current;
            if (mode === "all" && current.every(isTerminal)) return current;
            return null;
          };

          let timedOut = false;
          let steered = false;
          let finalSnap = checkSatisfied();
          if (finalSnap === null) {
            if (execCtx.steerSignal?.aborted === true) {
              steered = true;
            } else {
              await new Promise<void>((resolve) => {
                let done = false;
                const finish = (): void => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  this.terminalWaiters.delete(onEvent);
                  execCtx.signal.removeEventListener("abort", onAbort);
                  execCtx.steerSignal?.removeEventListener("abort", onSteer);
                  resolve();
                };
                const onEvent = (
                  ev:
                    | { kind: "receipt"; receipt: SubagentCompletionReceipt }
                    | { kind: "deleted"; sessionId: SessionId }
                    | { kind: "dispose" },
                ): void => {
                  if (ev.kind === "dispose") {
                    finish();
                    return;
                  }
                  if (ev.kind === "deleted") {
                    if (targetIds.has(ev.sessionId) && checkSatisfied() !== null) finish();
                    return;
                  }
                  if (!targetIds.has(ev.receipt.childSessionId)) return;
                  this.mailbox.markConsumed(ev.receipt.childSessionId, ev.receipt.turnId);
                  if (checkSatisfied() !== null) finish();
                };
                const onAbort = (): void => finish();
                const onSteer = (): void => {
                  steered = true;
                  finish();
                };
                const timer = setTimeout(() => {
                  timedOut = true;
                  finish();
                }, timeoutSec * 1000);
                timer.unref?.();
                this.terminalWaiters.add(onEvent);
                execCtx.signal.addEventListener("abort", onAbort, { once: true });
                execCtx.steerSignal?.addEventListener("abort", onSteer, { once: true });
                // Guard against pre-aborted signals or race between checkSatisfied() and listener registration.
                if (execCtx.signal.aborted || checkSatisfied() !== null) {
                  finish();
                } else if (execCtx.steerSignal?.aborted === true) {
                  steered = true;
                  finish();
                }
              });
            }
            finalSnap = this.listSubagents(execCtx.sessionId).filter((c) => targetIds.has(c.sessionId));
          }

          const wasAborted = execCtx.signal.aborted;
          const wasSteered = !wasAborted && steered;

          // Mark only already-finished targets as consumed so still-running subagents still deliver via mailbox later.
          const agentsPayload = finalSnap.map((a) => {
            const turnId =
              this.latestTerminalTurn.get(a.sessionId) ?? this.deps.sessions.getSummary(a.sessionId)?.lastTurn?.id;
            const alreadyDelivered =
              turnId !== undefined && isTerminal(a) && this.mailbox.wasDelivered(a.sessionId, turnId);
            if (turnId !== undefined && isTerminal(a)) {
              this.mailbox.markConsumed(a.sessionId, turnId);
            }
            return {
              agentSessionId: a.sessionId,
              role: a.role,
              status: a.status,
              ...(a.interruptReason === undefined ? {} : { interruptReason: a.interruptReason }),
              ...(a.errorMessage === undefined ? {} : { error: a.errorMessage }),
              ...(a.worktree === undefined ? {} : { branch: a.worktree.branch, worktreePath: a.worktree.path }),
              ...(alreadyDelivered
                ? { alreadyDeliveredInContext: true }
                : a.lastReplyPreview === undefined
                  ? {}
                  : { summary: a.lastReplyPreview }),
            };
          });

          const incompleteAgents = agentsPayload.filter((a) => a.status === "interrupted" || a.status === "failed");
          const hasIncomplete = incompleteAgents.length > 0;
          const incompleteNote =
            !wasAborted && !wasSteered && !timedOut && hasIncomplete
              ? "One or more subagents ended without completing normally (interrupted or failed). Inspect each agent's status, interruptReason, and error; you can resume an interrupted subagent in place (keeping its context and worktree) via send_agent_message(..., mode='followup')."
              : undefined;

          const responsePayload = {
            timedOut,
            aborted: wasAborted,
            steered: wasSteered,
            ...(hasIncomplete ? { hasIncomplete: true } : {}),
            ...(wasSteered
              ? {
                  note: "Wait interrupted by new user steering input. Address the user's message first; still-running subagents continue working in the background and can be messaged via send_agent_message or awaited again via wait_agents.",
                }
              : incompleteNote !== undefined
                ? { note: incompleteNote }
                : {}),
            agents: agentsPayload,
          };

          return {
            content: [{ type: "text", text: JSON.stringify(responsePayload, null, 2) }],
            isError: false,
            outcome: wasAborted ? "interrupted" : "completed",
            details: {
              timedOut,
              aborted: wasAborted,
              steered: wasSteered,
              ...(hasIncomplete ? { hasIncomplete: true } : {}),
              agents: agentsPayload.map((a) => ({
                agentSessionId: a.agentSessionId,
                role: a.role,
                status: a.status,
                ...("interruptReason" in a && a.interruptReason !== undefined
                  ? { interruptReason: a.interruptReason }
                  : {}),
                ...("error" in a && a.error !== undefined ? { error: a.error } : {}),
                ...(a.branch === undefined ? {} : { branch: a.branch }),
                ...("summary" in a && a.summary !== undefined ? { summary: a.summary } : {}),
              })),
            },
          };
        },
      },
      {
        name: "list_agents",
        description:
          "List all subagents spawned by the current session with their live status, model, and worktree branch.",
        parameters: { type: "object", additionalProperties: false, properties: {} },
        category: "read",
        concurrency: "shared",
        describeTarget: () => ({ kind: "subagent", summary: "List child subagents" }),
        execute: async (_args, execCtx) => {
          const list = this.listSubagents(execCtx.sessionId);
          return {
            content: [{ type: "text", text: JSON.stringify({ agents: list }, null, 2) }],
            isError: false,
            details: {
              count: list.length,
              agents: list.map((a) => ({
                agentSessionId: a.sessionId,
                role: a.role,
                status: a.status,
                ...(a.worktree === undefined ? {} : { branch: a.worktree.branch }),
              })),
            },
          };
        },
      },
      {
        name: "stop_agent",
        description: "Gracefully interrupt a running subagent's current turn.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["agentSessionId"],
          properties: {
            agentSessionId: { type: "string", description: "Target subagent sessionId." },
          },
        },
        category: "meta",
        concurrency: "shared",
        describeTarget: (args) => ({
          kind: "subagent",
          summary: `Stop subagent ${String(args.agentSessionId ?? "")}`,
        }),
        execute: async (rawArgs, execCtx) => {
          const parsed = stopArgsSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
          }
          const child = this.deps.sessions.getSummary(parsed.data.agentSessionId);
          if (child === undefined || child.parentSessionId !== execCtx.sessionId) {
            return {
              content: [
                { type: "text", text: `Subagent "${parsed.data.agentSessionId}" does not belong to this session.` },
              ],
              isError: true,
              outcome: "error",
            };
          }
          await this.stopSubagent(child.id);
          return {
            content: [{ type: "text", text: `Stopped subagent ${child.id}.` }],
            isError: false,
            details: {
              agentSessionId: child.id,
              role: child.agentRole ?? "worker",
              stopped: true,
            },
          };
        },
      },
    );

    const hasWorktreeChildren =
      this.deps.getGit() !== undefined &&
      this.deps.sessions
        .list()
        .some((s) => s.kind === "subagent" && s.parentSessionId === scope.sessionId && s.worktree !== undefined);

    if (hasWorktreeChildren) {
      tools.push({
        name: "cleanup_agent_worktree",
        description:
          "Remove a finished subagent's managed Git worktree, prune git worktree metadata, optionally delete its merged sokami/* branch, and detach the worktree from the child session.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["agentSessionId"],
          properties: {
            agentSessionId: {
              type: "string",
              description: "Target subagent sessionId whose worktree should be removed.",
            },
            deleteBranch: {
              type: "boolean",
              description: "Delete the subagent's sokami/* branch after removing the worktree (default true).",
            },
            force: {
              type: "boolean",
              description:
                "Force removal even if the worktree has uncommitted/untracked files or unmerged commits (default false).",
            },
          },
        },
        category: "meta",
        concurrency: "exclusive",
        describeTarget: (args) => ({
          kind: "subagent",
          summary: `Clean up worktree of subagent ${String(args.agentSessionId ?? "")}`,
        }),
        execute: async (rawArgs, execCtx) => {
          const parsed = cleanupWorktreeArgsSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
          }
          const child = this.deps.sessions.getSummary(parsed.data.agentSessionId);
          if (child === undefined || child.parentSessionId !== execCtx.sessionId) {
            return {
              content: [
                { type: "text", text: `Subagent "${parsed.data.agentSessionId}" does not belong to this session.` },
              ],
              isError: true,
              outcome: "error",
            };
          }
          if (child.worktree === undefined || child.projectId === null) {
            return {
              content: [{ type: "text", text: `Subagent "${child.id}" does not have an attached managed worktree.` }],
              isError: true,
              outcome: "error",
            };
          }
          if (this.isSessionRunning(child.id)) {
            return {
              content: [
                {
                  type: "text",
                  text: `Subagent "${child.id}" is still running; wait for or stop it before cleaning up its worktree.`,
                },
              ],
              isError: true,
              outcome: "error",
            };
          }
          const git = this.deps.getGit();
          if (git === undefined) {
            return {
              content: [{ type: "text", text: "Git service is unavailable in this Host profile." }],
              isError: true,
              outcome: "error",
            };
          }
          const deleteBranch = parsed.data.deleteBranch ?? true;
          const force = parsed.data.force ?? false;
          const wt = child.worktree;
          const res = await git.cleanupManagedWorktree(child.projectId, {
            path: wt.path,
            deleteBranch,
            force,
          });
          this.deps.sessions.updateMeta?.(child.id, { worktree: null });
          this.deps.getRpc()?.notify("subagents/updated", { parentSessionId: execCtx.sessionId });
          const payload = {
            agentSessionId: child.id,
            role: child.agentRole ?? "worker",
            worktreePath: wt.path,
            branch: wt.branch,
            branchDeleted: res.branchDeleted,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: false,
            details: payload,
          };
        },
      });
    }

    return tools;
  }

  dispose(): void {
    this.mailbox.dispose();
    for (const listener of [...this.terminalWaiters]) {
      listener({ kind: "dispose" });
    }
    this.terminalWaiters.clear();
    this.latestTerminalTurn.clear();
    this.replyPreviewCache.clear();
    this.pendingSpawnsByParent.clear();
    this.pendingSpawnsTotal = 0;
  }
}
