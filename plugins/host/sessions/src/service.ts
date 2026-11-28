// SessionService: ctx.sessions. Sessions, their content, turns, compactions, audit events, queue and drafts.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import {
  type ApprovalId,
  type ClarificationId,
  type ItemId,
  type ModelId,
  newId,
  type ProjectId,
  type QueuedMessageId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ModelConfigErrorCode, ModelImagePart, ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type { PromptService } from "@sokami/host-prompts";
import type { ResourceService } from "@sokami/host-resources";
import type { ConnectionId, RpcService } from "@sokami/host-rpc";
import type { SettingsService } from "@sokami/host-settings";
import type { ToolService } from "@sokami/host-tools";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import type { AutoTitle } from "./auto-title.ts";
import { latestSystemSnapshot } from "./build-request.ts";
import { runSessionCompaction } from "./compaction.ts";
import { inspectSessionContext } from "./context-inspector.ts";
import type { SessionEvent } from "./events.ts";
import { type ExportMarkdownOptions, exportSessionToMarkdown } from "./export-markdown.ts";
import { foldContent, foldMarkers, projectActiveEvents, type SummaryState } from "./fold-events.ts";
import { planFork } from "./fork.ts";
import {
  type CompactionEntry,
  type ContextInspection,
  type DraftTarget,
  type ForkCut,
  type QueuedMessage,
  type QueueMode,
  type SessionContent,
  SessionErrorCode,
  SessionSettingsKey,
  type SessionSummary,
  type SessionWorktreeInfo,
  TurnErrorCode,
  type UserAttachment,
} from "./protocol.ts";
import { type SessionContextSource, type StopGateHook, sessionTopic, type TurnRunner } from "./run-turn.ts";
import type { DraftKind, SessionStore } from "./store.ts";
import { type ProjectLookup, readSummary, registeredProject } from "./summary.ts";
import { localDate, renderSystemPrompt, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

const MODEL_IMAGE_MAX_DIM = 1568;
const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/** Decision returned by a `UserPromptSubmit` hook before a new turn begins. */
export type BeforeUserMessageDecision =
  | { block: true; reason: string }
  | { block?: false; additionalContext?: string; source?: string };

/** Async hook invoked before a user message starts a new turn. */
export type BeforeUserMessageHook = (info: {
  sessionId: SessionId;
  projectId: ProjectId | null;
  cwd: string;
  text: string;
  signal?: AbortSignal;
}) => Promise<BeforeUserMessageDecision | undefined> | BeforeUserMessageDecision | undefined;

/** What the service is made of. All of it is created in `apply`. */
export interface SessionServiceParts {
  store: SessionStore;
  runner: TurnRunner;
  titles: AutoTitle;
  rpc: Pick<RpcService, "notify" | "notifyTopic" | "subscribe" | "unsubscribe" | "clearTopic">;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  project: ProjectLookup;
  getResources?: () =>
    | Pick<
        ResourceService,
        "deleteForSession" | "cloneForSession" | "attachToSession" | "ensureImageVariant" | "getBlobPath"
      >
    | undefined;
  getTools?: () =>
    | (Pick<ToolService, "listModelDefinitions"> & Partial<Pick<ToolService, "resolveModelDefinitions">>)
    | undefined;
  getPrompts?: () =>
    | Pick<PromptService, "resolveSlot" | "renderSystem" | "resolveToolDescriptionOverrides">
    | undefined;
  getSettings?: () => Pick<SettingsService, "get"> | undefined;
  dataDir?: () => string | undefined;
  os?: () => string;
  onSessionCreated?: (sessionId: SessionId) => void;
  emitDeleted?: (sessionId: SessionId, deletedSummary?: SessionSummary) => Promise<void> | void;
  onPreCompact?: (info: {
    sessionId: SessionId;
    cwd: string;
    projectId: ProjectId | null;
    trigger: "manual" | "threshold" | "overflow";
    signal?: AbortSignal;
  }) => Promise<void> | void;
  setPermissionModeReader?: (reader: ((sessionId: SessionId) => string | undefined) | undefined) => void;
  now(): number;
}

/** `ctx.sessions`: owns sessions, turns, compactions, queues, audit hooks and drafts. */
export class SessionService extends Service {
  private readonly parts: SessionServiceParts;
  private readonly inflightDeletes = new Map<SessionId, Promise<void>>();
  private readonly inflightCompactions = new Map<
    SessionId,
    { controller: AbortController; promise: Promise<CompactionEntry> }
  >();
  private readonly startingTurns = new Map<
    SessionId,
    { controller: AbortController; promise: Promise<TurnId | undefined> }
  >();
  private readonly contextSources: SessionContextSource[] = [];
  private readonly beforeUserMessageHooks: BeforeUserMessageHook[] = [];
  private readonly stopGates: StopGateHook[] = [];
  private permissionModeReader: ((sessionId: SessionId) => string | undefined) | undefined;

  constructor(ctx: Context, parts: SessionServiceParts) {
    super(ctx, "sessions");
    this.parts = parts;
  }

  /** Registers a disposable context source injected once per active window (`skills-catalog`, `memory-index`, `mcp-catalog`). */
  registerContextSource(source: SessionContextSource): () => void {
    return this.ctx.effect(() => {
      this.contextSources.push(source);
      return () => {
        const index = this.contextSources.indexOf(source);
        if (index !== -1) this.contextSources.splice(index, 1);
      };
    });
  }

  /** Registers a disposable hook run before a user prompt starts a turn (`UserPromptSubmit`). */
  addBeforeUserMessageHook(hook: BeforeUserMessageHook): () => void {
    return this.ctx.effect(() => {
      this.beforeUserMessageHooks.push(hook);
      return () => {
        const index = this.beforeUserMessageHooks.indexOf(hook);
        if (index !== -1) this.beforeUserMessageHooks.splice(index, 1);
      };
    });
  }

  /** Registers a disposable stop-gate hook run before a clean turn finishes (`Stop`). */
  addStopGate(gate: StopGateHook): () => void {
    return this.ctx.effect(() => {
      this.stopGates.push(gate);
      return () => {
        const index = this.stopGates.indexOf(gate);
        if (index !== -1) this.stopGates.splice(index, 1);
      };
    });
  }

  /** Returns true when at least one `UserPromptSubmit` before-user-message hook is registered. */
  hasBeforeUserMessageHooks(): boolean {
    return this.beforeUserMessageHooks.length > 0;
  }

  /** Returns currently registered context sources (consumed by the TurnRunner). */
  listContextSources(): readonly SessionContextSource[] {
    return [...this.contextSources];
  }

  /** Returns currently registered stop gates (consumed by the TurnRunner). */
  listStopGates(): readonly StopGateHook[] {
    return [...this.stopGates];
  }

  /** Returns the full decoded event log for `sessionId` (used by search indexing, memory distillation and export). */
  getEvents(sessionId: SessionId): SessionEvent[] {
    this.parts.store.requireSummary(sessionId);
    return this.parts.store.events(sessionId);
  }

  /** Resolves the effective working directory for `sessionId` (session worktree, project path, or scratch workspace). */
  resolveCwd(sessionId: SessionId): string {
    const summary = this.parts.store.requireSummary(sessionId);
    if (summary.worktree !== null && summary.worktree.path !== "") {
      return summary.worktree.path;
    }
    const proj = registeredProject(summary.projectId, this.parts.project);
    if (proj !== null) return proj.path;
    const dataDir = this.parts.dataDir?.();
    if (dataDir !== undefined && dataDir !== "") {
      return join(dataDir, "workspaces", sessionId);
    }
    return process.cwd();
  }

  /** Registers an optional permission-mode reader (supplied by `@sokami/host-permissions`) for `step.started` auditing. */
  registerPermissionModeReader(reader: (sessionId: SessionId) => string | undefined): () => void {
    this.permissionModeReader = reader;
    this.parts.setPermissionModeReader?.(reader);
    return () => {
      if (this.permissionModeReader === reader) {
        this.permissionModeReader = undefined;
        this.parts.setPermissionModeReader?.(undefined);
      }
    };
  }

  /** True when a turn is currently running or starting (running UserPromptSubmit hooks) on `sessionId`. */
  isRunning(sessionId: SessionId): boolean {
    return this.parts.runner.has(sessionId) || this.startingTurns.has(sessionId);
  }

  /** True when a manual compaction is currently executing on `sessionId`. */
  isCompacting(sessionId: SessionId): boolean {
    return this.inflightCompactions.has(sessionId);
  }

  /** Aborts and awaits all active turn-start hooks and manual compactions cleanly during Host shutdown. */
  async shutdown(): Promise<void> {
    const activeStarts = [...this.startingTurns.values()];
    for (const item of activeStarts) {
      item.controller.abort();
    }
    const activeCompactions = [...this.inflightCompactions.values()];
    for (const item of activeCompactions) {
      item.controller.abort();
    }
    await Promise.allSettled([
      ...activeStarts.map((item) => item.promise),
      ...activeCompactions.map((item) => item.promise),
    ]);
  }

  /**
   * Delivers a system/subagent context payload into an active turn's post-step boundary (triggers a continuation step
   * if the model is finishing with text-only output). Returns `false` if no turn is accepting in-turn delivery.
   */
  deliverTurnContext(sessionId: SessionId, input: { source: string; text: string }): boolean {
    return this.parts.runner.enqueuePostStepContext(sessionId, input);
  }

  list(): SessionSummary[] {
    return this.parts.store.summaries().map((summary) => this.read(summary));
  }

  getSummary(sessionId: SessionId): SessionSummary | undefined {
    const summary = this.parts.store.summary(sessionId);
    return summary === undefined ? undefined : this.read(summary);
  }

  /**
   * Appends an immutable `context.message` event so model-visible notices (mode changes, rules) are recorded.
   * When `sessionId` is mid-tool-batch, defers persistence until after all `tool.result`s commit so the LLM
   * message sequence never interleaves a `user` message between `assistant(toolCall)` and `toolResult`.
   */
  appendContextMessage(sessionId: SessionId, input: { source: string; text: string; turnId?: TurnId | null }): void {
    const write = (): void => {
      const { store, now } = this.parts;
      if (store.summary(sessionId) === undefined) return;
      const time = now();
      store.write(sessionId, time, (append) => {
        append({
          type: "context.message",
          turnId: input.turnId ?? null,
          body: { itemId: newId("itm", time), source: input.source, text: input.text },
        });
      });
    };
    if (this.parts.runner.enqueuePostBatch(sessionId, write)) return;
    write();
  }

  /**
   * Records an immutable `permission.mode_changed` audit event and pushes updated timeline markers.
   * Plan-approval mode transitions defer post-batch so `plan.adopted -> permission.mode_changed -> permission-mode`
   * stay strictly ordered; manual mid-batch switches record and broadcast immediately for instant UI feedback.
   */
  recordPermissionModeChanged(
    sessionId: SessionId,
    input: { previousMode: string; mode: string; reason?: string },
  ): void {
    const write = (): void => {
      const { store, now } = this.parts;
      if (store.summary(sessionId) === undefined) return;
      const { result, summary } = store.write(sessionId, now(), (append) =>
        append({
          type: "permission.mode_changed",
          turnId: null,
          body: {
            previousMode: input.previousMode,
            mode: input.mode,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          },
        }),
      );
      if (summary.lastTurn !== null) {
        this.publishMarkers(sessionId, result.seq);
      }
    };
    if (input.reason === "plan_approved" && this.parts.runner.enqueuePostBatch(sessionId, write)) return;
    write();
  }

  /** Records an immutable `approval.requested` audit event inside `turnId`. */
  recordApprovalRequested(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      approvalId: ApprovalId;
      toolName: string;
      summary: string;
      riskLevel: "low" | "medium" | "high" | "critical";
      reason: string;
      command?: string;
      paths?: string[];
    },
  ): void {
    const { store, now } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    store.write(sessionId, now(), (append) => {
      append({
        type: "approval.requested",
        turnId,
        body: {
          approvalId: input.approvalId,
          toolName: input.toolName,
          summary: input.summary,
          riskLevel: input.riskLevel,
          reason: input.reason,
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.paths === undefined ? {} : { paths: input.paths }),
        },
      });
    });
  }

  /** Records an immutable `approval.resolved` audit event inside `turnId`. */
  recordApprovalResolved(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      approvalId: ApprovalId;
      decision: "allow_once" | "allow_session" | "allow_always" | "deny" | "cancelled";
      reason?: string;
    },
  ): void {
    const { store, now } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    store.write(sessionId, now(), (append) => {
      append({
        type: "approval.resolved",
        turnId,
        body: {
          approvalId: input.approvalId,
          decision: input.decision,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
      });
    });
  }

  /** Records an immutable `clarification.requested` audit event inside `turnId`. */
  recordClarificationRequested(
    sessionId: SessionId,
    turnId: TurnId,
    input: { clarificationId: ClarificationId; questionCount: number; titles: string[] },
  ): void {
    const { store, now } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    store.write(sessionId, now(), (append) => {
      append({
        type: "clarification.requested",
        turnId,
        body: {
          clarificationId: input.clarificationId,
          questionCount: input.questionCount,
          titles: input.titles,
        },
      });
    });
  }

  /** Records an immutable `clarification.resolved` audit event inside `turnId`. */
  recordClarificationResolved(
    sessionId: SessionId,
    turnId: TurnId,
    input: { clarificationId: ClarificationId; cancelled: boolean; skippedAll: boolean; answerCount: number },
  ): void {
    const { store, now } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    store.write(sessionId, now(), (append) => {
      append({
        type: "clarification.resolved",
        turnId,
        body: {
          clarificationId: input.clarificationId,
          cancelled: input.cancelled,
          skippedAll: input.skippedAll,
          answerCount: input.answerCount,
        },
      });
    });
  }

  /** Records a pending `plan.proposed` item inside the active turn and notifies subscribed clients. */
  recordPlanProposed(
    sessionId: SessionId,
    turnId: TurnId,
    input: { planId: ApprovalId; title: string; markdown: string; resourceId: ResourceId | null },
  ): ItemId {
    const { store, now, rpc } = this.parts;
    const time = now();
    const itemId = newId("itm", time);
    const { result: evt } = store.write(sessionId, time, (append) =>
      append({
        type: "plan.proposed",
        turnId,
        body: {
          itemId,
          planId: input.planId,
          title: input.title,
          markdown: input.markdown,
          resourceId: input.resourceId,
        },
      }),
    );
    rpc.notifyTopic(sessionTopic(sessionId), "item/started", {
      sessionId,
      seq: evt.seq,
      turnId,
      item: {
        type: "planProposal",
        id: itemId,
        planId: input.planId,
        title: input.title,
        markdown: input.markdown,
        resourceId: input.resourceId,
        status: "pending",
        startedAt: evt.createdAt,
      },
    });
    return itemId;
  }

  /** Records the resolution of a `plan.proposed` item and notifies subscribed clients. */
  recordPlanResolved(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      itemId: ItemId;
      planId: ApprovalId;
      title: string;
      markdown: string;
      resourceId: ResourceId | null;
      startedAt: number;
      status: "approved_keep" | "approved_clear" | "revised" | "cancelled";
      feedback?: string;
    },
  ): void {
    const { store, now, rpc } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    const time = now();
    const { result: evt } = store.write(sessionId, time, (append) =>
      append({
        type: "plan.resolved",
        turnId,
        body: {
          itemId: input.itemId,
          planId: input.planId,
          status: input.status,
          ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        },
      }),
    );
    rpc.notifyTopic(sessionTopic(sessionId), "item/completed", {
      sessionId,
      seq: evt.seq,
      turnId,
      item: {
        type: "planProposal",
        id: input.itemId,
        planId: input.planId,
        title: input.title,
        markdown: input.markdown,
        resourceId: input.resourceId,
        status: input.status,
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        startedAt: input.startedAt,
        completedAt: evt.createdAt,
      },
    });
  }

  /**
   * Records an approved plan baseline (`clearContext: true` starts model replay cleanly from this plan).
   * Deferred post-batch when called inside `propose_plan` so `tool.result(propose_plan)` commits first!
   */
  adoptPlan(
    sessionId: SessionId,
    input: { planId: ApprovalId; title: string; markdown: string; clearContext: boolean; turnId?: TurnId | null },
  ): void {
    const write = (): void => {
      const { store, now } = this.parts;
      if (store.summary(sessionId) === undefined) return;
      const time = now();
      store.write(sessionId, time, (append) => {
        append({
          type: "plan.adopted",
          turnId: input.turnId ?? null,
          body: {
            planId: input.planId,
            title: input.title,
            markdown: input.markdown,
            clearContext: input.clearContext,
          },
        });
      });
    };
    if (this.parts.runner.enqueuePostBatch(sessionId, write)) return;
    write();
  }

  /**
   * Returns `seq`-cursor-tracked role-tagged context entries for Guardian review (`user-instruction` / `constraint` / `fact`).
   * Uses `event.seq > afterSeq` so long sessions (>24 events) NEVER lose incremental user instructions!
   */
  recentContextForGuardian(
    sessionId: SessionId,
    afterSeq = 0,
  ): Array<{ seq: number; tag: "user-instruction" | "constraint" | "fact"; text: string }> {
    const events = projectActiveEvents(this.parts.store.events(sessionId));
    const items: Array<{ seq: number; tag: "user-instruction" | "constraint" | "fact"; text: string }> = [];
    for (const event of events) {
      if (event.seq <= afterSeq) continue;
      if (event.type === "user.message") {
        items.push({ seq: event.seq, tag: "user-instruction", text: event.body.text.slice(0, 2000) });
      } else if (event.type === "context.message") {
        const tag =
          event.body.source === "project-rules" || event.body.source === "permission-mode" ? "constraint" : "fact";
        items.push({ seq: event.seq, tag, text: event.body.text.slice(0, 1500) });
      } else if (event.type === "tool.result") {
        const text = event.body.content
          .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
          .map((p) => p.text)
          .join("\n")
          .slice(0, 800);
        if (text !== "") {
          items.push({ seq: event.seq, tag: "fact", text: `tool ${event.body.toolName}: ${text}` });
        }
      }
    }
    return afterSeq === 0 ? items.slice(-24) : items.slice(-48);
  }

  create(input: {
    projectId: ProjectId | null;
    modelId: ModelId;
    protocol?: ModelProtocol | null;
    reasoning: ReasoningLevel;
    parentSessionId?: SessionId;
    kind?: "root" | "subagent";
    agentRole?: string;
    delegationDepth?: number;
    worktree?: SessionWorktreeInfo;
  }): SessionSummary {
    const { store, now } = this.parts;
    const { projectId, modelId, reasoning } = input;
    const protocol = input.protocol ?? null;
    this.requireProject(projectId);
    if (input.worktree !== undefined && projectId === null) {
      throw invalid("worktree", "worktree sessions require a registered projectId");
    }
    const model = this.requireSelection(modelId, reasoning, protocol);
    const time = now();
    const sessionId = newId("ses", time);
    const { summary } = store.write(sessionId, time, (append) =>
      append({
        type: "session.created",
        turnId: null,
        body: {
          projectId,
          modelId,
          modelName: model.name,
          ...(protocol === null ? {} : { protocol }),
          reasoning,
          ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
          ...(input.delegationDepth === undefined ? {} : { delegationDepth: input.delegationDepth }),
          ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
        },
      }),
    );
    this.parts.onSessionCreated?.(sessionId);
    return this.publish(summary);
  }

  /** Updates archive, pin, tags, or worktree metadata on `sessionId` via an immutable `session.meta_updated` event. */
  updateMeta(
    sessionId: SessionId,
    patch: {
      archived?: boolean;
      pinned?: boolean;
      tags?: string[];
      worktree?: SessionWorktreeInfo | null;
    },
  ): SessionSummary {
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    if (patch.worktree === null && this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot detach worktree while a turn is running", {
        details: { sessionId },
      });
    }
    const time = now();
    const nextArchivedAt =
      patch.archived === undefined ? undefined : patch.archived ? (current.archivedAt ?? time) : null;
    const normalizedTags =
      patch.tags === undefined
        ? undefined
        : [...new Set(patch.tags.map((t) => t.trim().slice(0, 32).trim()).filter((t) => t.length > 0))].slice(0, 20);
    const body = {
      ...(nextArchivedAt !== undefined ? { archivedAt: nextArchivedAt } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
      ...(patch.worktree !== undefined ? { worktree: patch.worktree } : {}),
    };
    if (Object.keys(body).length === 0) return this.read(current);
    const { summary } = store.write(sessionId, time, (append) =>
      append({ type: "session.meta_updated", turnId: null, body }),
    );
    return this.publish(summary);
  }

  /** Exports `sessionId`'s full conversation transcript as portable Markdown. */
  exportMarkdown(
    sessionId: SessionId,
    options?: ExportMarkdownOptions,
  ): { markdown: string; suggestedFilename: string } {
    const summaryState = this.parts.store.requireSummary(sessionId);
    const events = this.parts.store.events(sessionId);
    return exportSessionToMarkdown(this.read(summaryState), events, options);
  }

  rename(sessionId: SessionId, title: string): SessionSummary {
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    if (current.title === title) return this.read(current);
    const { summary } = store.write(sessionId, now(), (append) =>
      append({ type: "session.renamed", turnId: null, body: { title, source: "user" } }),
    );
    return this.publish(summary);
  }

  setModel(
    sessionId: SessionId,
    modelId: ModelId,
    reasoning: ReasoningLevel,
    protocol: ModelProtocol | null = null,
  ): SessionSummary {
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    const model = this.requireSelection(modelId, reasoning, protocol);
    if (current.modelId === modelId && current.protocol === protocol && current.reasoning === reasoning) {
      return this.read(current);
    }
    const { result, summary } = store.write(sessionId, now(), (append) =>
      append({
        type: "session.model_changed",
        turnId: null,
        body: { modelId, modelName: model.name, ...(protocol === null ? {} : { protocol }), reasoning },
      }),
    );
    const published = this.publish(summary);
    if (summary.lastTurn !== null) {
      this.publishMarkers(sessionId, result.seq);
    }
    return published;
  }

  fork(sessionId: SessionId, turnId: TurnId, cut: ForkCut): SessionSummary {
    const { store, now } = this.parts;
    const source = store.requireSummary(sessionId);
    const plan = planFork(store.events(sessionId), turnId, cut);
    if (plan === "not_found") {
      throw new SokamiError(TurnErrorCode.notFound, "the session has no such turn", { details: { sessionId, turnId } });
    }
    if (plan === "not_ended") {
      throw new SokamiError(TurnErrorCode.notEnded, "the turn is still running", { details: { sessionId, turnId } });
    }
    if (plan === "not_forkable") {
      throw new SokamiError(TurnErrorCode.notForkable, "cannot fork before a turn that has been compacted", {
        details: { sessionId, turnId },
      });
    }
    const byUser = store.titleMarks(sessionId).renamedByUser;
    const time = now();
    const targetId = newId("ses", time);
    const { summary } = store.fork(
      {
        sourceId: sessionId,
        targetId,
        throughSeq: plan.throughSeq,
        now: time,
        draft: plan.draft ?? "",
        ...(plan.draftAttachments === undefined ? {} : { draftAttachments: plan.draftAttachments }),
      },
      (append, inherited) => {
        append({ type: "session.forked", turnId: null, body: { from: { sessionId, turnId, cut } } });
        if (inherited.lastTurn !== null && inherited.title !== source.title) {
          append({
            type: "session.renamed",
            turnId: null,
            body: { title: source.title, source: byUser ? "user" : "auto" },
          });
        }
        if (
          inherited.modelId !== source.modelId ||
          inherited.protocol !== source.protocol ||
          inherited.reasoning !== source.reasoning
        ) {
          const modelName = this.parts.models.getModel(source.modelId)?.name;
          append({
            type: "session.model_changed",
            turnId: null,
            body: {
              modelId: source.modelId,
              ...(modelName === undefined ? {} : { modelName }),
              ...(source.protocol === null ? {} : { protocol: source.protocol }),
              reasoning: source.reasoning,
            },
          });
        }
      },
    );
    // Register shared resource references (many-to-many) for every inherited attachment, tool output, plan & draft
    // so deleting the source session never orphans forked resources while keeping all ResourceIds intact!
    const resources = this.parts.getResources?.();
    if (resources !== undefined) {
      const refIds: ResourceId[] = [];
      for (const evt of store.events(targetId)) {
        if (evt.type === "user.message" && evt.body.attachments !== undefined) {
          for (const att of evt.body.attachments) refIds.push(att.resourceId);
        } else if (evt.type === "tool.result" && evt.body.resourceIds !== undefined) {
          refIds.push(...evt.body.resourceIds);
        } else if (evt.type === "plan.proposed" && evt.body.resourceId !== null) {
          refIds.push(evt.body.resourceId);
        }
      }
      if (plan.draftAttachments !== undefined) {
        for (const att of plan.draftAttachments) refIds.push(att.resourceId);
      }
      if (refIds.length > 0) resources.cloneForSession(refIds, targetId);
    }
    this.parts.onSessionCreated?.(targetId);
    return this.publish(summary);
  }

  async delete(sessionId: SessionId): Promise<void> {
    const existing = this.inflightDeletes.get(sessionId);
    if (existing !== undefined) {
      await existing.catch(() => {});
    }
    const { store, runner, titles, rpc } = this.parts;
    store.requireSummary(sessionId);
    const run = (async () => {
      for (;;) {
        store.requireSummary(sessionId);
        const starting = this.startingTurns.get(sessionId);
        if (starting !== undefined) {
          starting.controller.abort();
          await starting.promise.catch(() => {});
          continue;
        }
        const compacting = this.inflightCompactions.get(sessionId);
        if (compacting !== undefined) {
          compacting.controller.abort();
          await compacting.promise.catch(() => {});
          continue;
        }
        if (!runner.has(sessionId)) break;
        await runner.stop(sessionId);
      }
      titles.abort(sessionId);
      const deletedSummary = this.read(store.requireSummary(sessionId));
      store.remove(sessionId);
      // Await downstream listeners (e.g. `tool-shell` killing background processes, `subagents` cleaning worktrees)
      // BEFORE deleting the scratch workspace directory so Windows never fails with EBUSY!
      await Promise.resolve(this.parts.emitDeleted?.(sessionId, deletedSummary)).catch(() => {});
      const resources = this.parts.getResources?.();
      if (resources !== undefined) {
        await resources.deleteForSession(sessionId).catch(() => {});
      }
      const dataDir = this.parts.dataDir?.();
      if (dataDir !== undefined && dataDir !== "") {
        await rm(join(dataDir, "workspaces", sessionId), { recursive: true, force: true }).catch(() => {});
      }
      rpc.notify("session/removed", { sessionId });
      rpc.clearTopic(sessionTopic(sessionId));
    })();
    this.inflightDeletes.set(sessionId, run);
    try {
      await run;
    } finally {
      if (this.inflightDeletes.get(sessionId) === run) {
        this.inflightDeletes.delete(sessionId);
      }
    }
  }

  subscribe(connection: ConnectionId, sessionId: SessionId, afterSeq?: number): SessionContent {
    const { store, runner, rpc } = this.parts;
    store.requireSummary(sessionId);
    if (afterSeq !== undefined && afterSeq > store.lastSeq(sessionId)) {
      throw invalid("afterSeq", "must not be greater than the session's seq");
    }
    const content = foldContent(sessionId, store.events(sessionId), afterSeq, {
      resolveModelName: (id) => this.parts.models.getModel(id)?.name,
    });
    const running = runner.running(sessionId);
    if (running !== undefined) {
      for (const { turn, items } of content.turns) {
        if (turn.id !== running.turnId) continue;
        for (const liveItem of running.items) {
          const index = items.findIndex((item) => item.id === liveItem.id);
          if (index !== -1) items[index] = liveItem;
        }
      }
    }
    rpc.subscribe(connection, sessionTopic(sessionId));
    return content;
  }

  unsubscribe(connection: ConnectionId, sessionId: SessionId): void {
    this.parts.rpc.unsubscribe(connection, sessionTopic(sessionId));
  }

  private effectiveProject(summary: SummaryState): { name: string; path: string } | null {
    const base = registeredProject(summary.projectId, this.parts.project);
    if (base !== null && summary.worktree !== null && summary.worktree.path !== "") {
      return { name: base.name, path: summary.worktree.path };
    }
    return base;
  }

  /** Returns dual-metric context usage, 6-bucket breakdown, loaded AGENTS.md files and live prompt preview. */
  inspectContext(sessionId: SessionId): ContextInspection {
    const { store, models, now } = this.parts;
    const summary = store.requireSummary(sessionId);
    const events = store.events(sessionId);
    const model = models.getModel(summary.modelId);
    const contextWindow = model?.contextWindow ?? 128_000;
    const proj = this.effectiveProject(summary);
    const tools = this.parts.getTools?.();
    const prompts = this.parts.getPrompts?.();
    const resources = this.parts.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const toolOverrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const cwd = this.resolveCwd(sessionId);
    const currentTools =
      tools?.resolveModelDefinitions !== undefined
        ? tools.resolveModelDefinitions(
            { sessionId, projectId: summary.projectId, cwd, delegationDepth: summary.delegationDepth },
            toolOverrides,
          )
        : (tools?.listModelDefinitions(toolOverrides) ?? []);
    const osName = this.parts.os?.() ?? process.platform;

    let currentSystemPrompt: string;
    let currentSystemRevision: string | null = null;
    if (prompts !== undefined) {
      const rendered = prompts.renderSystem(summary.projectId, {
        date: localDate(now()),
        os: osName,
        project: proj,
        hasTools: currentTools.length > 0,
      });
      currentSystemPrompt = rendered.content;
      currentSystemRevision = rendered.revision;
    } else {
      currentSystemPrompt = renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
        date: localDate(now()),
        os: osName,
        project: proj,
      });
    }

    return inspectSessionContext({
      events,
      contextWindow,
      currentSystemPrompt,
      currentSystemRevision,
      currentTools,
      ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
    });
  }

  /** Manually triggers context compaction (`prefix_replay` for session model, `serialized_transcript` for auxiliary). */
  async compact(sessionId: SessionId, instructions?: string): Promise<CompactionEntry> {
    const { store, models, rpc, now } = this.parts;
    const summary = store.requireSummary(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot compact while a turn is running", {
        details: { sessionId },
      });
    }
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }
    const prompts = this.parts.getPrompts?.();
    const tools = this.parts.getTools?.();
    const resources = this.parts.getResources?.();
    const settings = this.parts.getSettings?.();
    const compactionModelId = settings?.get(SessionSettingsKey.compactionModel) ?? null;
    const proj = this.effectiveProject(summary);
    const osName = this.parts.os?.() ?? process.platform;
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const controller = new AbortController();
    const cwd = this.resolveCwd(sessionId);
    const resolvedTools =
      tools?.resolveModelDefinitions !== undefined
        ? tools.resolveModelDefinitions(
            { sessionId, projectId: summary.projectId, cwd, delegationDepth: summary.delegationDepth },
            prompts?.resolveToolDescriptionOverrides(summary.projectId),
          )
        : (tools?.listModelDefinitions(prompts?.resolveToolDescriptionOverrides(summary.projectId)) ?? []);

    // Register in-flight compaction lock SYNCHRONOUSLY before awaiting `onPreCompact` to prevent TOCTOU races.
    const promise = (async (): Promise<CompactionEntry> => {
      if (this.parts.onPreCompact !== undefined) {
        await Promise.resolve(
          this.parts.onPreCompact({
            sessionId,
            cwd,
            projectId: summary.projectId,
            trigger: "manual",
            signal: controller.signal,
          }),
        ).catch(() => {});
      }
      if (controller.signal.aborted) {
        throw new SokamiError(SessionErrorCode.compactionRunning, "compaction was aborted before starting", {
          details: { sessionId },
        });
      }
      return runSessionCompaction(
        {
          store,
          models,
          rpc,
          now,
          getCompactionPrompt: (pid) => prompts?.resolveSlot("compaction", pid).content ?? "",
          getFallbackSystemPrompt: (events) => {
            const locked = latestSystemSnapshot(events);
            if (locked !== undefined) return locked.content;
            if (prompts !== undefined) {
              return prompts.renderSystem(summary.projectId, {
                date: localDate(now()),
                os: osName,
                project: proj,
                hasTools: resolvedTools.length > 0,
              }).content;
            }
            return renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: osName,
              project: proj,
            });
          },
          getTools: () => resolvedTools,
          ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
          ...(resources === undefined
            ? {}
            : {
                hydrateImages: async (imageIds, signal) => {
                  const map = new Map<ResourceId, ModelImagePart>();
                  for (const id of imageIds) {
                    if (signal?.aborted) break;
                    try {
                      const variant = await resources.ensureImageVariant(id, {
                        maxDimension: MODEL_IMAGE_MAX_DIM,
                        maxBytes: MODEL_IMAGE_MAX_BYTES,
                      });
                      if (signal?.aborted) break;
                      map.set(id, {
                        type: "image",
                        mimeType: variant.mimeType,
                        data: Buffer.from(variant.buffer).toString("base64"),
                      });
                    } catch {
                      // Skip broken image; compaction proceeds cleanly.
                    }
                  }
                  return map;
                },
              }),
        },
        {
          sessionId,
          trigger: "manual",
          ...(instructions === undefined ? {} : { instructions }),
          compactionModelId,
          signal: controller.signal,
        },
      );
    })();

    const record = { controller, promise };
    this.inflightCompactions.set(sessionId, record);
    try {
      const entry = await promise;
      if (store.summary(sessionId) !== undefined) {
        const inspection = this.inspectContext(sessionId);
        rpc.notifyTopic(sessionTopic(sessionId), "session/contextUsage", { sessionId, usage: inspection.usage });
      }
      return entry;
    } finally {
      if (this.inflightCompactions.get(sessionId) === record) {
        this.inflightCompactions.delete(sessionId);
      }
    }
  }

  /** Appends a fresh `system.snapshot` reflecting current prompt configuration (explicitly opted-in cache reset). */
  refreshPrompt(sessionId: SessionId): { revision: string; updated: boolean } {
    const { store, now, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    const events = store.events(sessionId);
    const prompts = this.parts.getPrompts?.();
    const tools = this.parts.getTools?.();
    const proj = this.effectiveProject(summary);
    const cwd = this.resolveCwd(sessionId);
    const osName = this.parts.os?.() ?? process.platform;
    const toolOverrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const resolvedTools =
      tools?.resolveModelDefinitions !== undefined
        ? tools.resolveModelDefinitions(
            { sessionId, projectId: summary.projectId, cwd, delegationDepth: summary.delegationDepth },
            toolOverrides,
          )
        : (tools?.listModelDefinitions(toolOverrides) ?? []);
    const hasTools = resolvedTools.length > 0;

    const rendered =
      prompts !== undefined
        ? prompts.renderSystem(summary.projectId, {
            date: localDate(now()),
            os: osName,
            project: proj,
            hasTools,
          })
        : {
            content: renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: osName,
              project: proj,
            }),
            revision: `v${SYSTEM_PROMPT_VERSION}`,
          };

    const existing = latestSystemSnapshot(events);
    if (existing !== undefined && existing.revision === rendered.revision && existing.content === rendered.content) {
      return { revision: rendered.revision, updated: false };
    }

    store.write(sessionId, now(), (append) =>
      append({
        type: "system.snapshot",
        turnId: null,
        body: { content: rendered.content, revision: rendered.revision, source: "refresh" },
      }),
    );

    const inspection = this.inspectContext(sessionId);
    rpc.notifyTopic(sessionTopic(sessionId), "session/contextUsage", { sessionId, usage: inspection.usage });
    return { revision: rendered.revision, updated: true };
  }

  startTurn(
    sessionId: SessionId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
    },
  ): TurnId {
    return this.parts.runner.start(sessionId, {
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.extraContexts === undefined ? {} : { extraContexts: input.extraContexts }),
    });
  }

  /** Starts an internal/system-initiated turn (e.g. async subagent wakeup) without injecting a synthetic `user.message`. */
  startSystemTurn(sessionId: SessionId, contexts: ReadonlyArray<{ source: string; text: string }>): TurnId {
    if (this.startingTurns.has(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "a turn is already starting for this session", {
        details: { sessionId },
      });
    }
    return this.parts.runner.start(sessionId, { systemContexts: contexts });
  }

  /** Evaluates all registered `UserPromptSubmit` hooks for `sessionId` and returns either a block reason or collected contexts. */
  async evaluateBeforeUserMessage(
    sessionId: SessionId,
    text: string,
    signal?: AbortSignal,
  ): Promise<{ blockReason?: string; extraContexts: Array<{ source: string; text: string }> }> {
    const hooks = [...this.beforeUserMessageHooks];
    if (hooks.length === 0) return { extraContexts: [] };
    const summary = this.parts.store.summary(sessionId);
    if (summary === undefined) return { extraContexts: [] };
    const cwd = this.resolveCwd(sessionId);
    const extraContexts: Array<{ source: string; text: string }> = [];
    for (const hook of hooks) {
      if (signal?.aborted) {
        return { blockReason: "Aborted before message submission", extraContexts };
      }
      const verdict = await hook({
        sessionId,
        projectId: summary.projectId,
        cwd,
        text,
        ...(signal === undefined ? {} : { signal }),
      });
      if (signal?.aborted) {
        return { blockReason: "Aborted before message submission", extraContexts };
      }
      if (verdict === undefined) continue;
      if (verdict.block === true) {
        return { blockReason: verdict.reason, extraContexts };
      }
      if (verdict.additionalContext !== undefined && verdict.additionalContext.trim() !== "") {
        extraContexts.push({
          source: verdict.source ?? "hook:UserPromptSubmit",
          text: verdict.additionalContext,
        });
      }
    }
    return { extraContexts };
  }

  /** Runs registered `UserPromptSubmit` hooks with per-session concurrency & shutdown tracking, then starts a new turn. */
  async startTurnAsync(
    sessionId: SessionId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
    },
  ): Promise<TurnId> {
    this.parts.store.requireSummary(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        details: { sessionId },
      });
    }
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }

    const controller = new AbortController();
    const promise = (async (): Promise<TurnId> => {
      const evaluated = await this.evaluateBeforeUserMessage(sessionId, input.text, controller.signal);
      if (controller.signal.aborted) {
        throw new SokamiError(TurnErrorCode.notRunning, "turn start was aborted", { details: { sessionId } });
      }
      if (evaluated.blockReason !== undefined) {
        throw new SokamiError(TurnErrorCode.blockedByHook, evaluated.blockReason, {
          details: { sessionId },
        });
      }
      if (this.parts.store.summary(sessionId) === undefined) {
        throw new SokamiError(SessionErrorCode.notFound, "the session does not exist", { details: { sessionId } });
      }
      const collectedContexts = [...(input.extraContexts ?? []), ...evaluated.extraContexts];
      return this.startTurn(sessionId, {
        text: input.text,
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        ...(collectedContexts.length > 0 ? { extraContexts: collectedContexts } : {}),
      });
    })();

    const record = { controller, promise };
    this.startingTurns.set(sessionId, record);
    try {
      return await promise;
    } finally {
      if (this.startingTurns.get(sessionId) === record) {
        this.startingTurns.delete(sessionId);
      }
    }
  }

  /** Auto-starts the next queued turn cleanly (sync fast-path when no `UserPromptSubmit` hooks exist; async lock otherwise). */
  startQueuedTurn(sessionId: SessionId, queued: QueuedMessage): void {
    const { store, rpc } = this.parts;
    if (this.beforeUserMessageHooks.length === 0) {
      try {
        this.parts.runner.start(sessionId, {
          text: queued.text,
          ...(queued.attachments === undefined ? {} : { attachments: queued.attachments }),
          delivery: "queue",
        });
        store.removeQueuedMessageIfExists(sessionId, queued.id);
        rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
      } catch (error) {
        this.ctx.logger.error("failed to start queued turn", { sessionId, error });
      }
      return;
    }

    if (this.isRunning(sessionId) || this.inflightCompactions.has(sessionId)) return;
    const controller = new AbortController();
    const promise = (async (): Promise<TurnId | undefined> => {
      try {
        const evaluated = await this.evaluateBeforeUserMessage(sessionId, queued.text, controller.signal);
        if (controller.signal.aborted || store.summary(sessionId) === undefined) return undefined;
        if (evaluated.blockReason !== undefined) {
          store.removeQueuedMessageIfExists(sessionId, queued.id);
          rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
          this.ctx.logger.warn("queued turn blocked by UserPromptSubmit hook", {
            sessionId,
            messageId: queued.id,
            reason: evaluated.blockReason,
          });
          return undefined;
        }
        const turnId = this.parts.runner.start(sessionId, {
          text: queued.text,
          ...(queued.attachments === undefined ? {} : { attachments: queued.attachments }),
          delivery: "queue",
          ...(evaluated.extraContexts.length > 0 ? { extraContexts: evaluated.extraContexts } : {}),
        });
        store.removeQueuedMessageIfExists(sessionId, queued.id);
        rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
        return turnId;
      } catch (error) {
        this.ctx.logger.error("failed to start queued turn", { sessionId, error });
        return undefined;
      } finally {
        if (this.startingTurns.get(sessionId)?.controller === controller) {
          this.startingTurns.delete(sessionId);
        }
      }
    })();
    const record = { controller, promise };
    this.startingTurns.set(sessionId, record);
    void promise;
  }

  retryTurn(sessionId: SessionId, turnId: TurnId): TurnId {
    return this.parts.runner.start(sessionId, { retryOf: turnId });
  }

  /** Edits an existing turn's user message in-place by rewinding the session tail from `turnId` and starting a new turn. */
  editTurn(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
    },
  ): TurnId {
    return this.parts.runner.start(sessionId, {
      editOf: turnId,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.extraContexts === undefined ? {} : { extraContexts: input.extraContexts }),
    });
  }

  /** Evaluates registered `UserPromptSubmit` hooks before rewinding and restarting an edited turn in-place. */
  async editTurnAsync(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
    },
  ): Promise<TurnId> {
    this.parts.store.requireSummary(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        details: { sessionId },
      });
    }
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }

    const controller = new AbortController();
    const promise = (async (): Promise<TurnId> => {
      const evaluated = await this.evaluateBeforeUserMessage(sessionId, input.text, controller.signal);
      if (controller.signal.aborted) {
        throw new SokamiError(TurnErrorCode.notRunning, "turn edit was aborted", { details: { sessionId } });
      }
      if (evaluated.blockReason !== undefined) {
        throw new SokamiError(TurnErrorCode.blockedByHook, evaluated.blockReason, {
          details: { sessionId },
        });
      }
      if (this.parts.store.summary(sessionId) === undefined) {
        throw new SokamiError(SessionErrorCode.notFound, "the session does not exist", { details: { sessionId } });
      }
      const collectedContexts = [...(input.extraContexts ?? []), ...evaluated.extraContexts];
      return this.editTurn(sessionId, turnId, {
        text: input.text,
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        ...(collectedContexts.length > 0 ? { extraContexts: collectedContexts } : {}),
      });
    })();

    const record = { controller, promise };
    this.startingTurns.set(sessionId, record);
    try {
      return await promise;
    } finally {
      if (this.startingTurns.get(sessionId) === record) {
        this.startingTurns.delete(sessionId);
      }
    }
  }

  interruptTurn(sessionId: SessionId, turnId: TurnId): Promise<void> {
    return this.parts.runner.interrupt(sessionId, turnId);
  }

  /** Stops the currently running turn on `sessionId`, if any (no-op when idle). */
  stopTurn(sessionId: SessionId): Promise<void> {
    return this.parts.runner.stop(sessionId);
  }

  enqueueTurn(
    sessionId: SessionId,
    input: { text: string; attachments?: UserAttachment[]; mode: QueueMode },
  ): QueuedMessage {
    const { store, runner, models, now, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    if (!runner.has(sessionId)) {
      throw new SokamiError(TurnErrorCode.notRunning, "cannot enqueue a message when no turn is running", {
        details: { sessionId },
      });
    }
    const attachments = input.attachments;
    const hasImages = attachments?.some((a) => a.kind === "image") ?? false;
    if (hasImages) {
      const model = models.getModel(summary.modelId);
      if (model !== undefined && !model.input.includes("image")) {
        throw new SokamiError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
          details: { sessionId, modelId: model.id },
        });
      }
    }
    if (attachments !== undefined && attachments.length > 0) {
      this.parts.getResources?.()?.attachToSession(
        attachments.map((a) => a.resourceId),
        sessionId,
      );
    }
    const message = store.enqueueMessage(sessionId, {
      mode: input.mode,
      text: input.text,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      now: now(),
    });
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
    if (input.mode === "steer") runner.notifySteer(sessionId);
    return message;
  }

  listQueue(sessionId: SessionId): QueuedMessage[] {
    this.parts.store.requireSummary(sessionId);
    return this.parts.store.listQueue(sessionId);
  }

  updateQueue(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    patch: { text?: string; mode?: QueueMode },
  ): QueuedMessage {
    const { store, runner, now, rpc } = this.parts;
    store.requireSummary(sessionId);
    const updated = store.updateQueuedMessage(sessionId, messageId, {
      ...(patch.text === undefined ? {} : { text: patch.text }),
      ...(patch.mode === undefined ? {} : { mode: patch.mode }),
      now: now(),
    });
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
    if (updated.mode === "steer") runner.notifySteer(sessionId);
    return updated;
  }

  removeQueue(sessionId: SessionId, messageId: QueuedMessageId): void {
    const { store, rpc } = this.parts;
    store.requireSummary(sessionId);
    store.removeQueuedMessage(sessionId, messageId);
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
  }

  promoteQueue(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): QueuedMessage[] {
    const { store, runner, now, rpc } = this.parts;
    store.requireSummary(sessionId);
    const messages = store.promoteQueuedMessage(sessionId, messageId, mode, now());
    const promoted = messages.find((m) => m.id === messageId);
    if (promoted?.mode === "steer" && !this.isRunning(sessionId) && !this.isCompacting(sessionId)) {
      this.startQueuedTurn(sessionId, promoted);
      const remaining = store.listQueue(sessionId);
      if (remaining.some((m) => m.id === promoted.id)) {
        rpc.notify("session/queueUpdated", { sessionId, messages: remaining });
      }
      return remaining;
    }
    rpc.notify("session/queueUpdated", { sessionId, messages });
    if (messages.some((m) => m.mode === "steer")) runner.notifySteer(sessionId);
    return messages;
  }

  getDraft(target: DraftTarget): string {
    const [kind, id] = this.draftKey(target);
    return this.parts.store.draft(kind, id);
  }

  getDraftRecord(target: DraftTarget): { text: string; attachments?: UserAttachment[] } {
    const [kind, id] = this.draftKey(target);
    const text = this.parts.store.draft(kind, id);
    const attachments = this.parts.store.draftAttachments(kind, id);
    return attachments.length > 0 ? { text, attachments } : { text };
  }

  setDraft(target: DraftTarget, text: string, attachments?: UserAttachment[]): void {
    const [kind, id] = this.draftKey(target);
    if (target.kind === "session" && attachments !== undefined && attachments.length > 0) {
      this.parts.getResources?.()?.attachToSession(
        attachments.map((a) => a.resourceId),
        target.sessionId,
      );
    }
    this.parts.store.setDraft(kind, id, text, attachments);
  }

  private read(summary: SummaryState): SessionSummary {
    return readSummary(summary, this.parts.project);
  }

  private publish(summary: SummaryState): SessionSummary {
    const session = this.read(summary);
    this.parts.rpc.notify("session/updated", { session });
    return session;
  }

  private publishMarkers(sessionId: SessionId, seq: number): void {
    const markers = foldMarkers(this.parts.store.events(sessionId), (id) => this.parts.models.getModel(id)?.name);
    this.parts.rpc.notifyTopic(sessionTopic(sessionId), "session/markersUpdated", {
      sessionId,
      seq,
      markers,
    });
  }

  private requireProject(projectId: ProjectId | null): void {
    if (projectId === null || registeredProject(projectId, this.parts.project) !== null) return;
    throw new SokamiError("project.not_found" satisfies ProjectErrorCode, "the project does not exist or was removed", {
      details: { projectId },
    });
  }

  private requireSelection(
    modelId: ModelId,
    reasoning: ReasoningLevel,
    protocol: ModelProtocol | null,
  ): NonNullable<ReturnType<SessionServiceParts["models"]["getModel"]>> {
    const model = this.parts.models.getModel(modelId);
    if (model === undefined) {
      throw new SokamiError("model.not_found" satisfies ModelConfigErrorCode, "the model does not exist", {
        details: { modelId },
      });
    }
    if (protocol !== null) {
      const provider = this.parts.models.getProvider(model.providerId);
      const supported =
        provider === undefined ? [] : this.parts.models.resolveProtocols(provider.protocol, model).supported;
      if (!supported.includes(protocol)) {
        throw invalid("protocol", "the model does not have this wire protocol enabled");
      }
    }
    if (reasoning !== "off" && !model.reasoningLevels.includes(reasoning)) {
      throw invalid("reasoning", "the model does not have this reasoning level");
    }
    return model;
  }

  private draftKey(target: DraftTarget): [DraftKind, string] {
    if (target.kind === "session") {
      this.parts.store.requireSummary(target.sessionId);
      return ["session", target.sessionId];
    }
    this.requireProject(target.projectId);
    return ["new", target.projectId ?? ""];
  }
}

function invalid(path: string, message: string): RpcError {
  return new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues: [{ path, message }] });
}
