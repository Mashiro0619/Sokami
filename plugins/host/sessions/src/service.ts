// SessionService: ctx.sessions. Sessions, their content, turns, compactions, audit events, queue and drafts.

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import {
  type ApprovalId,
  type ClarificationId,
  type ItemId,
  type JsonObject,
  KeyedMutex,
  type ModelId,
  newId,
  type PermissionMode,
  type ProjectId,
  type QueuedMessageId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type StepId,
  type TurnId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ModelConfigErrorCode, ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type { PromptService } from "@sokami/host-prompts";
import type { ResourceService } from "@sokami/host-resources";
import type { ConnectionId, ConnectionOrigin, RpcService } from "@sokami/host-rpc";
import type { SettingsService } from "@sokami/host-settings";
import type { ToolService } from "@sokami/host-tools";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import type { AutoTitle } from "./auto-title.ts";
import { extractPortableTranscript, lastDeclaredTools, latestSystemSnapshot } from "./build-request.ts";
import { runSessionCompaction } from "./compaction.ts";
import { inspectSessionContext, nativeToolTimeline } from "./context-inspector.ts";
import type { EventOf, SessionEvent } from "./events.ts";
import { ExecutionCoordinator, type ExecutionTarget, executionTree } from "./execution.ts";
import type { TurnExecutor, TurnExecutorActivityHandle, TurnExecutorMessageHandle } from "./executor.ts";
import { type ExportMarkdownOptions, exportSessionToMarkdown } from "./export-markdown.ts";
import {
  collectSupersededTurns,
  completedTurn,
  projectActiveEvents,
  type SummaryState,
  startedTurn,
  userMessageItem,
} from "./fold-events.ts";
import { findLatestBalancedPrefixSeq, planFork } from "./fork.ts";
import { notifyHistoryItem } from "./history.ts";
import {
  type CompactionEntry,
  type ContextInspection,
  type DraftQuote,
  type DraftRecord,
  type DraftTarget,
  type ExecutionStopRequest,
  type ExecutorActivityItem,
  type ExecutorActivityStatus,
  type ExecutorMessageItem,
  type ExecutorUsage,
  type ForkCut,
  type InterruptReason,
  type Item,
  type QueuedMessage,
  type QueueMode,
  type SessionContent,
  type SessionDeletionChoice,
  SessionErrorCode,
  type SessionExecutorRef,
  type SessionHistoryCursor,
  SessionSettingsKey,
  type SessionSummary,
  type SessionWorktreeInfo,
  type TranscriptMessage,
  TurnErrorCode,
  type TurnStatus,
  type UserAttachment,
  type UserMessageActor,
  type UserMessageDelivery,
} from "./protocol.ts";
import {
  hydrateResourceImages,
  type PendingContext,
  planRewind,
  type SessionContextSource,
  type StopGateHook,
  sessionTopic,
  type TurnRunner,
} from "./run-turn.ts";
import {
  checkSessionFileChoice,
  previewSessionFiles,
  removeSessionFiles,
  verifySessionFileChoice,
  type WorkspaceExporter,
} from "./session-files.ts";
import type { StopJournal } from "./stop-journal.ts";
import { type DraftKind, queuedMessageMatchesVersion, type SessionStore } from "./store.ts";
import { type ProjectLookup, readSummary, registeredProject } from "./summary.ts";
import { localDate, renderSystemPrompt, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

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

interface MessageInput {
  text: string;
  attachments?: UserAttachment[];
  extraContexts?: ReadonlyArray<{ source: string; text: string }>;
  actor?: UserMessageActor;
}

interface MessageSelection {
  itemId?: ItemId;
  origin?: "local" | "remote";
}

type WorkspaceClaimCheck = (contains: (path: string) => boolean) => boolean;

/** What the service is made of. All of it is created in `apply`. */
export interface SessionServiceParts {
  stopJournal?: StopJournal;
  store: SessionStore;
  runner: TurnRunner;
  titles: AutoTitle;
  rpc: Pick<RpcService, "notify" | "notifyTopic" | "subscribe" | "unsubscribe" | "clearTopic">;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  project: ProjectLookup;
  /** Returns registered active project paths so deleting a standalone session never deletes a registered project directory. */
  listProjectPaths?: () => readonly string[];
  getResources?: () =>
    | Pick<
        ResourceService,
        | "deleteForSession"
        | "cloneForSession"
        | "attachToSession"
        | "ensureImageVariant"
        | "imageVariantBytes"
        | "getBlobPath"
        | "assertAvailable"
      >
    | undefined;
  getTools?: () =>
    | (Pick<ToolService, "listModelDefinitions"> & Partial<Pick<ToolService, "resolveModelDefinitions">>)
    | undefined;
  getPrompts?: () =>
    | (Pick<PromptService, "resolveSlot" | "renderSystem" | "resolveToolDescriptionOverrides"> &
        Partial<Pick<PromptService, "renderEnvironment">>)
    | undefined;
  getSettings?: () => Pick<SettingsService, "get"> | undefined;
  dataDir?: () => string | undefined;
  onWorkspaceRetained?: (sessionId: SessionId, path: string) => void;
  os?: () => string;
  onSessionCreated?: (
    sessionId: SessionId,
    meta?: { origin?: "local" | "remote"; sourceSessionId?: SessionId },
  ) => void;
  emitDeleted?: (sessionId: SessionId, deletedSummary?: SessionSummary) => Promise<void> | void;
  onRewound?: (info: { sessionId: SessionId; throughTurnId: TurnId; removedTurnIds: TurnId[]; seq: number }) => void;
  onPreCompact?: (info: {
    sessionId: SessionId;
    cwd: string;
    projectId: ProjectId | null;
    trigger: "manual" | "threshold" | "overflow";
    signal?: AbortSignal;
  }) => Promise<void> | void;
  onTurnStarted?: (info: { sessionId: SessionId; turnId: TurnId; cwd: string; projectId: ProjectId | null }) => void;
  onTurnFinishing?: (info: {
    sessionId: SessionId;
    turnId: TurnId;
    cwd: string;
    projectId: ProjectId | null;
    status: Exclude<TurnStatus, "running">;
  }) => Promise<void> | void;
  onTurnCompleted?: (info: {
    sessionId: SessionId;
    turnId: TurnId;
    cwd: string;
    projectId: ProjectId | null;
    status: Exclude<TurnStatus, "running">;
    summary: SummaryState;
    hasQueuedMessages?: boolean;
  }) => void;
  setPermissionModeReader?: (reader: ((sessionId: SessionId) => string | undefined) | undefined) => void;
  now(): number;
}

const MAX_EXECUTOR_ACTIVITY_OUTPUT_CHARS = 8_000;

function trimOutputTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // Avoid splitting a UTF-16 surrogate pair at the slice boundary.
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start += 1;
  }
  return text.slice(start);
}

function sameExecutorRef(a: SessionExecutorRef | null, b: SessionExecutorRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.id === b.id && a.name === b.name;
}

interface ActiveExternalTurn {
  turnId: TurnId;
  executorKind: string;
  controller: AbortController;
  promise: Promise<void>;
  liveItems: Map<ItemId, Item>;
  pendingSave?: () => void;
  interruptReason?: InterruptReason;
}

interface StartingTurnRecord {
  controller: AbortController;
  promise: Promise<TurnId | undefined>;
  queuedMessageId?: QueuedMessageId;
  onQueuedMessageUpdated?: () => void;
}

function workspaceKey(path: string): string {
  let root = resolve(path);
  try {
    root = realpathSync.native(root);
  } catch {
    // The scratch workspace may not have been created yet.
  }
  const normalized = root.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** `ctx.sessions`: owns sessions, turns, compactions, queues, audit hooks and drafts. */
export class SessionService extends Service {
  private readonly parts: SessionServiceParts;
  private readonly executions: ExecutionCoordinator;
  private readonly inflightDeletes = new Map<SessionId, Promise<void>>();
  private readonly checkpointLocks = new Map<SessionId, { workspace: string; promise: Promise<void> }>();
  private readonly removingWorktrees = new Map<string, Promise<void>>();
  private readonly inflightCompactions = new Map<
    SessionId,
    { controller: AbortController; promise: Promise<CompactionEntry> }
  >();
  private readonly startingTurns = new Map<SessionId, StartingTurnRecord>();
  private readonly activeExternalTurns = new Map<SessionId, ActiveExternalTurn>();
  private readonly executorSwitchLocks = new KeyedMutex();
  private readonly turnExecutors = new Map<string, TurnExecutor>();
  private readonly abortedStartingTurns = new Set<{
    sessionId: SessionId;
    stopping: boolean;
    promise: Promise<unknown>;
  }>();
  private shuttingDown = false;
  private readonly contextSources: SessionContextSource[] = [];
  private readonly beforeUserMessageHooks: BeforeUserMessageHook[] = [];
  private readonly stopGates: StopGateHook[] = [];
  private readonly workspaceClaims: WorkspaceClaimCheck[] = [];
  private readonly workspaceExporters: WorkspaceExporter[] = [];
  private initializeMode?: (id: SessionId, mode: PermissionMode | undefined, origin: "local" | "remote") => void;
  private permissionModeReader: ((sessionId: SessionId) => string | undefined) | undefined;

  constructor(ctx: Context, parts: SessionServiceParts) {
    super(ctx, "sessions");
    this.parts = parts;
    this.executions = new ExecutionCoordinator(parts.stopJournal);
  }

  private registerInList<T>(list: T[], item: T): () => void {
    return this.ctx.effect(() => {
      list.push(item);
      return () => {
        const index = list.indexOf(item);
        if (index !== -1) list.splice(index, 1);
      };
    });
  }

  /** Registers a disposable context source injected once per active window (`skills-catalog`, `memory-index`, `mcp-catalog`). */
  registerContextSource(source: SessionContextSource): () => void {
    return this.registerInList(this.contextSources, source);
  }

  /** Registers a disposable hook run before a user prompt starts a turn (`UserPromptSubmit`). */
  addBeforeUserMessageHook(hook: BeforeUserMessageHook): () => void {
    return this.registerInList(this.beforeUserMessageHooks, hook);
  }

  /** Registers a disposable stop-gate hook run before a clean turn finishes (`Stop`). */
  addStopGate(gate: StopGateHook): () => void {
    return this.registerInList(this.stopGates, gate);
  }

  /** The workspace plugin tracks open, disconnected and recoverable editors across all desktop windows. */
  registerWorkspaceClaimCheck(check: WorkspaceClaimCheck): () => void {
    return this.registerInList(this.workspaceClaims, check);
  }

  registerWorkspaceExporter(exporter: WorkspaceExporter): () => void {
    return this.registerInList(this.workspaceExporters, exporter);
  }

  /**
   * Registers an external `TurnExecutor` keyed by `executor.kind`. Unregistering (or disposing the registering plugin
   * during HMR) removes the kind and aborts any in-flight turns driven by it.
   */
  registerTurnExecutor(executor: TurnExecutor): () => void {
    if (this.turnExecutors.has(executor.kind)) {
      throw new Error(`TurnExecutor kind "${executor.kind}" is already registered`);
    }
    return this.ctx.effect(() => {
      this.turnExecutors.set(executor.kind, executor);
      return async () => {
        if (this.turnExecutors.get(executor.kind) === executor) {
          this.turnExecutors.delete(executor.kind);
        }
        const awaiting: Promise<void>[] = [];
        for (const active of this.activeExternalTurns.values()) {
          if (active.executorKind === executor.kind) {
            active.interruptReason ??= "host_shutdown";
            active.controller.abort();
            awaiting.push(active.pendingSave ? Promise.resolve().then(active.pendingSave) : active.promise);
          }
        }
        if (awaiting.length > 0) {
          await Promise.race([
            Promise.allSettled(awaiting),
            new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
          ]);
        }
      };
    });
  }

  /** Lists currently registered external `TurnExecutor` kinds. */
  listTurnExecutors(): string[] {
    return [...this.turnExecutors.keys()];
  }

  /** Returns portable intact user/assistant text messages of `sessionId` (for cross-executor handoff). */
  transcript(sessionId: SessionId): TranscriptMessage[] {
    this.parts.store.requireSummary(sessionId);
    return extractPortableTranscript(this.parts.store.events(sessionId));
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

  /** Read only the committed sequence numbers for search startup and reconciliation. */
  listSearchHeads(): Map<SessionId, number> {
    return this.parts.store.listSearchHeads();
  }

  getSearchHead(sessionId: SessionId): number {
    const { store } = this.parts;
    store.requireSummary(sessionId);
    return store.lastSeq(sessionId);
  }

  /** Gaps are normal. Only an empty page exhausts the pinned search range. */
  readSearchPage(
    sessionId: SessionId,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    controlsOnly = false,
  ): SessionEvent[] {
    return this.parts.store.readSearchPage(sessionId, afterSeq, throughSeq, limit, controlsOnly);
  }

  /** Returns the full decoded event log for `sessionId` (used by memory distillation and export). */
  getEvents(sessionId: SessionId): SessionEvent[] {
    const { store } = this.parts;
    store.requireSummary(sessionId);
    const raw = store.events(sessionId);
    store.history.projectIfMissing(sessionId, raw);
    return raw;
  }

  recordAuxiliaryUsage(sessionId: SessionId, body: EventOf<"session.auxiliary_usage">["body"]): void {
    const { store, now, rpc } = this.parts;
    if (!store.summary(sessionId)) return;
    store.write(sessionId, now(), (append) => append({ type: "session.auxiliary_usage", turnId: null, body }));
    rpc.notifyTopic(sessionTopic(sessionId), "session/statsUpdated", {
      sessionId,
      stats: store.history.stats(sessionId),
    });
  }

  getTurnReply(sessionId: SessionId, turnId: TurnId) {
    this.parts.store.requireSummary(sessionId);
    return this.parts.store.history.turnReply(sessionId, turnId);
  }

  /** Resolve an indexed message without decoding a conversation's full event log. */
  getMessageItemId(sessionId: SessionId, turnId: TurnId, seq: number, toolResult = false): ItemId | undefined {
    return this.parts.store.messageItemId(sessionId, turnId, seq, toolResult);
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

  registerInitialMode(initialize: NonNullable<SessionService["initializeMode"]>): () => void {
    this.initializeMode = initialize;
    return () => {
      if (this.initializeMode === initialize) delete this.initializeMode;
    };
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

  /** True when a turn is currently running (native or external executor) or starting on `sessionId`. */
  isRunning(sessionId: SessionId): boolean {
    return (
      this.parts.runner.has(sessionId) ||
      this.activeExternalTurns.has(sessionId) ||
      this.startingTurns.has(sessionId) ||
      [...this.abortedStartingTurns].some((entry) => entry.stopping && entry.sessionId === sessionId)
    );
  }

  /** Returns IDs of all sessions currently starting or executing a native or external turn (in-memory, no DB scan). */
  listRunningSessionIds(): readonly SessionId[] {
    const ids = new Set<SessionId>(this.parts.runner.runningIds());
    for (const id of this.activeExternalTurns.keys()) ids.add(id);
    for (const id of this.startingTurns.keys()) ids.add(id);
    for (const entry of this.abortedStartingTurns) if (entry.stopping) ids.add(entry.sessionId);
    return [...ids];
  }

  /** True when a manual compaction is currently executing on `sessionId`. */
  isCompacting(sessionId: SessionId): boolean {
    return this.inflightCompactions.has(sessionId);
  }

  /** Aborts and awaits all active turn-start hooks, external turns, and manual compactions cleanly during Host shutdown. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const activeStarts = [...this.startingTurns.values()];
    for (const item of activeStarts) {
      item.controller.abort();
    }
    const activeExternal = [...this.activeExternalTurns.values()];
    for (const item of activeExternal) {
      item.interruptReason ??= "host_shutdown";
      item.controller.abort();
    }
    const activeCompactions = [...this.inflightCompactions.values()];
    for (const item of activeCompactions) {
      item.controller.abort();
    }
    await Promise.allSettled([
      ...activeStarts.map((item) => item.promise),
      ...[...this.abortedStartingTurns].map((item) => item.promise),
      ...activeExternal.map((item) => (item.pendingSave ? Promise.resolve().then(item.pendingSave) : item.promise)),
      ...activeCompactions.map((item) => item.promise),
      ...Array.from(this.checkpointLocks.values(), (lock) => lock.promise),
      ...this.removingWorktrees.values(),
    ]);
  }

  /**
   * Delivers a system/subagent context payload into an active turn's post-step boundary (triggers a continuation step
   * if the model is finishing with text-only output). Returns `false` if no turn is accepting in-turn delivery.
   */
  deliverTurnContext(sessionId: SessionId, input: PendingContext): boolean {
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

  private writeAuditEvent<
    T extends "approval.requested" | "approval.resolved" | "clarification.requested" | "clarification.resolved",
  >(
    sessionId: SessionId,
    turnId: TurnId,
    type: T,
    body: Extract<
      Parameters<Parameters<SessionStore["write"]>[2]>[0] extends (e: infer E) => unknown ? E : never,
      { type: T }
    >["body"],
  ): void {
    const { store, now } = this.parts;
    if (store.summary(sessionId) === undefined) return;
    store.write(sessionId, now(), (append) => {
      append({ type, turnId, body } as Parameters<typeof append>[0]);
    });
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
    this.writeAuditEvent(sessionId, turnId, "approval.requested", {
      approvalId: input.approvalId,
      toolName: input.toolName,
      summary: input.summary,
      riskLevel: input.riskLevel,
      reason: input.reason,
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.paths === undefined ? {} : { paths: input.paths }),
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
    this.writeAuditEvent(sessionId, turnId, "approval.resolved", {
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
  }

  /** Records an immutable `clarification.requested` audit event inside `turnId`. */
  recordClarificationRequested(
    sessionId: SessionId,
    turnId: TurnId,
    input: { clarificationId: ClarificationId; questionCount: number; titles: string[] },
  ): void {
    this.writeAuditEvent(sessionId, turnId, "clarification.requested", {
      clarificationId: input.clarificationId,
      questionCount: input.questionCount,
      titles: input.titles,
    });
  }

  /** Records an immutable `clarification.resolved` audit event inside `turnId`. */
  recordClarificationResolved(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      clarificationId: ClarificationId;
      cancelled: boolean;
      skippedAll: boolean;
      answerCount: number;
      answers?: Array<{ questionId: string; selected: string[]; customText?: string; skipped?: boolean }>;
    },
  ): void {
    this.writeAuditEvent(sessionId, turnId, "clarification.resolved", {
      clarificationId: input.clarificationId,
      cancelled: input.cancelled,
      skippedAll: input.skippedAll,
      answerCount: input.answerCount,
      ...(input.answers === undefined ? {} : { answers: input.answers }),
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
    notifyHistoryItem(rpc, sessionTopic(sessionId), "item/started", {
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
    notifyHistoryItem(rpc, sessionTopic(sessionId), "item/completed", {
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
      if (input.clearContext) {
        this.parts.runner.clearCacheState(sessionId);
      }
    };
    if (this.parts.runner.enqueuePostBatch(sessionId, write)) return;
    write();
  }

  /**
   * Returns `seq`-cursor-tracked role-tagged context entries for Guardian review (`user-instruction` / `constraint` / `fact`).
   * Uses `event.seq > afterSeq` so long sessions (>24 events) NEVER lose incremental user instructions!
   * Only genuine human `user.message` entries (`actor === "human"`, or legacy omitted `actor` on root sessions) are
   * tagged `user-instruction`; delegated subagent/schedule/channel/system messages are always downgraded to `fact`.
   * Subagent/worker sessions trace `parentSessionId` to the root session on first review (`afterSeq === 0`) so Guardian
   * evaluates actions against the real human root instruction without advancing past the child session's own seq cursor.
   */
  recentContextForGuardian(
    sessionId: SessionId,
    afterSeq = 0,
  ): Array<{ seq: number; tag: "user-instruction" | "constraint" | "fact"; text: string }> {
    const isHumanUserMessage = (event: EventOf<"user.message">, sessionKind: "root" | "subagent"): boolean => {
      if (event.body.actor !== undefined) {
        return event.body.actor === "human";
      }
      // Backward compatibility for legacy on-disk events created before `actor` existed:
      // only root sessions may treat omitted `actor` as human; subagent sessions always fail closed to `"fact"`.
      return sessionKind === "root";
    };

    /**
     * Extracts ONLY genuine human clarification answer values (`selected` & `customText`),
     * strictly excluding skipped answers and NEVER including model-authored question titles/IDs.
     */
    const formatClarificationAnswers = (
      answers: ReadonlyArray<{ selected?: unknown; customText?: unknown; skipped?: unknown }>,
    ): string => {
      const lines: string[] = [];
      for (const ans of answers) {
        if (ans.skipped === true) continue;
        const parts: string[] = [];
        if (Array.isArray(ans.selected)) {
          for (const v of ans.selected) {
            if (typeof v === "string" && v.trim() !== "") {
              parts.push(v.trim());
            }
          }
        }
        if (typeof ans.customText === "string" && ans.customText.trim() !== "") {
          parts.push(ans.customText.trim());
        }
        if (parts.length > 0) {
          lines.push(parts.join(", "));
        }
      }
      return lines.join("\n").slice(0, 2000);
    };

    const summary = this.parts.store.summary(sessionId);
    const sessionKind: "root" | "subagent" = summary?.kind ?? "root";
    const events = projectActiveEvents(this.parts.store.events(sessionId));
    const emittedClarificationIds = new Set<string>();
    const items: Array<{ seq: number; tag: "user-instruction" | "constraint" | "fact"; text: string }> = [];
    for (const event of events) {
      if (event.seq <= afterSeq) continue;
      if (event.type === "user.message") {
        const tag = isHumanUserMessage(event, sessionKind) ? "user-instruction" : "fact";
        items.push({ seq: event.seq, tag, text: event.body.text.slice(0, 2000) });
      } else if (event.type === "plan.adopted") {
        const title = event.body.title.trim();
        const body = event.body.markdown.slice(0, 2000);
        items.push({
          seq: event.seq,
          tag: "constraint",
          text: title === "" ? `Adopted plan:\n${body}` : `Adopted plan (${title}):\n${body}`,
        });
      } else if (event.type === "clarification.resolved") {
        if (!event.body.cancelled && !event.body.skippedAll && Array.isArray(event.body.answers)) {
          const answerText = formatClarificationAnswers(event.body.answers);
          if (answerText !== "") {
            emittedClarificationIds.add(event.body.clarificationId);
            items.push({ seq: event.seq, tag: "user-instruction", text: answerText });
          }
        }
      } else if (event.type === "context.message") {
        const tag =
          event.body.source === "project-rules" || event.body.source === "permission-mode" ? "constraint" : "fact";
        items.push({ seq: event.seq, tag, text: event.body.text.slice(0, 1500) });
      } else if (event.type === "tool.result") {
        if (
          event.body.toolName === "ask_user" &&
          !event.body.isError &&
          event.body.outcome === "completed" &&
          event.body.details !== undefined
        ) {
          const details = event.body.details;
          const clrId = typeof details.clarificationId === "string" ? details.clarificationId : undefined;
          const skippedAll = details.skippedAll === true;
          const steered = details.steered === true;
          if (
            !skippedAll &&
            !steered &&
            Array.isArray(details.answers) &&
            (clrId === undefined || !emittedClarificationIds.has(clrId))
          ) {
            const answerText = formatClarificationAnswers(
              details.answers.filter(
                (entry): entry is JsonObject => entry !== null && typeof entry === "object" && !Array.isArray(entry),
              ),
            );
            if (answerText !== "") {
              if (clrId !== undefined) emittedClarificationIds.add(clrId);
              items.push({ seq: event.seq, tag: "user-instruction", text: answerText });
              continue;
            }
          }
        }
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
    const sliced = afterSeq === 0 ? items.slice(-24) : items.slice(-48);
    if (afterSeq !== 0 || summary?.parentSessionId == null) {
      return sliced;
    }

    // Walk up `parentSessionId` chain to locate the top-level root session (with cycle protection).
    let ancestor: SummaryState | undefined = summary;
    const visited = new Set<SessionId>([sessionId]);
    let rootSummary: SummaryState | undefined;
    for (let depth = 0; depth < 32 && ancestor?.parentSessionId != null; depth++) {
      const parentId = ancestor.parentSessionId;
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const next = this.parts.store.summary(parentId);
      if (next === undefined) break;
      ancestor = next;
      if (next.kind === "root") {
        rootSummary = next;
        if (next.parentSessionId === null) break;
      }
    }
    if (rootSummary === undefined) {
      return sliced;
    }

    const existingHumanTexts = new Set(
      sliced.filter((item) => item.tag === "user-instruction").map((item) => item.text),
    );
    const rootHumanItems: Array<{ seq: number; tag: "user-instruction"; text: string }> = [];
    for (const evt of projectActiveEvents(this.parts.store.events(rootSummary.sessionId))) {
      if (evt.type !== "user.message") continue;
      if (!isHumanUserMessage(evt, rootSummary.kind)) continue;
      const text = evt.body.text.slice(0, 2000);
      if (existingHumanTexts.has(text)) continue;
      // Assign `seq: 1` (`session.created` floor) so Guardian's `seq > 0` includes root instructions on initial review
      // without advancing `lastEventSeq` past any child session event (`seq >= 2`).
      rootHumanItems.push({ seq: 1, tag: "user-instruction", text });
    }
    if (rootHumanItems.length === 0) {
      return sliced;
    }
    return [...rootHumanItems.slice(-8), ...sliced];
  }

  /** Protect the first prompt while asynchronous UserPromptSubmit hooks run. */
  async startSession(
    params: import("@sokami/contracts").ParamsOf<"session/start">,
    origin: "local" | "remote",
    tx: import("./send-receipts.ts").SendTransaction,
  ): Promise<void> {
    const { input, mode } = params;
    if (mode !== undefined && !this.initializeMode)
      throw new SokamiError("permission.unavailable", "Permission service unavailable");
    const { store } = this.parts;
    const session = this.create(params, {
      origin,
      prepare: (id) => {
        tx.reserve(id);
        store.setDraft("session", id, input.text, input.attachments ?? [], 0, () => {
          if (input.attachments?.length) this.parts.getResources?.()?.assertAvailable(input.attachments);
        });
        this.initializeMode?.(id, mode, origin);
      },
    });
    let revision: number | undefined;
    const message = {
      ...input,
      actor: "human" as const,
      onTurnPersist: (id: TurnId) => {
        tx.acceptTurn(id);
        // A second window may already have edited the draft while a hook was waiting.
        if (store.draft("session", session.id).revision === 1)
          revision = store.setDraft("session", session.id, "", [], 1, () => {});
      },
    };
    if (this.hasBeforeUserMessageHooks()) await this.startTurnAsync(session.id, message);
    else this.startTurn(session.id, message);
    if (revision !== undefined) this.parts.rpc.notify("draft/updated", { sessionId: session.id, revision });
  }

  create(
    input: {
      projectId: ProjectId | null;
      modelId: ModelId;
      protocol?: ModelProtocol | null;
      reasoning: ReasoningLevel;
      parentSessionId?: SessionId;
      kind?: "root" | "subagent";
      agentRole?: string;
      delegationDepth?: number;
      worktree?: SessionWorktreeInfo;
      executor?: SessionExecutorRef | null;
    },
    options?: { origin?: "local" | "remote"; prepare?: (id: SessionId) => void },
  ): SessionSummary {
    const { store, now } = this.parts;
    if (this.shuttingDown) {
      throw new SokamiError(SessionErrorCode.notFound, "host is shutting down");
    }
    if (input.parentSessionId !== undefined) this.assertSessionWritable(input.parentSessionId);
    const { projectId, modelId, reasoning } = input;
    const protocol = input.protocol ?? null;
    this.requireProject(projectId);
    this.assertWorktreeAvailable(input.worktree);
    if (input.worktree !== undefined && projectId === null) {
      throw invalid("worktree", "worktree sessions require a registered projectId");
    }
    if (input.executor !== undefined && input.executor !== null && !this.turnExecutors.has(input.executor.kind)) {
      throw new SokamiError(
        TurnErrorCode.executorUnavailable,
        `External executor "${input.executor.kind}" is not registered.`,
        { details: { kind: input.executor.kind, id: input.executor.id } },
      );
    }
    const model = this.requireSelection(modelId, reasoning, protocol);
    const time = now();
    const sessionId = newId("ses", time);
    const { summary } = store.write(sessionId, time, (append) => {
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
          ...(input.executor !== undefined && input.executor !== null ? { executor: input.executor } : {}),
        },
      });
      options?.prepare?.(sessionId);
    });
    this.parts.onSessionCreated?.(sessionId, options?.origin === undefined ? undefined : { origin: options.origin });
    return this.publish(summary);
  }

  /** Async variant used by `session/create` RPC so external `TurnExecutor.validate` runs before persisting. */
  async createAsync(
    input: Parameters<SessionService["create"]>[0],
    options?: { origin?: "local" | "remote" },
  ): Promise<SessionSummary> {
    if (input.executor !== undefined && input.executor !== null) {
      const impl = this.turnExecutors.get(input.executor.kind);
      if (impl === undefined) {
        throw new SokamiError(
          TurnErrorCode.executorUnavailable,
          `External executor "${input.executor.kind}" is not registered.`,
          { details: { kind: input.executor.kind, id: input.executor.id } },
        );
      }
      if (impl.validate !== undefined) {
        await impl.validate(input.executor);
      }
      if (this.turnExecutors.get(input.executor.kind) !== impl) {
        throw new SokamiError(
          TurnErrorCode.executorUnavailable,
          `External executor "${input.executor.kind}" is no longer available.`,
          { details: { kind: input.executor.kind, id: input.executor.id } },
        );
      }
    }
    return this.create(input, options);
  }

  /** Switches a session's active `TurnExecutor` (`null` restores Sokami's native Agent loop). */
  async setExecutor(sessionId: SessionId, executor: SessionExecutorRef | null): Promise<SessionSummary> {
    return this.executorSwitchLocks.run(sessionId, async () => {
      this.assertNotRestoring(sessionId);
      const { store, now } = this.parts;
      if (this.shuttingDown || this.inflightDeletes.has(sessionId)) {
        throw new SokamiError(SessionErrorCode.notFound, "the session is being deleted or host is shutting down", {
          details: { sessionId },
        });
      }
      store.requireSummary(sessionId);
      if (this.isRunning(sessionId)) {
        throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot switch executor while a turn is running", {
          details: { sessionId },
        });
      }
      if (this.inflightCompactions.has(sessionId)) {
        throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
          details: { sessionId },
        });
      }
      let validatedImpl: TurnExecutor | undefined;
      if (executor !== null) {
        const impl = this.turnExecutors.get(executor.kind);
        if (impl === undefined) {
          throw new SokamiError(
            TurnErrorCode.executorUnavailable,
            `External executor "${executor.kind}" is not available.`,
            { details: { sessionId, kind: executor.kind, id: executor.id } },
          );
        }
        validatedImpl = impl;
        if (impl.validate !== undefined) {
          await impl.validate(executor);
        }
        // Re-check all guards after async validation (turn start, compaction, delete, shutdown, or HMR unload).
        this.assertNotRestoring(sessionId);
        if (this.shuttingDown || this.inflightDeletes.has(sessionId)) {
          throw new SokamiError(SessionErrorCode.notFound, "the session is being deleted or host is shutting down", {
            details: { sessionId },
          });
        }
        if (this.isRunning(sessionId)) {
          throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot switch executor while a turn is running", {
            details: { sessionId },
          });
        }
        if (this.inflightCompactions.has(sessionId)) {
          throw new SokamiError(
            SessionErrorCode.compactionRunning,
            "a compaction is already running for this session",
            {
              details: { sessionId },
            },
          );
        }
        if (this.turnExecutors.get(executor.kind) !== validatedImpl) {
          throw new SokamiError(
            TurnErrorCode.executorUnavailable,
            `External executor "${executor.kind}" was unloaded during validation.`,
            { details: { sessionId, kind: executor.kind, id: executor.id } },
          );
        }
      }
      const latest = store.requireSummary(sessionId);
      if (sameExecutorRef(latest.executor, executor)) {
        return this.read(latest);
      }
      const { summary } = store.write(sessionId, now(), (append) =>
        append({
          type: "session.executor_changed",
          turnId: null,
          body: { executor },
        }),
      );
      this.parts.runner.clearCacheState(sessionId);
      return this.publish(summary);
    });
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
    this.assertSessionWritable(sessionId);
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    this.assertWorktreeAvailable(patch.worktree);
    if (
      patch.worktree === null &&
      (this.isRunning(sessionId) || this.isCompacting(sessionId) || store.listQueue(sessionId).length > 0)
    ) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot detach worktree while a turn is running or queued", {
        details: { sessionId },
      });
    }
    if (
      patch.archived === true &&
      (this.isRunning(sessionId) ||
        this.isCompacting(sessionId) ||
        store.peekNextQueued(sessionId) !== undefined ||
        this.hasActiveDescendantExecution(sessionId))
    ) {
      throw new SokamiError(
        TurnErrorCode.alreadyRunning,
        "cannot archive a session while a turn, compaction, active queue, or descendant execution is running",
        { details: { sessionId } },
      );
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
    this.assertSessionWritable(sessionId);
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
    this.assertSessionWritable(sessionId);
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
    this.parts.runner.clearCacheState(sessionId);
    const published = this.publish(summary);
    if (summary.lastTurn !== null) {
      this.publishMarkers(sessionId, result.seq);
    }
    return published;
  }

  private appendModelOverrideIfChanged(
    append: Parameters<Parameters<SessionStore["fork"]>[1]>[0],
    inherited: { modelId: ModelId; protocol: ModelProtocol | null; reasoning: ReasoningLevel },
    desired: { modelId: ModelId; protocol: ModelProtocol | null; reasoning: ReasoningLevel },
  ): void {
    if (
      inherited.modelId === desired.modelId &&
      inherited.protocol === desired.protocol &&
      inherited.reasoning === desired.reasoning
    ) {
      return;
    }
    const modelName = this.parts.models.getModel(desired.modelId)?.name;
    append({
      type: "session.model_changed",
      turnId: null,
      body: {
        modelId: desired.modelId,
        ...(modelName === undefined ? {} : { modelName }),
        ...(desired.protocol === null ? {} : { protocol: desired.protocol }),
        reasoning: desired.reasoning,
      },
    });
  }

  private cloneInheritedResources(targetId: SessionId, prefix: SessionEvent[]): void {
    const resources = this.parts.getResources?.();
    if (resources === undefined) return;
    const refIds: ResourceId[] = [];
    const byEvent = new Map<number, ResourceId[]>();
    for (const [index, event] of prefix.entries()) {
      let ids: ResourceId[];
      if (event.type === "user.message" && event.body.attachments) {
        ids = event.body.attachments.map((attachment) => attachment.resourceId);
      } else if (event.type === "tool.result" && (event.body.resourceIds || event.body.outputRef)) {
        const { resourceIds = [], outputRef } = event.body;
        ids =
          outputRef && !resourceIds.includes(outputRef.resourceId)
            ? [...resourceIds, outputRef.resourceId]
            : resourceIds;
      } else if (event.type === "plan.proposed" && event.body.resourceId !== null) {
        ids = [event.body.resourceId];
      } else continue;
      byEvent.set(index, ids);
      refIds.push(...ids);
    }
    if (!refIds.length) return;
    const available = resources.cloneForSession(refIds, targetId);
    for (const [index, ids] of byEvent) {
      const event = prefix[index];
      if (event?.type !== "user.message" && event?.type !== "tool.result" && event?.type !== "plan.proposed") continue;
      const missing = ids.filter((id) => !available.has(id));
      if (!missing.length && !event.body.missingResourceIds) continue;
      // Shared source events are immutable. A subsequent fork takes a fresh snapshot after any file recovery.
      const copy = { ...event };
      copy.body = { ...event.body };
      if (missing.length) copy.body.missingResourceIds = [...new Set(missing)];
      else delete copy.body.missingResourceIds;
      prefix[index] = copy;
    }
  }

  fork(
    sessionId: SessionId,
    turnId: TurnId,
    cut: ForkCut,
    options?: { origin?: "local" | "remote"; workspace?: "project" | SessionId; replayItemId?: ItemId },
  ): SessionSummary {
    this.assertSessionWritable(sessionId);
    const { store, now } = this.parts;
    const source = store.requireSummary(sessionId);
    const workspace = options?.workspace;
    if (workspace !== undefined && options?.origin === "remote") {
      throw new SokamiError("permission.forbidden", "Remote forks must stay in the source workspace");
    }
    let worktree = source.worktree;
    if (workspace !== undefined) {
      if (source.projectId === null) throw invalid("workspace", "a standalone session has no project workspace");
      if (workspace === "project") worktree = null;
      else {
        this.assertSessionWritable(workspace);
        const target = store.requireSummary(workspace);
        if (target.projectId !== source.projectId || !target.worktree)
          throw invalid("workspace", "select an active worktree from the same project");
        worktree = target.worktree;
      }
    }
    this.assertWorktreeAvailable(worktree);
    const plan = planFork(store.events(sessionId), turnId, cut, options?.replayItemId);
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
        preparePrefix: (prefix) => this.cloneInheritedResources(targetId, prefix),
        now: time,
        draft: options?.replayItemId === undefined ? (plan.draft ?? "") : "",
        ...(plan.draftAttachments === undefined || options?.replayItemId !== undefined
          ? {}
          : { draftAttachments: plan.draftAttachments }),
      },
      (append, inherited) => {
        if (plan.partialTurnId !== undefined) {
          append({
            type: "turn.completed",
            turnId: plan.partialTurnId,
            body: { status: "interrupted", interruptReason: "user" },
          });
        }
        append({ type: "session.forked", turnId: null, body: { from: { sessionId, turnId, cut } } });
        // Snapshot the CURRENT binding, never the one copied from the selected historical prefix.
        if (worktree !== null) {
          append({ type: "session.meta_updated", turnId: null, body: { worktree: { ...worktree, inherited: true } } });
        }
        if (inherited.lastTurn !== null && inherited.title !== source.title) {
          append({
            type: "session.renamed",
            turnId: null,
            body: { title: source.title, source: byUser ? "user" : "auto" },
          });
        }
        this.appendModelOverrideIfChanged(append, inherited, source);
        if (!sameExecutorRef(inherited.executor, source.executor)) {
          append({
            type: "session.executor_changed",
            turnId: null,
            body: { executor: source.executor },
          });
        }
      },
    );
    this.parts.onSessionCreated?.(targetId, {
      ...(options?.origin === undefined ? {} : { origin: options.origin }),
      sourceSessionId: sessionId,
    });
    return this.publish(summary);
  }

  /**
   * Creates a child subagent session seeded with the parent's latest balanced event prefix strictly before
   * `beforeStepId` (no open unclosed `toolCall`s), rewriting only `seq 1` metadata so the child inherits the
   * parent's warm KV-cache prefix (`system.snapshot`, `tools.declared`, and balanced conversation history).
   */
  createSubagentFork(input: {
    parentSessionId: SessionId;
    /** Optional history source session to fork from (defaults to `parentSessionId`). Keeps permission ancestry on `parentSessionId`. */
    sourceSessionId?: SessionId;
    beforeStepId?: StepId;
    modelId: ModelId;
    protocol?: ModelProtocol | null;
    reasoning: ReasoningLevel;
    agentRole: string;
    delegationDepth: number;
    worktree?: SessionWorktreeInfo;
  }): SessionSummary {
    const { store, now } = this.parts;
    const historySourceId = input.sourceSessionId ?? input.parentSessionId;
    this.assertSessionWritable(historySourceId);
    if (input.parentSessionId !== historySourceId) {
      this.assertSessionWritable(input.parentSessionId);
    }
    const source = store.requireSummary(historySourceId);
    this.assertWorktreeAvailable(input.worktree);
    if (source.projectId === null && input.worktree !== undefined) {
      throw new SokamiError("session.invalid_worktree", "Cannot bind a worktree to a forked session without a project");
    }
    const { throughSeq, openTurnId } = findLatestBalancedPrefixSeq(store.events(historySourceId), input.beforeStepId);
    const time = now();
    const targetId = newId("ses", time);
    const { summary } = store.fork(
      {
        sourceId: historySourceId,
        targetId,
        preparePrefix: (prefix) => this.cloneInheritedResources(targetId, prefix),
        throughSeq,
        now: time,
        draft: "",
        createdOverride: {
          inheritedThroughSeq: throughSeq,
          projectId: source.projectId,
          parentSessionId: input.parentSessionId,
          kind: "subagent",
          agentRole: input.agentRole,
          delegationDepth: input.delegationDepth,
          ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
        },
      },
      (append, inherited) => {
        if (openTurnId !== null) {
          append({ type: "turn.completed", turnId: openTurnId, body: { status: "completed" } });
        }
        this.appendModelOverrideIfChanged(append, inherited, {
          modelId: input.modelId,
          protocol: input.protocol ?? null,
          reasoning: input.reasoning,
        });
      },
    );
    this.parts.onSessionCreated?.(targetId);
    return this.publish(summary);
  }

  private scratchFolder(sessionId: SessionId) {
    const dataDir = this.parts.dataDir?.();
    const path = dataDir ? join(dataDir, "workspaces", sessionId) : undefined;
    const hasClaims = () => {
      if (!path) return false;
      const prefix = `${workspaceKey(path)}/`;
      return this.workspaceClaims.some((claimed) => claimed((file) => workspaceKey(file).startsWith(prefix)));
    };
    return { path, hasClaims };
  }

  prepareDelete(sessionId: SessionId, signal?: AbortSignal) {
    this.parts.store.requireSummary(sessionId);
    const { path, hasClaims } = this.scratchFolder(sessionId);
    return previewSessionFiles(path, hasClaims(), signal);
  }

  async delete(sessionId: SessionId, workspace?: SessionDeletionChoice, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const existing = this.inflightDeletes.get(sessionId);
      if (!existing) break;
      await existing.catch(() => {});
    }
    this.assertNotRestoring(sessionId);
    const { store, runner, titles, rpc } = this.parts;
    store.requireSummary(sessionId);
    const { path: scratchDir, hasClaims } = this.scratchFolder(sessionId);
    const checkClaims = () => {
      if (hasClaims()) {
        throw new SokamiError(
          SessionErrorCode.workspaceInUse,
          "Resolve unsaved or recoverable files on the desktop before deleting this session",
        );
      }
    };
    checkClaims();
    checkSessionFileChoice(scratchDir, workspace);
    signal?.throwIfAborted();
    // Register in `inflightDeletes` synchronously BEFORE running the async body so even pre-await callbacks
    // (such as `externalTurn.pendingSave()`) observe `inflightDeletes.has(sessionId) === true` without yielding a tick.
    const { promise: deleteDone, resolve: resolveDelete } = Promise.withResolvers<void>();
    this.inflightDeletes.set(sessionId, deleteDone);
    const run = (async () => {
      for (;;) {
        store.requireSummary(sessionId);
        const starting = this.startingTurns.get(sessionId);
        if (starting !== undefined) {
          starting.controller.abort();
          await starting.promise.catch(() => {});
          continue;
        }
        const abortedForSession = [...this.abortedStartingTurns].filter((item) => item.sessionId === sessionId);
        if (abortedForSession.length > 0) {
          await Promise.allSettled(abortedForSession.map((item) => item.promise));
          continue;
        }
        const compacting = this.inflightCompactions.get(sessionId);
        if (compacting !== undefined) {
          compacting.controller.abort();
          await compacting.promise.catch(() => {});
          continue;
        }
        runner.clearCacheState(sessionId);
        const externalTurn = this.activeExternalTurns.get(sessionId);
        if (externalTurn !== undefined) {
          externalTurn.interruptReason ??= "user";
          externalTurn.controller.abort();
          if (externalTurn.pendingSave) externalTurn.pendingSave();
          else await externalTurn.promise;
          continue;
        }
        if (!runner.has(sessionId)) break;
        await runner.stop(sessionId);
      }
      // A previously clean editor may become dirty while a running turn is stopping.
      checkClaims();
      checkSessionFileChoice(scratchDir, workspace);
      const approved =
        scratchDir && workspace
          ? await verifySessionFileChoice(sessionId, scratchDir, workspace, this.workspaceExporters.at(-1), signal)
          : undefined;
      checkClaims();
      signal?.throwIfAborted();
      titles.abort(sessionId);
      const deletedSummary = this.read(store.requireSummary(sessionId));
      store.remove(sessionId);
      // Notify external TurnExecutors so per-session native threads/child processes terminate cleanly before scratch dir removal.
      if (this.turnExecutors.size > 0) {
        await Promise.allSettled(
          [...this.turnExecutors.values()].map((impl) => Promise.resolve(impl.forget?.(sessionId))),
        );
      }
      // Await downstream listeners (e.g. `tool-shell` killing background processes, `subagents` cleaning worktrees)
      // BEFORE deleting the scratch workspace directory so Windows never fails with EBUSY!
      await Promise.resolve(this.parts.emitDeleted?.(sessionId, deletedSummary)).catch(() => {});
      const resources = this.parts.getResources?.();
      if (resources !== undefined) {
        await resources.deleteForSession(sessionId).catch(() => {});
      }
      if (scratchDir) {
        const scratchKey = workspaceKey(scratchDir);
        const occupiedByProject = (this.parts.listProjectPaths?.() ?? []).some((projectPath) => {
          const projectKey = workspaceKey(projectPath);
          return (
            projectKey === scratchKey ||
            projectKey.startsWith(`${scratchKey}/`) ||
            scratchKey.startsWith(`${projectKey}/`)
          );
        });
        // Resource and process teardown can deliver a late renderer claim after the database commit.
        if (occupiedByProject || hasClaims()) this.parts.onWorkspaceRetained?.(sessionId, scratchDir);
        else
          await removeSessionFiles(scratchDir, approved).catch((error) => {
            this.ctx.logger.warn("Session files retained during cleanup", { sessionId, error });
            this.parts.onWorkspaceRetained?.(sessionId, scratchDir);
          });
      }
      rpc.notify("session/removed", { sessionId });
      rpc.clearTopic(sessionTopic(sessionId));
    })();
    try {
      await run;
    } finally {
      if (this.inflightDeletes.get(sessionId) === deleteDone) {
        this.inflightDeletes.delete(sessionId);
      }
      resolveDelete();
    }
  }

  subscribe(
    connection: ConnectionId,
    sessionId: SessionId,
    afterSeq?: number,
    origin: ConnectionOrigin = "local",
  ): SessionContent {
    const { store, runner, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    if (afterSeq !== undefined && afterSeq > store.lastSeq(sessionId)) {
      throw invalid("afterSeq", "must not be greater than the session's seq");
    }
    const running = runner.running(sessionId);
    const external = this.activeExternalTurns.get(sessionId);
    const live = running ? new Map(running.items.map((item) => [item.id, item])) : external?.liveItems;
    const content = store.history.page(
      sessionId,
      origin,
      afterSeq,
      undefined,
      summary.lastTurn?.status === "running" ? summary.lastTurn.id : undefined,
      live,
    );
    rpc.subscribe(connection, sessionTopic(sessionId));
    return content;
  }

  readWindow(params: import("@sokami/contracts").ParamsOf<"session/readWindow">, origin: ConnectionOrigin) {
    this.parts.store.requireSummary(params.sessionId);
    return this.parts.store.history.readWindow(params, origin);
  }

  readPage(sessionId: SessionId, cursor: SessionHistoryCursor, origin: ConnectionOrigin): SessionContent {
    this.parts.store.requireSummary(sessionId);
    return this.parts.store.history.page(sessionId, origin, undefined, cursor);
  }

  readCompaction(params: Parameters<SessionStore["history"]["readCompaction"]>[0]) {
    this.parts.store.requireSummary(params.sessionId);
    return this.parts.store.history.readCompaction(params);
  }

  readHistoryItem(params: Parameters<SessionStore["history"]["readItem"]>[0]) {
    this.parts.store.requireSummary(params.sessionId);
    return this.parts.store.history.readItem(params);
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
  inspectContext(sessionId: SessionId, options?: { remote?: boolean }): ContextInspection {
    const { store, models, now } = this.parts;
    const summary = store.requireSummary(sessionId);
    const events = store.events(sessionId);
    const model = models.getModel(summary.modelId);
    const contextWindow = model?.contextWindow ?? 128_000;
    const proj = this.effectiveProject(summary);
    const tools = this.parts.getTools?.();
    const prompts = this.parts.getPrompts?.();
    const resources = this.parts.getResources?.();
    const isRemote = options?.remote === true;
    const resolveBlobPath =
      !isRemote && resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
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
      const rendered = prompts.renderSystem(summary.projectId);
      currentSystemPrompt = rendered.content;
      currentSystemRevision = rendered.revision;
    } else {
      currentSystemPrompt = renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
        date: localDate(now()),
        os: osName,
        project: proj,
      });
    }

    const inspection = inspectSessionContext({
      nativeTimeline: nativeToolTimeline(models, summary.modelId, summary.protocol),
      events,
      contextWindow,
      currentSystemPrompt,
      currentSystemRevision,
      currentTools,
      ...(isRemote ? {} : { ruleBaseRoot: cwd }),
      ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
    });
    if (!isRemote) return inspection;

    const stripPathBasename = (entry: string): string => {
      const normalized = entry.trim();
      const isWinAbs = /^[A-Za-z]:[\\/]/u.test(normalized) || /^(\\\\|\/\/)[^\\/]/u.test(normalized);
      if (!isAbsolute(normalized) && !isWinAbs) return normalized;
      const parts = normalized.split(/[\\/]+/u).filter((s) => s !== "");
      return parts[parts.length - 1] ?? normalized;
    };

    const escapeRe = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const redactRoots: Array<{ readonly prefix: string; readonly label: string }> = [];
    if (cwd) redactRoots.push({ prefix: cwd, label: "<workspace>" });
    const home = homedir();
    if (home) redactRoots.push({ prefix: home, label: "<home>" });
    redactRoots.sort((a, b) => b.prefix.length - a.prefix.length);

    const redactHostPaths = (text: string): string => {
      let out = text;
      for (const { prefix, label } of redactRoots) {
        const clean = prefix.replace(/[\\/]+$/u, "");
        if (clean.length < 3) continue;
        const slashForm = clean.replaceAll("\\", "/");
        const variants = clean === slashForm ? [clean] : [clean, slashForm];
        for (const variant of variants) {
          out = out.replace(new RegExp(escapeRe(variant), process.platform === "win32" ? "giu" : "gu"), label);
        }
      }
      // Redact any remaining Windows drive/UNC paths (both `\` and `/` separators) or POSIX /Users|/home paths
      // without mangling URL schemes (`https://...`, `ws://...`) or protocol-relative web URLs (`//cdn.example.com/...`).
      out = out.replace(
        /(?:(?<![A-Za-z0-9_+.-])[A-Za-z]:(?:\\|\/(?!\/))|(?<![:/A-Za-z0-9_+.-])\\\\[^\\/\s]+[\\/][^\\/\s]+[\\/]|(?<![:/A-Za-z0-9_+.-])\/\/(?!(?:[A-Za-z0-9-]+\.)+(?:com|org|net|io|dev|gov|edu|ai|app|co|me|cn|uk|de|jp)(?:[:/]|$))[^\\/\s]+[\\/][^\\/\s]+[\\/])[^\s"'`<>)\]]+/gu,
        (m) => `<host>/${stripPathBasename(m)}`,
      );
      out = out.replace(
        /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[^/\s"'`<>)\]]+(?:\/[^\s"'`<>)\]]*)?/gu,
        (m) => `<host>/${stripPathBasename(m)}`,
      );
      return out;
    };

    return {
      ...inspection,
      systemPromptPreview: redactHostPaths(inspection.systemPromptPreview),
      loadedRuleFiles: inspection.loadedRuleFiles.map(stripPathBasename),
      messagesPreview: inspection.messagesPreview.map((msg) => ({
        ...msg,
        preview: redactHostPaths(msg.preview),
      })),
    };
  }

  private assertWorktreeAvailable(tree?: SessionWorktreeInfo | null) {
    if (tree && this.removingWorktrees.has(workspaceKey(tree.path)))
      throw new SokamiError(TurnErrorCode.alreadyRunning, "worktree removal in progress");
  }

  /** Reserve the path until Git has either removed it or left it intact. Force never overrides a borrower. */
  reserveWorktreeRemoval(
    projectId: ProjectId,
    path: string,
    ownerId: SessionId | undefined,
    block: (reason: string) => void,
  ) {
    const workspace = workspaceKey(path);
    const bindings = this.parts.store
      .summaries()
      .filter((s) => s.worktree !== null && workspaceKey(s.worktree.path) === workspace);
    let ownerFound = false;
    for (const binding of bindings) {
      const id = binding.sessionId;
      if (id !== ownerId || binding.projectId !== projectId || binding.worktree?.inherited === true) {
        block(`session ${id} (${binding.title})`);
        continue;
      }
      ownerFound = true;
      if (
        this.isRunning(id) ||
        this.isCompacting(id) ||
        this.inflightDeletes.has(id) ||
        this.checkpointFor(id) ||
        this.parts.store.listQueue(id).length > 0
      ) {
        block(`busy session ${id} (${binding.title})`);
      }
    }
    if (ownerId !== undefined && !ownerFound) block(`no matching owner ${ownerId}`);
    if (this.removingWorktrees.has(workspace)) {
      block("another removal");
      return () => {};
    }
    const release = Promise.withResolvers<void>();
    this.removingWorktrees.set(workspace, release.promise);
    return (removed: boolean) => {
      this.removingWorktrees.delete(workspace);
      release.resolve();
      if (removed && ownerId !== undefined && ownerFound) this.updateMeta(ownerId, { worktree: null });
    };
  }

  private checkpointFor(sessionId: SessionId) {
    if (!this.checkpointLocks.size && !this.removingWorktrees.size) return;
    const own = this.checkpointLocks.get(sessionId);
    if (own) return own;
    const workspace = workspaceKey(this.resolveCwd(sessionId));
    const removing = this.removingWorktrees.get(workspace);
    if (removing) return { workspace, promise: removing };
    for (const lock of this.checkpointLocks.values()) {
      if (lock.workspace === workspace) return lock;
    }
  }

  private assertNotRestoring(sessionId: SessionId): void {
    if (this.checkpointFor(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "a workspace restore or removal is in progress", {
        details: { sessionId },
      });
    }
  }

  private assertSessionWritable(sessionId: SessionId, writingDraft = false): void {
    this.assertNotRestoring(sessionId);
    if (!writingDraft && this.executions.stopping(sessionId))
      throw new SokamiError(TurnErrorCode.alreadyRunning, "Session is stopping", { details: { sessionId } });
    if (this.shuttingDown || this.inflightDeletes.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.notFound, "the session is closing or being deleted", {
        details: { sessionId },
      });
    }
  }

  /** Manually triggers context compaction (`prefix_replay` for session model, `serialized_transcript` for auxiliary). */
  async compact(sessionId: SessionId, instructions?: string): Promise<CompactionEntry> {
    this.assertSessionWritable(sessionId);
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
    this.parts.runner.clearCacheState(sessionId);
    const prompts = this.parts.getPrompts?.();
    const tools = this.parts.getTools?.();
    const resources = this.parts.getResources?.();
    const settings = this.parts.getSettings?.();
    const compactionModelId = settings?.get(SessionSettingsKey.compactionModel) ?? null;
    const compactionReasoning = settings?.get(SessionSettingsKey.compactionReasoning) ?? null;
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
              return prompts.renderSystem(summary.projectId).content;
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
            : { hydrateImages: (imageIds, signal) => hydrateResourceImages(resources, imageIds, signal) }),
        },
        {
          sessionId,
          trigger: "manual",
          ...(instructions === undefined ? {} : { instructions }),
          compactionModelId,
          compactionReasoning,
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
      this.advanceQueuedTurnIfIdle(sessionId);
    }
  }

  /** Appends a fresh `system.snapshot` reflecting current prompt configuration (explicitly opted-in cache reset). */
  refreshPrompt(sessionId: SessionId): { revision: string; updated: boolean } {
    this.assertSessionWritable(sessionId);
    const { store, now, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot refresh prompt while a turn is running", {
        details: { sessionId },
      });
    }
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "cannot refresh prompt while a compaction is running", {
        details: { sessionId },
      });
    }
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
    const rendered =
      prompts !== undefined
        ? prompts.renderSystem(summary.projectId)
        : {
            content: renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: osName,
              project: proj,
            }),
            parts: undefined as string[] | undefined,
            revision: `v${SYSTEM_PROMPT_VERSION}`,
          };

    const existing = latestSystemSnapshot(events);
    const prevTools = lastDeclaredTools(events);
    const toolsChanged = prevTools !== undefined && JSON.stringify(prevTools) !== JSON.stringify(resolvedTools);
    const partsChanged =
      JSON.stringify(existing?.parts ?? null) !==
      JSON.stringify(rendered.parts !== undefined && rendered.parts.length >= 2 ? rendered.parts : null);
    const systemChanged =
      existing === undefined ||
      existing.revision !== rendered.revision ||
      existing.content !== rendered.content ||
      partsChanged;
    if (!systemChanged && !toolsChanged) {
      return { revision: rendered.revision, updated: false };
    }
    this.parts.runner.clearCacheState(sessionId);

    store.write(sessionId, now(), (append) => {
      if (systemChanged) {
        append({
          type: "system.snapshot",
          turnId: null,
          body: {
            content: rendered.content,
            ...(rendered.parts !== undefined && rendered.parts.length >= 2 ? { parts: [...rendered.parts] } : {}),
            revision: rendered.revision,
            source: "refresh",
          },
        });
      }
      if (toolsChanged) {
        append({
          type: "tools.declared",
          turnId: null,
          body: { tools: resolvedTools },
        });
      }
    });

    const inspection = this.inspectContext(sessionId);
    rpc.notifyTopic(sessionTopic(sessionId), "session/contextUsage", { sessionId, usage: inspection.usage });
    return { revision: rendered.revision, updated: true };
  }

  private assertNotStarting(sessionId: SessionId): void {
    if (this.startingTurns.has(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "a turn is already starting for this session", {
        details: { sessionId },
      });
    }
  }

  private abortStartingTurn(sessionId: SessionId): boolean {
    const starting = this.startingTurns.get(sessionId);
    if (starting === undefined) return false;
    this.startingTurns.delete(sessionId);
    const entry: { sessionId: SessionId; stopping: boolean; promise: Promise<unknown> } = {
      sessionId,
      stopping: false,
      promise: Promise.resolve(),
    };
    entry.promise = starting.promise
      .catch(() => {})
      .finally(() => {
        this.abortedStartingTurns.delete(entry);
      });
    this.abortedStartingTurns.add(entry);
    starting.controller.abort();
    return true;
  }

  private advanceQueuedTurnIfIdle(
    sessionId: SessionId,
    opts?: { excludeId?: QueuedMessageId; skipIds?: ReadonlySet<QueuedMessageId> },
  ): void {
    if (
      this.shuttingDown ||
      this.isRunning(sessionId) ||
      this.inflightCompactions.has(sessionId) ||
      this.inflightDeletes.has(sessionId) ||
      this.parts.store.summary(sessionId) === undefined
    ) {
      return;
    }
    const nextQueued = this.parts.store.peekNextQueued(sessionId);
    if (nextQueued === undefined) return;
    if (opts?.excludeId !== undefined && nextQueued.id === opts.excludeId) return;
    if (opts?.skipIds?.has(nextQueued.id)) return;
    this.startQueuedTurn(sessionId, nextQueued);
  }

  private startExternalTurn(
    sessionId: SessionId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ readonly source: string; readonly text: string }>;
      delivery?: UserMessageDelivery;
      actor?: UserMessageActor;
      onTurnPersist?: (id: TurnId) => void;
      consumeQueued?: QueuedMessage;
    },
  ): TurnId {
    const { store, rpc, now } = this.parts;
    if (this.shuttingDown || this.inflightDeletes.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.notFound, "the session is being deleted or host is shutting down", {
        details: { sessionId },
      });
    }
    const summary = store.requireSummary(sessionId);
    const executorRef = summary.executor;
    if (executorRef === null) {
      throw new SokamiError(TurnErrorCode.executorUnavailable, "session has no external executor assigned", {
        details: { sessionId },
      });
    }
    if (this.parts.runner.has(sessionId) || this.activeExternalTurns.has(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        details: { sessionId },
      });
    }
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }
    const impl = this.turnExecutors.get(executorRef.kind);
    if (impl === undefined) {
      throw new SokamiError(
        TurnErrorCode.executorUnavailable,
        `External executor "${executorRef.kind}" is not loaded or was disabled.`,
        { details: { sessionId, kind: executorRef.kind, id: executorRef.id } },
      );
    }

    const time = now();
    const turnId = newId("trn", time);
    const userItemId = newId("itm", time);
    const writeStart = (append: Parameters<Parameters<SessionStore["write"]>[2]>[0]) => {
      if (input.attachments?.length) {
        this.parts.getResources?.()?.attachToSession(input.attachments, sessionId);
      }
      const startedEvt = append({
        type: "turn.started",
        turnId,
        body: { executor: executorRef },
      });
      const userEvt = append({
        type: "user.message",
        turnId,
        body: {
          itemId: userItemId,
          text: input.text,
          ...(input.attachments !== undefined && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          ...(input.actor === undefined ? {} : { actor: input.actor }),
        },
      });
      input.onTurnPersist?.(turnId);
      return { startedEvt, userEvt };
    };

    const written =
      input.consumeQueued !== undefined
        ? store.writeAndConsumeQueued(sessionId, time, input.consumeQueued, writeStart)
        : store.write(sessionId, time, writeStart);
    if (written === undefined) {
      throw new SokamiError(TurnErrorCode.notRunning, "queued message changed before turn started", {
        details: { sessionId },
      });
    }

    const topic = sessionTopic(sessionId);
    const turn = startedTurn(written.result.startedEvt);
    rpc.notifyTopic(topic, "turn/started", { sessionId, seq: written.result.startedEvt.seq, turn });
    notifyHistoryItem(rpc, topic, "item/started", {
      sessionId,
      seq: written.result.userEvt.seq,
      turnId,
      item: userMessageItem(written.result.userEvt),
    });
    notifyHistoryItem(rpc, topic, "item/completed", {
      sessionId,
      seq: written.result.userEvt.seq,
      turnId,
      item: userMessageItem(written.result.userEvt),
    });
    this.publish(written.summary);

    const cwd = this.resolveCwd(sessionId);
    const projectId = written.summary.projectId;
    const controller = new AbortController();
    const liveItems = new Map<ItemId, Item>();
    const openMessages = new Set<(finalStatus: Exclude<TurnStatus, "running">) => void>();
    const openActivities = new Set<(finalStatus: Exclude<TurnStatus, "running">) => void>();
    let turnEnded = false;
    const record: ActiveExternalTurn = {
      turnId,
      executorKind: executorRef.kind,
      controller,
      promise: Promise.resolve(),
      liveItems,
    };
    // Register BEFORE `onTurnStarted` and `impl.runTurn` so synchronous re-entrant calls observe `isRunning === true`.
    this.activeExternalTurns.set(sessionId, record);

    const sanitizeUsage = (raw: ExecutorUsage | undefined): ExecutorUsage | undefined => {
      if (raw === undefined) return undefined;
      const nonNegInt = (n: number | undefined): number | undefined =>
        typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
      const nonNegNum = (n: number | undefined): number | undefined =>
        typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
      const inputTokens = nonNegInt(raw.inputTokens);
      const outputTokens = nonNegInt(raw.outputTokens);
      const cachedTokens = nonNegInt(raw.cachedTokens);
      const contextUsed = nonNegInt(raw.contextUsed);
      const contextSize = nonNegInt(raw.contextSize);
      const costAmount = nonNegNum(raw.costAmount);
      const costCurrency =
        typeof raw.costCurrency === "string" && raw.costCurrency.trim() !== ""
          ? raw.costCurrency.trim().slice(0, 16)
          : undefined;
      if (
        inputTokens === undefined &&
        outputTokens === undefined &&
        cachedTokens === undefined &&
        contextUsed === undefined &&
        contextSize === undefined &&
        costAmount === undefined
      ) {
        return undefined;
      }
      return {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(cachedTokens === undefined ? {} : { cachedTokens }),
        ...(contextUsed === undefined ? {} : { contextUsed }),
        ...(contextSize === undefined ? {} : { contextSize }),
        ...(costAmount === undefined ? {} : { costAmount }),
        ...(costAmount !== undefined && costCurrency !== undefined ? { costCurrency } : {}),
      };
    };

    try {
      this.parts.onTurnStarted?.({ sessionId, turnId, cwd, projectId });
    } catch (hookError) {
      this.ctx.logger.warn("onTurnStarted observer threw during external turn", {
        sessionId,
        turnId,
        error: hookError,
      });
    }

    const startMessage = (options?: { handoffSummary?: string }): TurnExecutorMessageHandle => {
      if (turnEnded || store.summary(sessionId) === undefined) {
        return {
          itemId: newId("itm", now()),
          appendText() {},
          appendThinking() {},
          complete() {},
        };
      }
      const msgTime = now();
      const itemId = newId("itm", msgTime);
      let text = "";
      let thinking = "";
      let closed = false;
      const { result: evt } = store.write(sessionId, msgTime, (append) =>
        append({
          type: "executor.message_started",
          turnId,
          body: {
            itemId,
            executor: executorRef,
            ...(options?.handoffSummary === undefined ? {} : { handoffSummary: options.handoffSummary }),
          },
        }),
      );
      const live: ExecutorMessageItem = {
        type: "executorMessage",
        id: itemId,
        executor: executorRef,
        startedAt: evt.createdAt,
        text: "",
        ...(options?.handoffSummary === undefined ? {} : { handoffSummary: options.handoffSummary }),
      };
      liveItems.set(itemId, live);
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: evt.seq, turnId, item: live });

      const finish = (
        completeInput?: Parameters<TurnExecutorMessageHandle["complete"]>[0],
        fromAutoClose = false,
      ): void => {
        if (closed || (turnEnded && !fromAutoClose)) return;
        closed = true;
        openMessages.delete(autoClose);
        liveItems.delete(itemId);
        if (store.summary(sessionId) === undefined) return;
        const finalText = completeInput?.text ?? text;
        const finalThinking = completeInput?.thinking ?? (thinking !== "" ? thinking : undefined);
        const finalHandoff = completeInput?.handoffSummary ?? options?.handoffSummary;
        const finalOutcome = completeInput?.outcome ?? (controller.signal.aborted ? "interrupted" : "completed");
        const safeUsage = sanitizeUsage(completeInput?.usage);
        const { result: doneEvt } = store.write(sessionId, now(), (append) =>
          append({
            type: "executor.message",
            turnId,
            body: {
              itemId,
              executor: executorRef,
              text: finalText,
              ...(finalThinking === undefined ? {} : { thinking: finalThinking }),
              ...(finalHandoff === undefined ? {} : { handoffSummary: finalHandoff }),
              outcome: finalOutcome,
              ...(completeInput?.error === undefined ? {} : { error: completeInput.error }),
              ...(safeUsage === undefined ? {} : { usage: safeUsage }),
            },
          }),
        );
        const completedItem: ExecutorMessageItem = {
          type: "executorMessage",
          id: itemId,
          executor: executorRef,
          startedAt: evt.createdAt,
          completedAt: doneEvt.createdAt,
          text: finalText,
          ...(finalThinking === undefined ? {} : { thinking: finalThinking }),
          ...(finalHandoff === undefined ? {} : { handoffSummary: finalHandoff }),
          outcome: finalOutcome,
          ...(completeInput?.error === undefined ? {} : { error: completeInput.error }),
          ...(safeUsage === undefined ? {} : { usage: safeUsage }),
        };
        notifyHistoryItem(rpc, topic, "item/completed", { sessionId, seq: doneEvt.seq, turnId, item: completedItem });
      };
      const autoClose = (finalStatus: Exclude<TurnStatus, "running">): void => {
        const outcome: "completed" | "interrupted" | "failed" =
          finalStatus === "failed"
            ? "failed"
            : finalStatus === "interrupted" || controller.signal.aborted
              ? "interrupted"
              : "completed";
        finish({ outcome }, true);
      };
      openMessages.add(autoClose);

      return {
        itemId,
        appendText(delta: string) {
          if (closed || turnEnded || delta === "") return;
          text += delta;
          const prev = liveItems.get(itemId);
          if (prev?.type === "executorMessage") {
            liveItems.set(itemId, { ...prev, text });
          }
          rpc.notifyTopic(topic, "item/delta", {
            sessionId,
            turnId,
            itemId,
            delta: { type: "executor.text", text: delta },
          });
        },
        appendThinking(delta: string) {
          if (closed || turnEnded || delta === "") return;
          thinking += delta;
          const prev = liveItems.get(itemId);
          if (prev?.type === "executorMessage") {
            liveItems.set(itemId, { ...prev, thinking });
          }
          rpc.notifyTopic(topic, "item/delta", {
            sessionId,
            turnId,
            itemId,
            delta: { type: "executor.thinking", text: delta },
          });
        },
        complete: (ci) => finish(ci, false),
      };
    };

    const startActivity = (actInput: {
      activityId: string;
      kind: string;
      title: string;
      detail?: string;
    }): TurnExecutorActivityHandle => {
      const safeActivityId = actInput.activityId.trim() !== "" ? actInput.activityId : newId("itm", now());
      const safeKind = actInput.kind.trim() !== "" ? actInput.kind : "tool";
      const safeTitle = actInput.title.trim() !== "" ? actInput.title : safeKind;
      if (turnEnded || store.summary(sessionId) === undefined) {
        return {
          itemId: newId("itm", now()),
          activityId: safeActivityId,
          update() {},
          complete() {},
        };
      }
      const actTime = now();
      const itemId = newId("itm", actTime);
      let currentTitle = safeTitle;
      let currentDetail = actInput.detail;
      let currentOutput: string | undefined;
      let currentDiffs = undefined as ExecutorActivityItem["diffs"];
      let currentStatus: ExecutorActivityStatus = "running";
      let closed = false;
      const { result: evt } = store.write(sessionId, actTime, (append) =>
        append({
          type: "executor.activity_started",
          turnId,
          body: {
            itemId,
            activityId: safeActivityId,
            executor: executorRef,
            kind: safeKind,
            title: safeTitle,
            ...(actInput.detail === undefined ? {} : { detail: actInput.detail }),
          },
        }),
      );
      const live: ExecutorActivityItem = {
        type: "executorActivity",
        id: itemId,
        activityId: safeActivityId,
        executor: executorRef,
        kind: safeKind,
        title: safeTitle,
        status: "running",
        ...(actInput.detail === undefined ? {} : { detail: actInput.detail }),
        startedAt: evt.createdAt,
      };
      liveItems.set(itemId, live);
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: evt.seq, turnId, item: live });

      const finish = (
        completeInput: Parameters<TurnExecutorActivityHandle["complete"]>[0],
        fromAutoClose = false,
      ): void => {
        if (closed || (turnEnded && !fromAutoClose)) return;
        closed = true;
        openActivities.delete(autoClose);
        liveItems.delete(itemId);
        if (store.summary(sessionId) === undefined) return;
        const doneTime = now();
        const durationMs = Math.max(0, doneTime - evt.createdAt);
        const rawTitle = completeInput.title ?? currentTitle;
        const finalTitle = rawTitle.trim() !== "" ? rawTitle : currentTitle;
        const finalDetail = completeInput.detail ?? currentDetail;
        const rawOut = completeInput.output ?? currentOutput;
        const finalOutput =
          rawOut === undefined ? undefined : trimOutputTailSafe(rawOut, MAX_EXECUTOR_ACTIVITY_OUTPUT_CHARS);
        const finalDiffs = completeInput.diffs ?? currentDiffs;
        const { result: doneEvt } = store.write(sessionId, doneTime, (append) =>
          append({
            type: "executor.activity_ended",
            turnId,
            body: {
              itemId,
              activityId: safeActivityId,
              status: completeInput.status,
              title: finalTitle,
              ...(finalDetail === undefined ? {} : { detail: finalDetail }),
              ...(finalOutput === undefined ? {} : { output: finalOutput }),
              ...(finalDiffs === undefined ? {} : { diffs: finalDiffs }),
              durationMs,
            },
          }),
        );
        const completedItem: ExecutorActivityItem = {
          type: "executorActivity",
          id: itemId,
          activityId: safeActivityId,
          executor: executorRef,
          kind: safeKind,
          title: finalTitle,
          status: completeInput.status,
          ...(finalDetail === undefined ? {} : { detail: finalDetail }),
          ...(finalOutput === undefined ? {} : { output: finalOutput }),
          ...(finalDiffs === undefined ? {} : { diffs: finalDiffs }),
          startedAt: evt.createdAt,
          completedAt: doneEvt.createdAt,
          durationMs,
        };
        notifyHistoryItem(rpc, topic, "item/completed", { sessionId, seq: doneEvt.seq, turnId, item: completedItem });
      };
      const autoClose = (finalStatus: Exclude<TurnStatus, "running">): void => {
        finish(
          {
            status:
              finalStatus === "interrupted" || controller.signal.aborted
                ? "interrupted"
                : finalStatus === "failed"
                  ? "error"
                  : "unknown",
          },
          true,
        );
      };
      openActivities.add(autoClose);

      return {
        itemId,
        activityId: safeActivityId,
        update(patch) {
          if (closed || turnEnded) return;
          if (patch.title !== undefined && patch.title.trim() !== "") currentTitle = patch.title;
          if (patch.detail !== undefined) currentDetail = patch.detail;
          if (patch.output !== undefined) {
            currentOutput = trimOutputTailSafe(patch.output, MAX_EXECUTOR_ACTIVITY_OUTPUT_CHARS);
          } else if (patch.appendOutput !== undefined) {
            currentOutput = trimOutputTailSafe(
              `${currentOutput ?? ""}${patch.appendOutput}`,
              MAX_EXECUTOR_ACTIVITY_OUTPUT_CHARS,
            );
          }
          if (patch.diffs !== undefined) currentDiffs = patch.diffs;
          if (patch.status !== undefined) currentStatus = patch.status;
          liveItems.set(itemId, {
            type: "executorActivity",
            id: itemId,
            activityId: safeActivityId,
            executor: executorRef,
            kind: safeKind,
            title: currentTitle,
            status: currentStatus,
            ...(currentDetail === undefined ? {} : { detail: currentDetail }),
            ...(currentOutput === undefined ? {} : { output: currentOutput }),
            ...(currentDiffs === undefined ? {} : { diffs: currentDiffs }),
            startedAt: evt.createdAt,
          });
          rpc.notifyTopic(topic, "item/delta", {
            sessionId,
            turnId,
            itemId,
            delta: {
              type: "executor.activity",
              ...(patch.title !== undefined && patch.title.trim() !== "" ? { title: patch.title } : {}),
              ...(patch.detail === undefined ? {} : { detail: patch.detail }),
              ...(patch.output === undefined || currentOutput === undefined ? {} : { output: currentOutput }),
              ...(patch.appendOutput === undefined ? {} : { appendOutput: patch.appendOutput }),
              ...(patch.diffs === undefined ? {} : { diffs: patch.diffs }),
              ...(patch.status === undefined ? {} : { status: patch.status }),
            },
          });
        },
        complete: (ci) => finish(ci, false),
      };
    };

    const runPromise = (async (): Promise<void> => {
      let status: Exclude<TurnStatus, "running"> = "completed";
      let interruptReason: InterruptReason | undefined;
      let errorMessage: string | undefined;
      try {
        try {
          const result = await impl.runTurn({
            sessionId,
            turnId,
            projectId,
            cwd,
            executor: executorRef,
            input: {
              text: input.text,
              ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
              ...(input.extraContexts !== undefined && input.extraContexts.length > 0
                ? { extraContexts: input.extraContexts }
                : {}),
            },
            signal: controller.signal,
            priorTranscript: () => extractPortableTranscript(store.events(sessionId), { excludeTurnId: turnId }),
            recordInput: (info) => {
              if (turnEnded || store.summary(sessionId) === undefined) return;
              store.write(sessionId, now(), (append) =>
                append({
                  type: "executor.input",
                  turnId,
                  body: {
                    executor: executorRef,
                    prompt: info.prompt,
                    ...(info.handoffUsed === undefined ? {} : { handoffUsed: info.handoffUsed }),
                    ...(info.handoffMessageCount === undefined
                      ? {}
                      : { handoffMessageCount: info.handoffMessageCount }),
                    ...(info.handoffDeferred === undefined ? {} : { handoffDeferred: info.handoffDeferred }),
                    ...(info.nativeThreadId === undefined ? {} : { nativeThreadId: info.nativeThreadId }),
                  },
                }),
              );
            },
            startMessage,
            startActivity,
          });
          status = result.status;
          if (status === "interrupted") {
            interruptReason = record.interruptReason ?? result.interruptReason ?? "user";
          } else if (status === "failed" && result.error !== undefined) {
            errorMessage = result.error;
          }
        } catch (error: unknown) {
          if (controller.signal.aborted) {
            status = "interrupted";
            interruptReason = record.interruptReason ?? "user";
          } else {
            status = "failed";
            errorMessage = error instanceof Error ? error.message : String(error);
            this.ctx.logger.error("external turn executor failed", {
              sessionId,
              turnId,
              executor: executorRef.kind,
              error,
            });
          }
        } finally {
          turnEnded = true;
          for (const closeAct of [...openActivities]) {
            try {
              closeAct(status);
            } catch (closeErr) {
              this.ctx.logger.error("failed to auto-close external activity", { sessionId, turnId, error: closeErr });
            }
          }
          for (const closeMsg of [...openMessages]) {
            try {
              closeMsg(status);
            } catch (closeErr) {
              this.ctx.logger.error("failed to auto-close external message", { sessionId, turnId, error: closeErr });
            }
          }
        }

        if (store.summary(sessionId) === undefined) return;

        // Await `onTurnFinishing` BEFORE persisting `turn.completed` so subscribers never observe a duplicate completion.
        if (this.parts.onTurnFinishing !== undefined) {
          await Promise.resolve(this.parts.onTurnFinishing({ sessionId, turnId, cwd, projectId, status })).catch(
            () => {},
          );
        }
        if (store.summary(sessionId) === undefined) return;

        const saveEnd = () => {
          const endWritten = store.write(sessionId, now(), (append) =>
            append({
              type: "turn.completed",
              turnId,
              body: {
                status,
                ...(status === "interrupted" ? { interruptReason: interruptReason ?? "user" } : {}),
                ...(status === "failed" && errorMessage !== undefined ? { error: errorMessage } : {}),
              },
            }),
          );
          // After the commit, a notification error must not cause a second completion.
          delete record.pendingSave;
          const interruptedDuringFinalize = record.interruptReason !== undefined;
          if ((status !== "completed" || interruptedDuringFinalize) && store.pauseQueue(sessionId)) {
            rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
          }
          if (this.activeExternalTurns.get(sessionId) === record) {
            this.activeExternalTurns.delete(sessionId);
          }
          const doneTurn = completedTurn(turn, endWritten.result);
          rpc.notifyTopic(topic, "turn/completed", { sessionId, seq: endWritten.result.seq, turn: doneTurn });
          this.publish(endWritten.summary);
          const hasQueuedMessages = store.peekNextQueued(sessionId) !== undefined;
          this.parts.onTurnCompleted?.({
            sessionId,
            turnId,
            cwd,
            projectId,
            status,
            summary: endWritten.summary,
            hasQueuedMessages,
          });
          if (status === "completed" && !interruptedDuringFinalize && hasQueuedMessages) {
            this.advanceQueuedTurnIfIdle(sessionId);
          }
        };
        record.pendingSave = saveEnd;
        saveEnd();
      } finally {
        if (!record.pendingSave && this.activeExternalTurns.get(sessionId) === record) {
          this.activeExternalTurns.delete(sessionId);
          this.ctx.get("platform")?.notifyActivityChanged();
        }
      }
    })();

    record.promise = runPromise;
    void runPromise.catch((error: unknown) => {
      this.ctx.logger.error("unexpected external turn completion error", { sessionId, turnId, error });
    });
    return turnId;
  }

  startTurn(
    sessionId: SessionId,
    input: {
      onTurnPersist?: (id: TurnId) => void;
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
      actor?: UserMessageActor;
    },
  ): TurnId {
    this.assertSessionWritable(sessionId);
    this.assertNotStarting(sessionId);
    const summary = this.parts.store.requireSummary(sessionId);
    const resolvedActor = input.actor ?? (summary.kind === "subagent" ? "subagent" : undefined);
    if (summary.executor !== null) {
      return this.startExternalTurn(sessionId, {
        text: input.text,
        ...(input.onTurnPersist && { onTurnPersist: input.onTurnPersist }),
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        ...(input.extraContexts === undefined ? {} : { extraContexts: input.extraContexts }),
        ...(resolvedActor === undefined ? {} : { actor: resolvedActor }),
      });
    }
    return this.parts.runner.start(sessionId, {
      text: input.text,
      ...(input.onTurnPersist && { onTurnPersist: input.onTurnPersist }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.extraContexts === undefined ? {} : { extraContexts: input.extraContexts }),
      ...(resolvedActor === undefined ? {} : { actor: resolvedActor }),
    });
  }

  /** Starts an internal/system-initiated turn (e.g. async subagent wakeup) without injecting a synthetic `user.message`. */
  startSystemTurn(sessionId: SessionId, contexts: readonly PendingContext[]): TurnId {
    this.assertSessionWritable(sessionId);
    this.assertNotStarting(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        details: { sessionId },
      });
    }
    const summary = this.parts.store.requireSummary(sessionId);
    if (summary.executor !== null) {
      throw new SokamiError(
        TurnErrorCode.executorUnavailable,
        "cannot start a native system turn while an external executor is assigned",
        { details: { sessionId, kind: summary.executor.kind, id: summary.executor.id } },
      );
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

  private async runUserTurnAsync(
    sessionId: SessionId,
    input: {
      onTurnPersist?: (id: TurnId) => void;
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
      actor?: UserMessageActor;
    },
    startReplay?: (input: MessageInput) => TurnId,
  ): Promise<TurnId> {
    const acceptedAt = performance.now();
    this.assertSessionWritable(sessionId);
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
    const preExistingQueueIds = new Set(this.parts.store.listQueue(sessionId).map((m) => m.id));
    const controller = new AbortController();
    let started = false;
    let skipAutoAdvance = false;
    const record: StartingTurnRecord = { controller, promise: Promise.resolve(undefined) };
    // Register BEFORE invoking hooks so a synchronous re-entrant hook observes `startingTurns`.
    this.startingTurns.set(sessionId, record);
    const promise = (async (): Promise<TurnId> => {
      try {
        const evaluated = await this.evaluateBeforeUserMessage(sessionId, input.text, controller.signal);
        if (controller.signal.aborted || this.startingTurns.get(sessionId) !== record) {
          throw new SokamiError(TurnErrorCode.notRunning, "turn start was aborted", { details: { sessionId } });
        }
        if (evaluated.blockReason !== undefined) {
          throw new SokamiError(TurnErrorCode.blockedByHook, evaluated.blockReason, { details: { sessionId } });
        }
        this.assertSessionWritable(sessionId);
        const liveSummary = this.parts.store.summary(sessionId);
        if (liveSummary === undefined) {
          throw new SokamiError(SessionErrorCode.notFound, "the session does not exist", { details: { sessionId } });
        }
        const collectedContexts = [...(input.extraContexts ?? []), ...evaluated.extraContexts];
        const resolvedActor = input.actor ?? (liveSummary.kind === "subagent" ? "subagent" : undefined);
        const evaluatedInput = {
          acceptedAt,
          ...(input.onTurnPersist && { onTurnPersist: input.onTurnPersist }),
          text: input.text,
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          ...(collectedContexts.length > 0 ? { extraContexts: collectedContexts } : {}),
          ...(resolvedActor === undefined ? {} : { actor: resolvedActor }),
        };
        const nextTurnId =
          startReplay !== undefined
            ? startReplay(evaluatedInput)
            : liveSummary.executor !== null
              ? this.startExternalTurn(sessionId, evaluatedInput)
              : this.parts.runner.start(sessionId, evaluatedInput);
        started = true;
        return nextTurnId;
      } catch (error) {
        // Pre-turn failures consistently pause any queued follow-ups instead of auto-advancing out of order.
        skipAutoAdvance = true;
        if (this.parts.store.pauseQueue(sessionId)) {
          this.parts.rpc.notify("session/queueUpdated", { sessionId, messages: this.parts.store.listQueue(sessionId) });
        }
        throw error;
      }
    })();

    record.promise = promise;
    try {
      return await promise;
    } finally {
      if (this.startingTurns.get(sessionId) === record) this.startingTurns.delete(sessionId);
      if (!started && !skipAutoAdvance && !controller.signal.aborted) {
        this.advanceQueuedTurnIfIdle(sessionId, { skipIds: preExistingQueueIds });
      }
    }
  }

  /** Runs registered `UserPromptSubmit` hooks with per-session concurrency & shutdown tracking, then starts a new turn. */
  startTurnAsync(
    sessionId: SessionId,
    input: {
      onTurnPersist?: (id: TurnId) => void;
      text: string;
      attachments?: UserAttachment[];
      extraContexts?: ReadonlyArray<{ source: string; text: string }>;
      actor?: UserMessageActor;
    },
  ): Promise<TurnId> {
    return this.runUserTurnAsync(sessionId, input);
  }

  /** Auto-starts the next queued turn cleanly (sync fast-path when no `UserPromptSubmit` hooks exist; async lock otherwise). */
  startQueuedTurn(sessionId: SessionId, queued: QueuedMessage): void {
    const { store, rpc } = this.parts;
    if (this.shuttingDown || this.inflightDeletes.has(sessionId)) return;
    if (this.executions.stopping(sessionId)) return;
    const checkpoint = this.checkpointFor(sessionId);
    if (checkpoint) {
      void checkpoint.promise.then(() => this.advanceQueuedTurnIfIdle(sessionId));
      return;
    }
    if (this.beforeUserMessageHooks.length === 0) {
      if (this.isRunning(sessionId) || this.inflightCompactions.has(sessionId)) return;
      const live = store.getQueuedMessage(sessionId, queued.id);
      if (live === undefined || !queuedMessageMatchesVersion(live, queued)) return;
      try {
        const currentSummary = store.requireSummary(sessionId);
        if (currentSummary.executor !== null) {
          this.startExternalTurn(sessionId, {
            text: live.text,
            ...(live.attachments === undefined ? {} : { attachments: live.attachments }),
            delivery: "queue",
            ...(live.actor === undefined ? {} : { actor: live.actor }),
            consumeQueued: live,
          });
        } else {
          this.parts.runner.start(sessionId, {
            text: live.text,
            ...(live.attachments === undefined ? {} : { attachments: live.attachments }),
            delivery: "queue",
            ...(live.actor === undefined ? {} : { actor: live.actor }),
            consumeQueued: live,
          });
        }
        rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
      } catch (error) {
        this.ctx.logger.error("failed to start queued turn", { sessionId, error });
        if (store.pauseQueue(sessionId)) {
          rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
        }
      }
      return;
    }

    if (this.isRunning(sessionId) || this.inflightCompactions.has(sessionId)) return;
    const MAX_QUEUED_START_PASSES = 16;
    const cancelController = new AbortController();
    let currentAttemptController: AbortController | undefined;
    const record: StartingTurnRecord = {
      controller: cancelController,
      queuedMessageId: queued.id,
      onQueuedMessageUpdated: () => {
        currentAttemptController?.abort();
      },
      promise: Promise.resolve(undefined),
    };
    this.startingTurns.set(sessionId, record);
    const promise = (async (): Promise<TurnId | undefined> => {
      let shouldAdvanceQueue = false;
      try {
        let target: QueuedMessage = queued;
        for (let pass = 0; pass < MAX_QUEUED_START_PASSES; pass++) {
          if (
            this.shuttingDown ||
            this.inflightDeletes.has(sessionId) ||
            cancelController.signal.aborted ||
            store.summary(sessionId) === undefined
          ) {
            return undefined;
          }
          const attemptController = new AbortController();
          currentAttemptController = attemptController;
          const onCancel = (): void => {
            attemptController.abort();
          };
          cancelController.signal.addEventListener("abort", onCancel, { once: true });
          let evaluated: { blockReason?: string; extraContexts: Array<{ source: string; text: string }> };
          try {
            evaluated = await this.evaluateBeforeUserMessage(sessionId, target.text, attemptController.signal);
          } catch (error) {
            if (cancelController.signal.aborted) return undefined;
            if (attemptController.signal.aborted) {
              const headAfterAbort = store.peekNextQueued(sessionId);
              if (headAfterAbort === undefined) {
                return undefined;
              }
              target = headAfterAbort;
              record.queuedMessageId = headAfterAbort.id;
              continue;
            }
            throw error;
          } finally {
            cancelController.signal.removeEventListener("abort", onCancel);
            if (currentAttemptController === attemptController) {
              currentAttemptController = undefined;
            }
          }

          if (
            this.shuttingDown ||
            this.inflightDeletes.has(sessionId) ||
            cancelController.signal.aborted ||
            this.startingTurns.get(sessionId) !== record
          ) {
            return undefined;
          }
          if (store.summary(sessionId) === undefined) return undefined;
          if (
            this.parts.runner.has(sessionId) ||
            this.activeExternalTurns.has(sessionId) ||
            this.inflightCompactions.has(sessionId)
          ) {
            return undefined;
          }

          const head = store.peekNextQueued(sessionId);
          if (head === undefined) {
            return undefined;
          }
          if (head.id !== target.id || !queuedMessageMatchesVersion(head, target)) {
            target = head;
            record.queuedMessageId = head.id;
            continue;
          }
          if (attemptController.signal.aborted) continue;

          if (evaluated.blockReason !== undefined) {
            if (store.blockQueuedMessageIfMatches(sessionId, target, evaluated.blockReason, this.parts.now())) {
              rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
              rpc.notify("session/queueBlocked", {
                sessionId,
                messageId: target.id,
                mode: target.mode,
                text: target.text,
                ...(target.attachments !== undefined && target.attachments.length > 0
                  ? { attachments: target.attachments }
                  : {}),
                reason: evaluated.blockReason,
              });
            }
            this.ctx.logger.warn("queued turn blocked by UserPromptSubmit hook", {
              sessionId,
              messageId: target.id,
              reason: evaluated.blockReason,
            });
            shouldAdvanceQueue = true;
            return undefined;
          }

          // Commit point: single atomic SQLite transaction deletes `target` and appends turn-start events before
          // `steerController` inspects any *remaining* steer messages.
          const liveSummary = store.requireSummary(sessionId);
          const turnId =
            liveSummary.executor !== null
              ? this.startExternalTurn(sessionId, {
                  text: target.text,
                  ...(target.attachments === undefined ? {} : { attachments: target.attachments }),
                  ...(evaluated.extraContexts.length > 0 ? { extraContexts: evaluated.extraContexts } : {}),
                  delivery: "queue",
                  ...(target.actor === undefined ? {} : { actor: target.actor }),
                  consumeQueued: target,
                })
              : this.parts.runner.start(sessionId, {
                  text: target.text,
                  ...(target.attachments === undefined ? {} : { attachments: target.attachments }),
                  delivery: "queue",
                  ...(target.actor === undefined ? {} : { actor: target.actor }),
                  ...(evaluated.extraContexts.length > 0 ? { extraContexts: evaluated.extraContexts } : {}),
                  consumeQueued: target,
                });
          rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
          return turnId;
        }
        this.ctx.logger.warn("queued turn start aborted after repeated concurrent edits", {
          sessionId,
          messageId: record.queuedMessageId ?? queued.id,
        });
        return undefined;
      } catch (error) {
        this.ctx.logger.error("failed to start queued turn", { sessionId, error });
        if (store.pauseQueue(sessionId)) {
          rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
        }
        return undefined;
      } finally {
        if (this.startingTurns.get(sessionId) === record) {
          this.startingTurns.delete(sessionId);
        }
        if (shouldAdvanceQueue && !cancelController.signal.aborted) {
          try {
            this.advanceQueuedTurnIfIdle(sessionId, { excludeId: record.queuedMessageId ?? queued.id });
          } catch (error) {
            this.ctx.logger.error("failed to advance queued turn", { sessionId, error });
          }
        }
      }
    })();
    record.promise = promise;
    void promise.catch((error: unknown) => {
      this.ctx.logger.error("unexpected queued turn start error", { sessionId, error });
    });
  }

  private isExternalTurn(sessionId: SessionId, turnId: TurnId): boolean {
    const events = this.parts.store.events(sessionId);
    for (const evt of events) {
      if (evt.type === "turn.started" && evt.turnId === turnId) {
        return evt.body.executor !== undefined;
      }
    }
    return false;
  }

  private assertTurnEditableForExecutor(sessionId: SessionId, turnId: TurnId, summary: SummaryState): void {
    if (summary.executor !== null || this.isExternalTurn(sessionId, turnId)) {
      throw new SokamiError(
        TurnErrorCode.notEditable,
        "Turns belonging to an external executor cannot be edited in place; fork the session instead.",
        { details: { sessionId, turnId } },
      );
    }
  }

  /** Resolve the message against the active branch before hooks or any child creation. */
  private prepareReplay(sessionId: SessionId, turnId: TurnId, selection: MessageSelection, edit?: MessageInput) {
    this.assertSessionWritable(sessionId);
    this.assertNotStarting(sessionId);
    const summary = this.parts.store.requireSummary(sessionId);
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        details: { sessionId, turnId: summary.lastTurn?.id ?? turnId },
      });
    }
    if (this.isCompacting(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "cannot replay during compaction", {
        details: { sessionId },
      });
    }
    if (edit !== undefined) this.assertTurnEditableForExecutor(sessionId, turnId, summary);
    else if (summary.executor !== null || this.isExternalTurn(sessionId, turnId)) {
      throw new SokamiError(TurnErrorCode.retryUnsupported, "External executor turns cannot be retried", {
        details: { sessionId, turnId },
      });
    }
    const events = projectActiveEvents(this.parts.store.events(sessionId));
    const missing = () =>
      new SokamiError(TurnErrorCode.notFound, "No matching message in the selected turn", {
        details: { sessionId, turnId },
      });
    const invalid = () =>
      new SokamiError(
        edit === undefined ? TurnErrorCode.notRetryable : TurnErrorCode.notEditable,
        "Cannot replay a superseded or system-initiated turn",
        { details: { sessionId, turnId } },
      );
    if (!events.some((e) => e.type === "turn.started" && e.turnId === turnId)) throw missing();
    if (collectSupersededTurns(events).has(turnId)) throw invalid();
    const user = events.find(
      (event): event is EventOf<"user.message"> =>
        event.type === "user.message" &&
        event.turnId === turnId &&
        (selection.itemId === undefined ? event.body.delivery !== "steer" : event.body.itemId === selection.itemId),
    );
    if (user === undefined) throw selection.itemId === undefined ? invalid() : missing();
    const attachments = edit?.attachments ?? user.body.attachments;
    const text = edit?.text ?? user.body.text;
    if (text.trim() === "" && !attachments?.length) throw invalid();
    // Preserve explicit contexts on retry. Session mentions and active hooks are evaluated again.
    const extras = [...(edit?.extraContexts ?? [])];
    if (edit === undefined) {
      for (let i = events.indexOf(user) - 1; i >= 0; i--) {
        const context = events[i];
        if (context?.turnId !== turnId || context.type !== "context.message") break;
        const { source, text: body } = context.body;
        if (source !== "session-reference" && !(this.hasBeforeUserMessageHooks() && source.startsWith("hook:"))) {
          extras.unshift({ source, text: body });
        }
      }
    }
    const replayActor: UserMessageActor | undefined = edit !== undefined ? "human" : user.body.actor;
    const input: MessageInput = {
      text,
      ...(attachments === undefined ? {} : { attachments }),
      ...(replayActor === undefined ? {} : { actor: replayActor }),
      extraContexts: extras,
    };
    const lastAttempt = edit === undefined && summary.lastTurn?.id === turnId;
    const start = (message: MessageInput) => {
      this.assertSessionWritable(sessionId);
      const live = this.parts.store.requireSummary(sessionId);
      if (live.executor !== null || live.lastTurn?.id !== summary.lastTurn?.id) throw invalid();
      if (lastAttempt) {
        const next =
          user.body.delivery === "steer"
            ? this.parts.runner.start(sessionId, message)
            : this.parts.runner.start(sessionId, { retryOf: turnId, extraContexts: message.extraContexts ?? [] });
        return { sessionId, turnId: next };
      }
      this.parts.runner.validateReplay(sessionId, message.attachments);
      // The selected message is excluded from the copied prefix. Do not publish an empty branch if it cannot be sent.
      if (message.attachments?.length) this.parts.getResources?.()?.assertAvailable(message.attachments);
      const child = this.fork(sessionId, turnId, "before", {
        replayItemId: user.body.itemId,
        ...(selection.origin === undefined ? {} : { origin: selection.origin }),
      });
      return { sessionId: child.id, turnId: this.startTurn(child.id, message) };
    };
    return { input, start };
  }

  retryTurn(sessionId: SessionId, turnId: TurnId, selection: MessageSelection = {}) {
    const replay = this.prepareReplay(sessionId, turnId, selection);
    return replay.start(replay.input);
  }

  private collectExternalExecutorKindsFrom(sessionId: SessionId, fromTurnId: TurnId): Set<string> {
    const kinds = new Set<string>();
    let after = false;
    for (const evt of projectActiveEvents(this.parts.store.events(sessionId))) {
      if (evt.type === "turn.started" && evt.turnId === fromTurnId) {
        after = true;
      }
      if (after && evt.type === "turn.started" && evt.body.executor !== undefined) {
        kinds.add(evt.body.executor.kind);
      }
    }
    return kinds;
  }

  private forgetExternalExecutors(sessionId: SessionId, kinds: ReadonlySet<string>): void {
    for (const kind of kinds) {
      const impl = this.turnExecutors.get(kind);
      if (impl?.forget === undefined) continue;
      void Promise.resolve(impl.forget(sessionId)).catch((error: unknown) => {
        this.ctx.logger.warn("failed to forget external executor session state after edit rewind", {
          sessionId,
          kind,
          error,
        });
      });
    }
  }

  /** Verify the exact boundary before touching disk. */
  previewRewind(sessionId: SessionId, throughTurnId: TurnId) {
    this.assertSessionWritable(sessionId);
    if (this.isRunning(sessionId) || this.isCompacting(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot restore a busy session", { details: { sessionId } });
    }
    return planRewind(sessionId, throughTurnId, this.getEvents(sessionId)).removedTurnIds;
  }

  /** Checks synchronously whether any descendant subagent/Swarm session or background job is active. */
  hasActiveDescendantExecution(sessionId: SessionId): boolean {
    const descendants = executionTree(sessionId, this.parts.store.summaries());
    descendants.delete(sessionId);
    if (descendants.size === 0) return false;
    for (const id of descendants) {
      if (this.isRunning(id) || this.isCompacting(id) || this.parts.store.peekNextQueued(id) !== undefined) {
        return true;
      }
    }
    return this.executions.hasPending(descendants);
  }

  private async drainDescendantExecutions(sessionId: SessionId): Promise<void> {
    const descendants = executionTree(sessionId, this.parts.store.summaries());
    descendants.delete(sessionId);
    if (descendants.size === 0) return;
    if (!this.hasActiveDescendantExecution(sessionId)) return;
    await this.stopExecutionSet(descendants, undefined, "user");
  }

  /** Hold across asynchronous file writes. Only this callback may commit the associated rewind. */
  async withCheckpointLock<T>(
    sessionId: SessionId,
    task: (commit: (throughTurnId: TurnId, onCommit: () => void) => void) => Promise<T>,
  ): Promise<T> {
    this.assertSessionWritable(sessionId);
    this.parts.store.requireSummary(sessionId);
    if (this.isRunning(sessionId) || this.isCompacting(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot restore a busy session", { details: { sessionId } });
    }
    await this.drainDescendantExecutions(sessionId);
    const workspace = workspaceKey(this.resolveCwd(sessionId));
    const busy = this.listRunningSessionIds().find((id) => workspaceKey(this.resolveCwd(id)) === workspace);
    if (busy)
      throw new SokamiError(TurnErrorCode.alreadyRunning, "another session is using this workspace", {
        details: { sessionId, busy },
      });
    const lock = Promise.withResolvers<void>();
    this.checkpointLocks.set(sessionId, { workspace, promise: lock.promise });
    try {
      return await task((throughTurnId, onCommit) => {
        this.commitRewind(sessionId, throughTurnId, "local", onCommit);
      });
    } finally {
      this.checkpointLocks.delete(sessionId);
      lock.resolve();
    }
  }

  /** Async rewind path used by RPC: pre-validates boundary, drains active descendant executions, then commits rewind. */
  async rewindAsync(
    sessionId: SessionId,
    throughTurnId: TurnId,
    options?: { origin?: "local" | "remote" },
  ): Promise<{ removedTurnIds: TurnId[]; seq: number }> {
    this.assertSessionWritable(sessionId);
    this.assertNotStarting(sessionId);
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "cannot rewind while a compaction is running", {
        details: { sessionId, turnId: throughTurnId },
      });
    }
    if (this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot rewind while a turn is running", {
        details: { sessionId, turnId: throughTurnId },
      });
    }
    const plan = planRewind(sessionId, throughTurnId, this.parts.store.events(sessionId));
    if (options?.origin === "remote") {
      const rewoundExternalKinds = this.collectExternalExecutorKindsFrom(sessionId, plan.firstRemovedTurnId);
      if (rewoundExternalKinds.size > 0) {
        throw new SokamiError(
          "permission.forbidden",
          "External executor turns can only be rewound from local connections",
        );
      }
    }
    await this.drainDescendantExecutions(sessionId);
    return this.commitRewind(sessionId, throughTurnId, options?.origin);
  }

  /** Rewinds the session in-place keeping `throughTurnId` and removing every subsequent turn (append-only `session.rewound`). */
  rewind(
    sessionId: SessionId,
    throughTurnId: TurnId,
    options?: { origin?: "local" | "remote" },
  ): { removedTurnIds: TurnId[]; seq: number } {
    this.assertSessionWritable(sessionId);
    return this.commitRewind(sessionId, throughTurnId, options?.origin);
  }

  private commitRewind(
    sessionId: SessionId,
    throughTurnId: TurnId,
    origin?: "local" | "remote",
    onCommit?: () => void,
  ) {
    this.assertNotStarting(sessionId);
    if (this.inflightCompactions.has(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "cannot rewind while a compaction is running", {
        details: { sessionId, turnId: throughTurnId },
      });
    }
    if (this.activeExternalTurns.has(sessionId)) {
      throw new SokamiError(TurnErrorCode.alreadyRunning, "cannot rewind while a turn is running", {
        details: { sessionId, turnId: throughTurnId },
      });
    }
    if (this.hasActiveDescendantExecution(sessionId)) {
      throw new SokamiError(
        TurnErrorCode.alreadyRunning,
        "cannot rewind while descendant subagents or background jobs are still running",
        { details: { sessionId, turnId: throughTurnId } },
      );
    }
    const rawEvents = this.parts.store.events(sessionId);
    const activeEvents = projectActiveEvents(rawEvents);
    const targetEnd = activeEvents.find((evt) => evt.type === "turn.completed" && evt.turnId === throughTurnId);
    const firstRemoved =
      targetEnd === undefined
        ? undefined
        : activeEvents.find((evt) => evt.type === "turn.started" && evt.seq > targetEnd.seq)?.turnId;
    const rewoundExternalKinds =
      firstRemoved === undefined || firstRemoved === null
        ? new Set<string>()
        : this.collectExternalExecutorKindsFrom(sessionId, firstRemoved);
    if (origin === "remote" && rewoundExternalKinds.size > 0) {
      throw new SokamiError(
        "permission.forbidden",
        "External executor turns can only be rewound from local connections",
      );
    }
    this.parts.titles.abort(sessionId);
    const result = this.parts.runner.rewindAfter(sessionId, throughTurnId, onCommit);
    if (this.parts.store.pauseQueue(sessionId)) {
      this.parts.rpc.notify("session/queueUpdated", {
        sessionId,
        messages: this.parts.store.listQueue(sessionId),
      });
    }
    if (rewoundExternalKinds.size > 0) {
      this.forgetExternalExecutors(sessionId, rewoundExternalKinds);
    }
    this.parts.onRewound?.({
      sessionId,
      throughTurnId,
      removedTurnIds: result.removedTurnIds,
      seq: result.seq,
    });
    return result;
  }

  editTurn(sessionId: SessionId, turnId: TurnId, input: MessageInput, selection: MessageSelection = {}) {
    const replay = this.prepareReplay(sessionId, turnId, selection, input);
    return replay.start(replay.input);
  }

  /** Hook rejection or cancellation leaves both the source and the session list unchanged. */
  async replayTurnAsync(sessionId: SessionId, turnId: TurnId, selection: MessageSelection, edit?: MessageInput) {
    const replay = this.prepareReplay(sessionId, turnId, selection, edit);
    let destination = sessionId;
    const started = await this.runUserTurnAsync(sessionId, replay.input, (message) => {
      const result = replay.start(message);
      destination = result.sessionId;
      return result.turnId;
    });
    return { sessionId: destination, turnId: started };
  }

  async interruptTurn(sessionId: SessionId, turnId: TurnId): Promise<void> {
    const activeExternal = this.activeExternalTurns.get(sessionId);
    if (activeExternal !== undefined) {
      if (activeExternal.turnId !== turnId) {
        throw new SokamiError(TurnErrorCode.notRunning, "the turn is not running", {
          details: { sessionId, turnId },
        });
      }
      activeExternal.interruptReason ??= "user";
      activeExternal.controller.abort();
      if (activeExternal.pendingSave) activeExternal.pendingSave();
      else await activeExternal.promise;
      return;
    }
    await this.parts.runner.interrupt(sessionId, turnId);
  }

  /** Plugins register only executions owned by the agent, never independent interactive terminals. */
  registerExecutionProvider(provider: () => readonly ExecutionTarget[]) {
    return this.executions.register(provider);
  }

  getStopReceipt(id: string) {
    return this.executions.receipt(id);
  }
  /** Only trusted Host callers may supply a cause or turn precondition. The RPC schema excludes both. */
  async stopExecutions(
    request: ExecutionStopRequest & { reason?: "schedule_timeout"; expectedTurnId?: TurnId | null },
  ) {
    const scheduled = request.scope === "session" && request.reason === "schedule_timeout";
    const key =
      request.scope === "all"
        ? "all"
        : JSON.stringify([
            request.sessionId,
            request.includeDescendants,
            ...(scheduled || request.expectedTurnId !== undefined
              ? [{ reason: request.reason, expectedTurnId: request.expectedTurnId }]
              : []),
          ]);
    const command = { id: request.operationId ?? randomUUID(), scope: key };
    const existing = this.executions.receipt(command.id, key);
    if (existing) return existing;
    let scope: Set<SessionId> | undefined;
    if (request.scope === "session") {
      const { lastTurn } = this.parts.store.requireSummary(request.sessionId);
      // A later turn can already be starting in a hook while lastTurn still names the old, settled turn.
      if (
        request.expectedTurnId !== undefined &&
        ((lastTurn?.id ?? null) !== request.expectedTurnId ||
          (lastTurn && lastTurn.status !== "running" && this.isRunning(request.sessionId)))
      ) {
        throw new SokamiError(TurnErrorCode.notRunning, "The scheduled turn is no longer current", {
          details: { sessionId: request.sessionId, turnId: request.expectedTurnId },
        });
      }
      scope = request.includeDescendants
        ? executionTree(request.sessionId, this.parts.store.summaries())
        : new Set([request.sessionId]);
    }
    return this.stopExecutionSet(scope, command, scheduled ? "schedule_timeout" : "user");
  }

  stopExecutionSet(
    scope?: ReadonlySet<SessionId>,
    command?: { id: string; scope: string },
    reason: "user" | "schedule_timeout" = "user",
  ) {
    const targets: ExecutionTarget[] = [];
    for (const sessionId of this.listRunningSessionIds()) {
      if (scope && !scope.has(sessionId)) continue;
      const current = this.parts.store.summary(sessionId)?.lastTurn;
      const id = current?.status === "running" ? current.id : sessionId;
      targets.push({
        sessionId,
        kind: "turn",
        id,
        stop: async () => {
          if (!this.isRunning(sessionId)) return false;
          await this.stopTurn(sessionId, reason);
          if (this.isRunning(sessionId) || this.parts.store.summary(sessionId)?.lastTurn?.status === "running") {
            throw new SokamiError(SessionErrorCode.stopUnconfirmed, "Turn has not settled", { details: { sessionId } });
          }
          return true;
        },
      });
    }
    for (const [sessionId, entry] of this.inflightCompactions) {
      targets.push({
        sessionId,
        id: sessionId,
        kind: "compaction",
        stop: async () => {
          if (this.inflightCompactions.get(sessionId) !== entry) return false;
          entry.controller.abort();
          try {
            await entry.promise;
          } catch (error) {
            if (!entry.controller.signal.aborted) throw error;
          }
          return true;
        },
      });
    }
    return this.executions.stop(targets, scope, undefined, command);
  }

  /** Stops the currently running or starting (UserPromptSubmit hook) turn on `sessionId`, if any. */
  async stopTurn(sessionId: SessionId, reason: "user" | "schedule_timeout" = "user"): Promise<void> {
    this.abortStartingTurn(sessionId);
    const starting = [...this.abortedStartingTurns].filter((item) => item.sessionId === sessionId);
    for (const entry of starting) entry.stopping = true;
    if ((starting.length || this.isRunning(sessionId)) && this.parts.store.pauseQueue(sessionId)) {
      this.parts.rpc.notify("session/queueUpdated", {
        sessionId,
        messages: this.parts.store.listQueue(sessionId),
      });
    }
    const activeExternal = this.activeExternalTurns.get(sessionId);
    if (activeExternal !== undefined) {
      activeExternal.interruptReason ??= reason;
      activeExternal.controller.abort();
      if (activeExternal.pendingSave) activeExternal.pendingSave();
      else await activeExternal.promise;
    }
    await this.parts.runner.stop(sessionId, reason);
    await Promise.all(starting.map((item) => item.promise));
  }

  enqueueTurn(
    sessionId: SessionId,
    input: {
      text: string;
      attachments?: UserAttachment[];
      mode: QueueMode;
      actor?: UserMessageActor;
      onPersist?: (message: QueuedMessage) => void;
    },
  ): QueuedMessage {
    this.assertSessionWritable(sessionId);
    const { store, runner, models, now, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    const resolvedActor = input.actor ?? (summary.kind === "subagent" ? "subagent" : undefined);
    if (!this.isRunning(sessionId)) {
      throw new SokamiError(TurnErrorCode.notRunning, "cannot enqueue a message when no turn is running", {
        details: { sessionId },
      });
    }
    const attachments = input.attachments;
    const hasImages = attachments?.some((a) => a.kind === "image") ?? false;
    if (hasImages && summary.executor === null) {
      const model = models.getModel(summary.modelId);
      if (model !== undefined && !model.input.includes("image")) {
        throw new SokamiError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
          details: { sessionId, modelId: model.id },
        });
      }
    }
    if (attachments !== undefined && attachments.length > 0) {
      this.parts.getResources?.()?.assertAvailable(attachments);
    }
    const message = store.enqueueMessage(sessionId, {
      mode: input.mode,
      ...(input.onPersist && { onPersist: input.onPersist }),
      text: input.text,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      ...(resolvedActor === undefined ? {} : { actor: resolvedActor }),
      now: now(),
    });
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
    const starting = this.startingTurns.get(sessionId);
    if (starting?.queuedMessageId !== undefined && store.peekNextQueued(sessionId)?.id !== starting.queuedMessageId) {
      starting.onQueuedMessageUpdated?.();
    }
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
    this.assertSessionWritable(sessionId);
    const { store, runner, now, rpc } = this.parts;
    store.requireSummary(sessionId);
    if (patch.text !== undefined && patch.text.trim() === "") {
      const existing = store.getQueuedMessage(sessionId, messageId);
      if (existing !== undefined && (existing.attachments?.length ?? 0) === 0) {
        throw invalid("text", "must not be blank when the queued message has no attachments");
      }
    }
    const updated = store.updateQueuedMessage(sessionId, messageId, {
      ...(patch.text === undefined ? {} : { text: patch.text }),
      ...(patch.mode === undefined ? {} : { mode: patch.mode }),
      now: now(),
    });
    const starting = this.startingTurns.get(sessionId);
    if (
      starting?.queuedMessageId !== undefined &&
      (starting.queuedMessageId === messageId || store.peekNextQueued(sessionId)?.id !== starting.queuedMessageId)
    ) {
      starting.onQueuedMessageUpdated?.();
    }
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
    if (updated.mode === "steer" && updated.paused !== true) runner.notifySteer(sessionId);
    return updated;
  }

  restoreQueuedDraft(sessionId: SessionId, messageId: QueuedMessageId, updatedAt: number, expectedRevision: number) {
    this.assertSessionWritable(sessionId, true);
    const { store, rpc } = this.parts;
    store.requireSummary(sessionId);
    const revision = store.restoreQueuedDraft(sessionId, messageId, updatedAt, expectedRevision);
    rpc.notify("draft/updated", { sessionId, revision });
    rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
    return { revision };
  }

  removeQueue(sessionId: SessionId, messageId: QueuedMessageId): void {
    this.assertSessionWritable(sessionId);
    const { store, rpc } = this.parts;
    store.requireSummary(sessionId);
    store.removeQueuedMessage(sessionId, messageId);
    const starting = this.startingTurns.get(sessionId);
    const cancelledPendingHead = starting?.queuedMessageId === messageId && this.abortStartingTurn(sessionId);
    const remaining = store.listQueue(sessionId);
    rpc.notify("session/queueUpdated", { sessionId, messages: remaining });
    if (cancelledPendingHead) {
      this.advanceQueuedTurnIfIdle(sessionId);
    }
  }

  promoteQueue(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): QueuedMessage[] {
    this.assertSessionWritable(sessionId);
    const { store, runner, models, now, rpc } = this.parts;
    const summary = store.requireSummary(sessionId);
    const existing = store.getQueuedMessage(sessionId, messageId);
    if (summary.executor === null && existing?.attachments?.some((a) => a.kind === "image")) {
      const model = models.getModel(summary.modelId);
      if (model !== undefined && !model.input.includes("image")) {
        throw new SokamiError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
          details: { sessionId, modelId: model.id },
        });
      }
    }
    const messages = store.promoteQueuedMessage(sessionId, messageId, mode, now());
    const starting = this.startingTurns.get(sessionId);
    if (
      starting?.queuedMessageId !== undefined &&
      (starting.queuedMessageId === messageId || store.peekNextQueued(sessionId)?.id !== starting.queuedMessageId)
    ) {
      starting.onQueuedMessageUpdated?.();
    }
    const promoted = messages.find((m) => m.id === messageId);
    if (
      promoted !== undefined &&
      promoted.paused !== true &&
      !this.shuttingDown &&
      !this.inflightDeletes.has(sessionId) &&
      !this.isRunning(sessionId) &&
      !this.isCompacting(sessionId)
    ) {
      this.startQueuedTurn(sessionId, promoted);
      const remaining = store.listQueue(sessionId);
      if (remaining.some((m) => m.id === promoted.id)) {
        rpc.notify("session/queueUpdated", { sessionId, messages: remaining });
      }
      return remaining;
    }
    rpc.notify("session/queueUpdated", { sessionId, messages });
    if (messages.some((m) => m.mode === "steer" && m.paused !== true)) runner.notifySteer(sessionId);
    return messages;
  }

  getDraftRecord(target: DraftTarget): DraftRecord {
    return this.parts.store.draft(...this.draftKey(target));
  }

  setDraft(
    target: DraftTarget,
    text: string,
    expectedRevision: number,
    attachments: UserAttachment[] = [],
    quotes: DraftQuote[] = [],
  ): number {
    if (target.kind === "session") this.assertSessionWritable(target.sessionId, true);
    const [kind, id] = this.draftKey(target);
    const revision = this.parts.store.setDraft(
      kind,
      id,
      text,
      attachments,
      expectedRevision,
      () => {
        if (attachments.length) this.parts.getResources?.()?.assertAvailable(attachments);
      },
      quotes,
    );
    if (target.kind === "session") this.parts.rpc.notify("draft/updated", { sessionId: target.sessionId, revision });
    return revision;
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
    this.parts.rpc.notifyTopic(sessionTopic(sessionId), "session/markersUpdated", {
      sessionId,
      seq,
      ...this.parts.store.history.markerNotification(sessionId),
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
