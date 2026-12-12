// Host plugin `sessions`: session events, summaries, drafts, queues, multi-step Agent Loop,
// dual-metric Context Inspector, and Auto/Manual Compaction.
// Provides ctx.sessions, session/*, turn/* and draft/*.

import { release, version } from "node:os";
import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
// Type only: they bring in the declarations of injected and optional Host services.
import type {} from "@sokami/host-models";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-projects";
import type { PromptService } from "@sokami/host-prompts";
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-rpc";
import type { SettingsService } from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type { ToolService } from "@sokami/host-tools";
import { z } from "zod";
import { createAutoTitle } from "./auto-title.ts";
import type { SessionEvent } from "./events.ts";
import { initial } from "./migrations/0001-initial.ts";
import { sessionProtocol } from "./migrations/0002-session-protocol.ts";
import { queuedMessages } from "./migrations/0003-queued-messages.ts";
import { draftAttachments } from "./migrations/0004-draft-attachments.ts";
import { stage3SessionMeta } from "./migrations/0005-stage3-session-meta.ts";
import { queuePaused } from "./migrations/0006-queue-paused.ts";
import { sessionExecutor } from "./migrations/0007-session-executor.ts";
import { worktreeOwnership } from "./migrations/0008-worktree-ownership.ts";
import { draftRevision } from "./migrations/0009-draft-revision.ts";
import { draftQuotes } from "./migrations/0010-draft-quotes.ts";
import { recoveryIndex } from "./migrations/0011-recovery-index.ts";
import { historyPages } from "./migrations/0012-history-pages.ts";
import { queueBlocked } from "./migrations/0013-queue-blocked.ts";
import { sendReceipts } from "./migrations/0014-send-receipts.ts";
import { historyTimeline } from "./migrations/0015-history-timeline.ts";
import { eventOutline } from "./migrations/0016-event-outline.ts";
import { executionStop } from "./migrations/0017-execution-stop.ts";
import { SessionSettingsKey, type SessionSummary, type TurnStatus } from "./protocol.ts";
import { recoverTurns } from "./recover-turns.ts";
import { registerRpc } from "./rpc.ts";
import { createTurnRunner } from "./run-turn.ts";
import { SessionService } from "./service.ts";
import { createStopJournal } from "./stop-journal.ts";
import { createSessionStore } from "./store.ts";
import { type ProjectLookup, readSummary, registeredProject } from "./summary.ts";

export type { SessionEvent } from "./events.ts";
export type { ExecutionTarget } from "./execution.ts";
export type {
  TurnExecutor,
  TurnExecutorActivityHandle,
  TurnExecutorMessageHandle,
  TurnExecutorResult,
  TurnExecutorRunContext,
} from "./executor.ts";
export type { SessionContextSource, StopGateHook } from "./run-turn.ts";
export type { BeforeUserMessageDecision, BeforeUserMessageHook, SessionService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    sessions: SessionService;
  }
  interface Events {
    /** Emitted synchronously after a new or forked session is persisted so permissions can pin its initial mode. */
    "sessions/created"(sessionId: SessionId, meta?: { origin?: "local" | "remote"; sourceSessionId?: SessionId }): void;
    /** Emitted after a session's rows have been removed so downstream plugins clean up jobs/resources/worktrees. */
    "sessions/deleted"(sessionId: SessionId, deletedSummary?: SessionSummary): Promise<void> | void;
    /** Emitted after one or more immutable session events commit (for incremental FTS5 search & memory watermarks). */
    "sessions/eventAppended"(info: { sessionId: SessionId; event: SessionEvent; summary: SessionSummary }): void;
    /** Emitted synchronously when a turn starts so change tracking can prepare its workspace baseline. */
    "sessions/turnStarted"(info: {
      sessionId: SessionId;
      turnId: TurnId;
      cwd: string;
      projectId: ProjectId | null;
    }): void;
    /**
     * Awaited before `turn/completed` is broadcast and before queued turns auto-start so change tracking
     * and end-of-turn checks settle atomically against the finished workspace state.
     */
    "sessions/turnFinishing"(info: {
      sessionId: SessionId;
      turnId: TurnId;
      cwd: string;
      projectId: ProjectId | null;
      status: Exclude<TurnStatus, "running">;
    }): Promise<void> | void;
    /** Emitted after `turn/completed` commits (used by subagent mailbox wakeup, hooks, memory distillation). */
    "sessions/turnCompleted"(info: {
      sessionId: SessionId;
      turnId: TurnId;
      cwd: string;
      projectId: ProjectId | null;
      status: Exclude<TurnStatus, "running">;
      summary: SessionSummary;
      hasQueuedMessages?: boolean;
    }): void;
    /** Awaited before manual or automatic compaction runs (`PreCompact` lifecycle hook). */
    "sessions/preCompact"(info: {
      sessionId: SessionId;
      cwd: string;
      projectId: ProjectId | null;
      trigger: "manual" | "threshold" | "overflow";
      signal?: AbortSignal;
    }): Promise<void> | void;
    /** Emitted after a tool batch modifies files or runs a shell command inside a workspace so indexes invalidate. */
    "sessions/workspaceMutated"(projectId: ProjectId | null, sessionId?: SessionId): void;
  }
}

export const name = "sessions";
export const inject = ["storage", "rpc", "projects", "models"];

export const Config = z.strictObject({
  /** Whether a title is requested after the first completed turn (overridden by `ctx.settings` when mounted). */
  autoTitle: z.boolean().default(true),
  /** The most graphemes an automatic title has. */
  autoTitleMaxLength: z.number().int().min(1).max(100).default(60),
  /** The output limit of the title request; never more than the model's own. */
  autoTitleMaxOutputTokens: z.number().int().min(16).default(1024),
});

/** Runs migrations, recovers interrupted turns, registers RPC methods and provides `ctx.sessions`. */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  const models = ctx.models;
  const projects = ctx.projects;
  const project: ProjectLookup = (id) => projects.get(id);

  ctx.storage.migrate("sessions", [
    initial,
    sessionProtocol,
    queuedMessages,
    draftAttachments,
    stage3SessionMeta,
    queuePaused,
    sessionExecutor,
    worktreeOwnership,
    draftRevision,
    draftQuotes,
    recoveryIndex,
    historyPages,
    queueBlocked,
    sendReceipts,
    historyTimeline,
    eventOutline,
    executionStop,
  ]);
  const store = createSessionStore(ctx.storage, {
    resolveModelName: (id) => ctx.models.getModel(id)?.name,
    onEventsCommitted: (sessionId, committed, summary) => {
      const resolved = readSummary(summary, project);
      for (const event of committed) {
        ctx.emit("sessions/eventAppended", { sessionId, event, summary: resolved });
      }
    },
  });

  const recovered = recoverTurns(store, Date.now);
  if (recovered > 0) logger.info("interrupted turns recovered", { count: recovered });
  for (const projectId of store.draftProjects()) {
    if (registeredProject(projectId, project) === null) store.deleteProjectDraft(projectId);
  }

  let tools:
    | Pick<ToolService, "get" | "getForSession" | "listModelDefinitions" | "resolveModelDefinitions" | "execute">
    | undefined;
  let resources:
    | Pick<
        ResourceService,
        | "deleteForSession"
        | "ensureImageVariant"
        | "imageVariantBytes"
        | "getBlobPath"
        | "cloneForSession"
        | "attachToSession"
        | "assertAvailable"
      >
    | undefined;
  let prompts:
    | Pick<
        PromptService,
        | "resolveSlot"
        | "renderSystem"
        | "resolveToolDescriptionOverrides"
        | "discoverRootRules"
        | "discoverNestedRules"
        | "formatRules"
      >
    | undefined;
  let settings: Pick<SettingsService, "get"> | undefined;
  let dataDir: string | undefined;
  let permissionModeReader: ((sessionId: SessionId) => string | undefined) | undefined;

  ctx.plugin({
    name: "sessions",
    inject: ["tools"],
    apply(inner: Context) {
      tools = inner.tools;
      inner.effect(() => () => {
        tools = undefined;
      });
    },
  });
  ctx.plugin({
    name: "sessions",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => inner.resources.registerPendingInputs(() => store.pendingResourceIds()));
      // Old databases may already have drafts older than the orphan timeout when this plugin mounts.
      void inner.resources.gcOrphans().catch((error) => {
        logger.warn("startup resource orphan GC failed", { error: String(error) });
      });
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });
  ctx.plugin({
    name: "sessions",
    inject: ["prompts"],
    apply(inner: Context) {
      prompts = inner.prompts;
      inner.effect(() => () => {
        prompts = undefined;
      });
    },
  });
  ctx.plugin({
    name: "sessions",
    inject: ["settings"],
    apply(inner: Context) {
      inner.settings.declare(SessionSettingsKey.autoTitle, {
        schema: z.boolean(),
        default: config.autoTitle,
      });
      inner.settings.declare(SessionSettingsKey.titleModel, {
        schema: z.custom<ModelId>((value) => isId("mdl", value)).nullable(),
        default: null,
      });
      inner.settings.declare(SessionSettingsKey.titleReasoning, {
        schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
        default: "off",
      });
      inner.settings.declare(SessionSettingsKey.compactionEnabled, {
        schema: z.boolean(),
        default: true,
      });
      inner.settings.declare(SessionSettingsKey.compactionThreshold, {
        schema: z.number().min(0.5).max(0.95),
        default: 0.8,
      });
      inner.settings.declare(SessionSettingsKey.compactionModel, {
        schema: z.custom<ModelId>((value) => isId("mdl", value)).nullable(),
        default: null,
      });
      inner.settings.declare(SessionSettingsKey.compactionReasoning, {
        schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).nullable(),
        default: null,
      });
      inner.settings.declare(SessionSettingsKey.cacheWarmingEnabled, {
        schema: z.boolean(),
        default: false,
      });
      inner.settings.watch(SessionSettingsKey.cacheWarmingEnabled, (enabled) => {
        if (!enabled) runnerRef?.disposeCacheWarmer();
      });
      settings = inner.settings;
      inner.effect(() => () => {
        settings = undefined;
      });
    },
  });
  ctx.plugin({
    name: "sessions",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });

  const osString = (): string => `${version()} ${release()}`;

  const titles = createAutoTitle({
    store,
    models,
    rpc,
    summaryOf: (summary) => readSummary(summary, project),
    now: Date.now,
    config,
    isEnabled: () => settings?.get(SessionSettingsKey.autoTitle) ?? config.autoTitle,
    getTitleModelId: () => settings?.get(SessionSettingsKey.titleModel) ?? null,
    getTitleReasoning: () => settings?.get(SessionSettingsKey.titleReasoning) ?? "off",
    getTitlePrompt: (projectId) => prompts?.resolveSlot("title", projectId).content,
    warn: (message, fields) => logger.warn(message, fields),
    error: (message, fields) => logger.error(message, fields),
  });

  let sessionsRef: SessionService | undefined;
  let runnerRef: ReturnType<typeof createTurnRunner> | undefined;
  const runner = createTurnRunner({
    store,
    models,
    rpc,
    getTools: () => tools,
    getPrompts: () => prompts,
    getResources: () => resources,
    getCompactionConfig: () => ({
      enabled: settings?.get(SessionSettingsKey.compactionEnabled) ?? true,
      threshold: settings?.get(SessionSettingsKey.compactionThreshold) ?? 0.8,
      compactionModelId: settings?.get(SessionSettingsKey.compactionModel) ?? null,
      compactionReasoning: settings?.get(SessionSettingsKey.compactionReasoning) ?? null,
    }),
    getPermissionMode: (sessionId) => permissionModeReader?.(sessionId),
    isCompacting: (sessionId) => sessionsRef?.isCompacting(sessionId) ?? false,
    getContextSources: () => sessionsRef?.listContextSources() ?? [],
    recordAuxiliaryUsage: (sessionId, body) => sessionsRef?.recordAuxiliaryUsage(sessionId, body),
    getStopGates: () => sessionsRef?.listStopGates() ?? [],
    evaluateBeforeUserMessage: (info) =>
      sessionsRef !== undefined
        ? sessionsRef.evaluateBeforeUserMessage(info.sessionId, info.text, info.signal)
        : Promise.resolve({ extraContexts: [] }),
    startQueuedTurn: (sessionId, queuedMessage) => {
      sessionsRef?.startQueuedTurn(sessionId, queuedMessage);
    },
    onTurnStarted: (info) => {
      ctx.emit("sessions/turnStarted", info);
    },
    onTurnFinishing: async (info) => {
      try {
        await ctx.parallel("sessions/turnFinishing", info);
      } catch (error: unknown) {
        logger.error("event listeners failed", { event: "sessions/turnFinishing", error });
      }
    },
    onTurnCompleted: (info) => {
      ctx.emit("sessions/turnCompleted", {
        sessionId: info.sessionId,
        turnId: info.turnId,
        cwd: info.cwd,
        projectId: info.projectId,
        status: info.status,
        summary: readSummary(info.summary, project),
        ...(info.hasQueuedMessages === undefined ? {} : { hasQueuedMessages: info.hasQueuedMessages }),
      });
    },
    onPreCompact: async (info) => {
      try {
        await ctx.parallel("sessions/preCompact", info);
      } catch (error: unknown) {
        logger.error("event listeners failed", { event: "sessions/preCompact", error });
      }
    },
    onWorkspaceMutated: (projectId, sessionId) => {
      ctx.emit("sessions/workspaceMutated", projectId, sessionId);
    },
    dataDir: () => dataDir,
    project: (summary) => registeredProject(summary.projectId, project),
    summaryOf: (summary) => readSummary(summary, project),
    now: Date.now,
    os: osString,
    isCacheWarmingEnabled: () => settings?.get(SessionSettingsKey.cacheWarmingEnabled) ?? false,
    info: (message, fields) => logger.info(message, fields),
    error: (message, fields) => logger.error(message, fields),
    onCompleted: (sessionId, step) => titles.consider(sessionId, step),
  });
  runnerRef = runner;
  const sessions = new SessionService(ctx, {
    stopJournal: createStopJournal(ctx.storage),
    store,
    runner,
    titles,
    rpc,
    models,
    project,
    listProjectPaths: () => (typeof projects.list === "function" ? projects.list().map((item) => item.path) : []),
    getResources: () => resources,
    getTools: () => tools,
    getPrompts: () => prompts,
    getSettings: () => settings,
    dataDir: () => dataDir,
    os: osString,
    onWorkspaceRetained: (sessionId, path) =>
      rpc.notifyOrigin("local", "session/workspaceRetained", { sessionId, path }),
    onSessionCreated: (sessionId, meta) => {
      ctx.emit("sessions/created", sessionId, meta);
    },
    emitDeleted: async (sessionId, deletedSummary) => {
      try {
        await ctx.parallel("sessions/deleted", sessionId, deletedSummary);
      } catch (error: unknown) {
        logger.error("event listeners failed", { event: "sessions/deleted", error });
      }
    },
    onPreCompact: async (info) => {
      try {
        await ctx.parallel("sessions/preCompact", info);
      } catch (error: unknown) {
        logger.error("event listeners failed", { event: "sessions/preCompact", error });
      }
    },
    onTurnStarted: (info) => {
      ctx.emit("sessions/turnStarted", info);
    },
    onTurnFinishing: async (info) => {
      try {
        await ctx.parallel("sessions/turnFinishing", info);
      } catch (error: unknown) {
        logger.error("event listeners failed", { event: "sessions/turnFinishing", error });
      }
    },
    onTurnCompleted: (info) => {
      ctx.emit("sessions/turnCompleted", {
        sessionId: info.sessionId,
        turnId: info.turnId,
        cwd: info.cwd,
        projectId: info.projectId,
        status: info.status,
        summary: readSummary(info.summary, project),
        ...(info.hasQueuedMessages === undefined ? {} : { hasQueuedMessages: info.hasQueuedMessages }),
      });
    },
    setPermissionModeReader: (reader) => {
      permissionModeReader = reader;
    },
    now: Date.now,
  });
  sessionsRef = sessions;
  ctx.on("git/prepareWorktreeRemoval", ({ projectId, path, ownerSessionId, block, onRelease }) => {
    onRelease(sessions.reserveWorktreeRemoval(projectId, path, ownerSessionId, block));
  });

  // Nothing is rewritten: the summaries of the project's sessions read differently now, so they are sent again.
  ctx.on("projects/removed", (projectId) => {
    for (const summary of store.summaries()) {
      if (summary.projectId !== projectId) continue;
      rpc.notify("session/updated", { session: readSummary(summary, project) });
    }
    store.deleteProjectDraft(projectId);
  });
  registerRpc(ctx, sessions);

  ctx.plugin({
    name: "sessions-activity",
    inject: ["platform"],
    apply(inner: Context) {
      inner.platform.registerActivityProvider("turns", () => {
        const runningIds = sessions.listRunningSessionIds();
        const items: { kind: "turn"; label: string }[] = [];
        for (const id of runningIds.slice(0, 6)) {
          const summary = store.summary(id);
          const title = summary?.title.trim() ?? "";
          items.push({ kind: "turn", label: title !== "" ? title : id });
        }
        return { runningTurns: runningIds.length, items };
      });
      inner.on("sessions/turnStarted", () => inner.platform.notifyActivityChanged());
      inner.on("sessions/turnCompleted", () => inner.platform.notifyActivityChanged());
      inner.on("sessions/deleted", () => inner.platform.notifyActivityChanged());
    },
  });

  ctx.effect(() => async () => {
    titles.close();
    const turnsOver = runner.shutdown();
    const titlesOver = titles.shutdown();
    const compactionsOver = sessions.shutdown();
    await Promise.all([turnsOver, titlesOver, compactionsOver]);
  });
}
