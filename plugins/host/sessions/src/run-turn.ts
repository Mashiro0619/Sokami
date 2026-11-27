// Runs turns: accepts a message or retry, drives the multi-step Agent Loop (model -> bounded tool batch ->
// deferred post-batch notices -> compaction -> steer boundary drain -> next step -> turn completion -> queue
// auto-start), handles repeat-tool guards, strict tool-batch ordering, and clean aborts.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type JsonObject,
  type JsonValue,
  type ModelId,
  newId,
  type ProjectId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type {
  AssistantOutput,
  ModelImagePart,
  ModelStreamEvent,
  ModelToolDefinition,
  ToolCallBlock,
} from "@sokami/host-models/protocol";
import type { PromptService } from "@sokami/host-prompts";
import type { ResourceService } from "@sokami/host-resources";
import type { RpcService } from "@sokami/host-rpc";
import type { ToolExecutionContext, ToolResult, ToolService } from "@sokami/host-tools";
import {
  extractValidSessionMentionIds,
  formatSystemReminder,
  formatUserTextWithAttachments,
  type HistoryHydration,
  historyMessages,
  lastDeclaredTools,
  latestSystemSnapshot,
  stepRequest,
} from "./build-request.ts";
import { runSessionCompaction } from "./compaction.ts";
import { activeWindowBoundarySeq, extractLoadedRulePaths, inspectSessionContext } from "./context-inspector.ts";
import type { EventOf, SessionEvent, StepSnapshot } from "./events.ts";
import {
  completedAssistantItem,
  completedToolCallItem,
  completedTurn,
  type SummaryState,
  startedAssistantItem,
  startedToolCallItem,
  startedTurn,
  userMessageItem,
} from "./fold-events.ts";
import {
  type AssistantMessageItem,
  type ItemDelta,
  SessionErrorCode,
  type SessionSummary,
  type ToolCallItem,
  type Turn,
  TurnErrorCode,
  type UserAttachment,
  type UserMessageDelivery,
} from "./protocol.ts";
import type { SessionStore } from "./store.ts";
import { localDate, renderSystemPrompt, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

/** Consecutive identical `(toolName, canonicalArgs)` counts that inject an advisory reminder. */
const REPEAT_TOOL_THRESHOLDS = new Set([3, 5, 8]);
const MAX_CONCURRENT_SHARED_TOOLS = 8;
const TOOL_DELTA_THROTTLE_MS = 50;
const MAX_TOOL_PREVIEW_CHARS = 8192;
const MODEL_IMAGE_MAX_DIM = 1568;
const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const SESSION_SNAPSHOT_BUDGET = 8000;

export interface CompactionConfig {
  enabled: boolean;
  threshold: number;
  compactionModelId: ModelId | null;
}

export interface TurnRunnerOptions {
  store: SessionStore;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  rpc: Pick<RpcService, "notify" | "notifyTopic">;
  /** Optional Host tool registry; when absent or empty, turns run as plain text conversations. */
  getTools?: () => Pick<ToolService, "get" | "listModelDefinitions" | "execute"> | undefined;
  /** Optional 3-layer prompt & AGENTS.md discovery service. */
  getPrompts?: () =>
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
  /** Optional resources store for lazy per-model image downscaling, session attachment, and blob path hints. */
  getResources?: () => Pick<ResourceService, "ensureImageVariant" | "getBlobPath" | "attachToSession"> | undefined;
  /** Optional dynamic compaction configuration sourced from `ctx.settings`. */
  getCompactionConfig?: () => CompactionConfig;
  /** Optional reader returning the session's active permission mode for `step.started` auditing. */
  getPermissionMode?: (sessionId: SessionId) => string | undefined;
  /** Optional guard reporting whether a manual compaction is currently active on `sessionId`. */
  isCompacting?: (sessionId: SessionId) => boolean;
  /** Optional callback fired synchronously when a turn starts. */
  onTurnStarted?: (info: { sessionId: SessionId; turnId: TurnId; cwd: string; projectId: ProjectId | null }) => void;
  /** Optional async callback awaited right before `turn.completed` commits and queued turns auto-start. */
  onTurnFinishing?: (info: {
    sessionId: SessionId;
    turnId: TurnId;
    cwd: string;
    projectId: ProjectId | null;
    status: "completed" | "interrupted" | "failed";
  }) => Promise<void> | void;
  /** Optional callback fired when a tool batch modifies project files or executes a shell command. */
  onWorkspaceMutated?: (projectId: ProjectId) => void;
  /** Optional Sokami data directory root (used for no-project session workspaces `<dataDir>/workspaces/<sessionId>`). */
  dataDir?: () => string | undefined;
  /** The name and path of the session's project when it is on the register. */
  project(summary: SummaryState): { name: string; path: string } | null;
  summaryOf(summary: SummaryState): SessionSummary;
  now(): number;
  /** The operating system as the system prompt names it. */
  os(): string;
  error(message: string, fields: Record<string, unknown>): void;
  /** A turn ended as `completed`; called in the same synchronous step, after its notifications. */
  onCompleted(sessionId: SessionId, step: StepSnapshot): void;
}

/** The turns that are running, one per session at most. */
export interface TurnRunner {
  start(
    sessionId: SessionId,
    input: { text: string; attachments?: UserAttachment[]; delivery?: UserMessageDelivery } | { retryOf: TurnId },
  ): TurnId;
  interrupt(sessionId: SessionId, turnId: TurnId): Promise<void>;
  stop(sessionId: SessionId): Promise<void>;
  has(sessionId: SessionId): boolean;
  /** True while `sessionId` is actively executing a tool batch (between `assistant.message` and final `tool.result`). */
  isInToolBatch(sessionId: SessionId): boolean;
  /** Queues a post-batch event writer if `sessionId` is mid-tool-batch; returns `true` if queued, `false` otherwise. */
  enqueuePostBatch(sessionId: SessionId, fn: () => void): boolean;
  /** All live in-memory running items of the session's active turn (assistant message & running tool calls). */
  running(
    sessionId: SessionId,
  ): { turnId: TurnId; item: AssistantMessageItem; items: (AssistantMessageItem | ToolCallItem)[] } | undefined;
  shutdown(): Promise<void>;
}

/** The topic the notifications of one session's content go to. */
export function sessionTopic(sessionId: SessionId): string {
  return `session:${sessionId}`;
}

interface RunningTurn {
  sessionId: SessionId;
  turn: Turn;
  step: StepSnapshot;
  /** The assistant message of the current step; its blocks grow with the stream. */
  item: AssistantMessageItem;
  /** Running tool call items for the current step, keyed by itemId (rehydrated on session/subscribe). */
  runningTools: Map<string, ToolCallItem>;
  /** True while tool calls of the current step are executing; buffers context/plan events until all tool.results commit. */
  inToolBatch: boolean;
  /** Post-batch callbacks flushed immediately after the last `tool.result` of the current batch commits. */
  postBatchQueue: Array<() => void>;
  controller: AbortController;
  interruptReason?: "user" | "host_shutdown";
  /** Pending terminal commit when a save failed and needs a retry on interrupt/shutdown. */
  pendingSave?: (() => void) | undefined;
  /** Ensures `onTurnFinishing` runs at most once even if `save()` is retried. */
  finishingRan: boolean;
  /** Workspace root resolved for this turn. */
  cwd: string;
  projectId: ProjectId | null;
  ended: Promise<void>;
  settle: { resolve(): void; reject(error: unknown): void };
}

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function canonicalCallKey(name: string, args: JsonObject): string {
  return `${name}:${stableJson(args)}`;
}

function toolsEqual(a: readonly ModelToolDefinition[] | undefined, b: readonly ModelToolDefinition[]): boolean {
  if (a === undefined) return b.length === 0;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Creates the turn runner. Nothing runs yet. */
export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const { store, models, rpc, summaryOf, now } = options;
  const turns = new Map<SessionId, RunningTurn>();

  function resolveStepConfig(sessionId: SessionId, summary: SummaryState) {
    const model = models.getModel(summary.modelId);
    const provider = model === undefined ? undefined : models.getProvider(model.providerId);
    if (model === undefined || provider === undefined) {
      throw turnError(TurnErrorCode.modelUnavailable, "the session's model or its provider no longer exists", {
        sessionId,
        modelId: summary.modelId,
      });
    }
    const { supported, defaultProtocol } = models.resolveProtocols(provider.protocol, model);
    if (summary.protocol !== null && !supported.includes(summary.protocol)) {
      throw turnError(TurnErrorCode.protocolUnsupported, "the model does not have this wire protocol enabled", {
        sessionId,
        modelId: summary.modelId,
        protocol: summary.protocol,
      });
    }
    const effective = models.resolveEffectiveBaseUrl(provider, model, summary.protocol ?? defaultProtocol);
    const { reasoning } = summary;
    if (reasoning !== "off" && !model.reasoningLevels.includes(reasoning)) {
      throw turnError(TurnErrorCode.reasoningUnsupported, "the model does not have this reasoning level", {
        sessionId,
        modelId: summary.modelId,
        reasoning,
      });
    }
    return { model, provider, effective, reasoning };
  }

  function resolveWorkspaceDir(sessionId: SessionId, summary: SummaryState): { cwd: string; sokamiDataRoot: string } {
    const proj = options.project(summary);
    const dataRoot = options.dataDir?.() ?? "";
    if (proj !== null) {
      return { cwd: proj.path, sokamiDataRoot: dataRoot };
    }
    if (dataRoot !== "") {
      const scratch = join(dataRoot, "workspaces", sessionId);
      mkdirSync(scratch, { recursive: true });
      return { cwd: scratch, sokamiDataRoot: dataRoot };
    }
    return { cwd: process.cwd(), sokamiDataRoot: "" };
  }

  /**
   * Builds a frozen, compact digest of a referenced session:
   * - Skips injected `context.message` / `AGENTS.md` boilerplate so budget isn't wasted.
   * - Includes the latest completed compaction summary (when present) plus the NEWEST user/assistant exchanges
   *   within `SESSION_SNAPSHOT_BUDGET` characters so recent conclusions are never truncated away!
   */
  function buildFrozenSessionSnapshot(targetSessionId: SessionId): string | null {
    const targetSummary = store.summary(targetSessionId);
    if (targetSummary === undefined) return null;
    const targetEvents = store.events(targetSessionId);
    const boundarySeq = activeWindowBoundarySeq(targetEvents);
    const superseded = new Set<string>();
    let latestCompactionSummary = "";
    for (const evt of targetEvents) {
      if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
        superseded.add(evt.body.retryOf);
      } else if (evt.type === "compaction.completed" && evt.body.status === "completed") {
        latestCompactionSummary = evt.body.summary.trim();
      }
    }

    const title = targetSummary.title || targetSessionId;
    const header = `Referenced session "${title}" (${targetSessionId}) — frozen snapshot:`;
    const prefixChunks: string[] = [header];
    if (latestCompactionSummary !== "") {
      prefixChunks.push(`Compacted summary:\n${latestCompactionSummary.slice(0, 2500)}`);
    }

    const turnChunks: string[] = [];
    for (const evt of targetEvents) {
      if (evt.seq <= boundarySeq) continue;
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      if (evt.type === "user.message") {
        const text = evt.body.text.trim();
        if (text !== "") turnChunks.push(`User: ${text.slice(0, 1200)}`);
      } else if (evt.type === "assistant.message") {
        const text = evt.body.output.blocks
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text !== "") turnChunks.push(`Assistant: ${text.slice(0, 1500)}`);
      }
    }

    // Fill from newest to oldest so the most recent findings and conclusions survive the budget!
    let remaining = SESSION_SNAPSHOT_BUDGET - prefixChunks.reduce((sum, s) => sum + s.length + 2, 0);
    const keptNewest: string[] = [];
    let omittedOlder = false;
    for (let i = turnChunks.length - 1; i >= 0; i--) {
      const piece = turnChunks[i];
      if (piece === undefined) continue;
      if (piece.length + 2 <= remaining) {
        keptNewest.push(piece);
        remaining -= piece.length + 2;
      } else {
        omittedOlder = true;
        break;
      }
    }
    keptNewest.reverse();

    const chunks = [...prefixChunks];
    if (omittedOlder) chunks.push("[... earlier turns omitted ...]");
    chunks.push(...keptNewest);
    return chunks.join("\n\n");
  }

  function extractSessionMentions(text: string, currentSessionId: SessionId): string[] {
    const refIds = extractValidSessionMentionIds(text, currentSessionId);
    const snapshots: string[] = [];
    for (const refId of refIds) {
      const snap = buildFrozenSessionSnapshot(refId);
      if (snap !== null) snapshots.push(snap);
    }
    return snapshots;
  }

  /** Collects image resource IDs strictly within the current active context window (skipping superseded turns). */
  function collectImageResourceIds(
    events: readonly SessionEvent[],
    extraAttachments?: readonly UserAttachment[],
  ): ResourceId[] {
    const boundarySeq = activeWindowBoundarySeq(events);
    const superseded = new Set<string>();
    for (const evt of events) {
      if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
        superseded.add(evt.body.retryOf);
      }
    }
    const ids = new Set<ResourceId>();
    for (const evt of events) {
      if (evt.seq <= boundarySeq) continue;
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      if (evt.type === "user.message" && evt.body.attachments !== undefined) {
        for (const att of evt.body.attachments) {
          if (att.kind === "image") ids.add(att.resourceId);
        }
      }
    }
    if (extraAttachments !== undefined) {
      for (const att of extraAttachments) {
        if (att.kind === "image") ids.add(att.resourceId);
      }
    }
    return [...ids];
  }

  async function hydrateImageMap(
    imageIds: readonly ResourceId[],
    signal?: AbortSignal,
  ): Promise<Map<ResourceId, ModelImagePart>> {
    const resources = options.getResources?.();
    const imageParts = new Map<ResourceId, ModelImagePart>();
    if (resources !== undefined && imageIds.length > 0) {
      for (const id of imageIds) {
        if (signal?.aborted) break;
        try {
          const variant = await resources.ensureImageVariant(id, {
            maxDimension: MODEL_IMAGE_MAX_DIM,
            maxBytes: MODEL_IMAGE_MAX_BYTES,
          });
          if (signal?.aborted) break;
          imageParts.set(id, {
            type: "image",
            mimeType: variant.mimeType,
            data: Buffer.from(variant.buffer).toString("base64"),
          });
        } catch (error) {
          options.error("failed to hydrate image attachment", { resourceId: id, error });
        }
      }
    }
    return imageParts;
  }

  async function buildHydration(imageIds: readonly ResourceId[], signal?: AbortSignal): Promise<HistoryHydration> {
    const resources = options.getResources?.();
    const imageParts = await hydrateImageMap(imageIds, signal);
    return {
      ...(imageParts.size > 0 ? { imageParts } : {}),
      ...(resources !== undefined ? { resolveBlobPath: (id) => resources.getBlobPath(id) } : {}),
    };
  }

  function start(
    sessionId: SessionId,
    input: { text: string; attachments?: UserAttachment[]; delivery?: UserMessageDelivery } | { retryOf: TurnId },
  ): TurnId {
    const summary = store.requireSummary(sessionId);
    const retryOf = "retryOf" in input ? input.retryOf : undefined;
    if (retryOf !== undefined && !store.hasTurn(sessionId, retryOf)) {
      throw turnError(TurnErrorCode.notFound, "the session has no such turn", { sessionId, turnId: retryOf });
    }
    const current = turns.get(sessionId);
    if (current !== undefined) {
      throw turnError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        sessionId,
        turnId: current.turn.id,
      });
    }
    if (options.isCompacting?.(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }
    const lastTurnId = summary.lastTurn?.id ?? null;
    if (retryOf !== undefined && retryOf !== lastTurnId) {
      throw turnError(TurnErrorCode.notLast, "only the last turn can be retried", {
        sessionId,
        turnId: retryOf,
        lastTurnId,
      });
    }

    const { model, provider, effective, reasoning } = resolveStepConfig(sessionId, summary);
    const time = now();
    const events = store.events(sessionId);

    // Guard `retryOf`: reject turns that executed tools (irreversible side effects) or sit behind a compaction/clear boundary.
    if (retryOf !== undefined) {
      const boundarySeq = activeWindowBoundarySeq(events);
      let firstSeqOfTurn = Number.POSITIVE_INFINITY;
      for (const evt of events) {
        if (evt.turnId !== retryOf) continue;
        if (evt.seq < firstSeqOfTurn) firstSeqOfTurn = evt.seq;
        if (evt.type === "tool.call" || evt.type === "tool.result") {
          throw turnError(TurnErrorCode.notRetryable, "cannot retry a turn that executed tool calls", {
            sessionId,
            turnId: retryOf,
          });
        }
      }
      if (firstSeqOfTurn <= boundarySeq) {
        throw turnError(TurnErrorCode.notRetryable, "cannot retry a turn before a compaction or plan reset boundary", {
          sessionId,
          turnId: retryOf,
        });
      }
    }

    const text = "text" in input ? input.text : retriedText(sessionId, events, input.retryOf);
    const attachments = "text" in input ? input.attachments : retriedAttachments(sessionId, events, input.retryOf);
    const delivery = "text" in input ? input.delivery : undefined;

    // Non-vision guard: reject image attachments before writing any turn events if the model lacks image input!
    const hasInputImages = attachments?.some((a) => a.kind === "image") ?? false;
    if (hasInputImages && !model.input.includes("image")) {
      throw turnError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
        sessionId,
        modelId: model.id,
      });
    }

    const prompts = options.getPrompts?.();
    const toolService = options.getTools?.();
    const resources = options.getResources?.();
    // Attach any unattached resources (e.g. uploaded on the New Session screen) to this session for lifecycle GC.
    if (resources !== undefined && attachments !== undefined && attachments.length > 0) {
      resources.attachToSession(
        attachments.map((a) => a.resourceId),
        sessionId,
      );
    }

    const turnId = newId("trn", time);
    const userItemId = newId("itm", time);
    const permissionMode = options.getPermissionMode?.(sessionId);
    const step: StepSnapshot = {
      stepId: newId("stp", time),
      itemId: newId("itm", time),
      promptVersion: SYSTEM_PROMPT_VERSION,
      date: localDate(time),
      os: options.os(),
      project: options.project(summary),
      provider: { id: provider.id, name: provider.name, protocol: effective.protocol, baseUrl: effective.baseUrl },
      model: { id: model.id, modelId: model.modelId, name: model.name },
      reasoning,
      maxOutputTokens: model.maxOutputTokens,
      ...(permissionMode === undefined ? {} : { permissionMode }),
    };

    const toolOverrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const declaredTools = toolService?.listModelDefinitions(toolOverrides) ?? [];
    const prevDeclared = lastDeclaredTools(events);
    const needDeclare =
      prevDeclared === undefined ? declaredTools.length > 0 : !toolsEqual(prevDeclared, declaredTools);

    // Lock the system prompt on first step when `@sokami/host-prompts` is active so Prompt Cache stays stable.
    let lockedPrompt = latestSystemSnapshot(events)?.content;
    let initialSnapshot: { content: string; revision: string; source: "initial" } | undefined;
    if (lockedPrompt === undefined && prompts !== undefined) {
      const rendered = prompts.renderSystem(summary.projectId, {
        date: step.date,
        os: step.os,
        project: step.project,
        hasTools: declaredTools.length > 0,
      });
      lockedPrompt = rendered.content;
      initialSnapshot = { content: rendered.content, revision: rendered.revision, source: "initial" };
    }

    // Root-chain AGENTS.md / CLAUDE.md discovery on first step of an active window (once per path).
    let initialRulesBlock: string | undefined;
    if (prompts !== undefined && step.project !== null) {
      const loadedPaths = new Set(extractLoadedRulePaths(events));
      const rootFiles = prompts.discoverRootRules(step.project.path).filter((f) => !loadedPaths.has(f.path));
      if (rootFiles.length > 0) {
        initialRulesBlock = prompts.formatRules(rootFiles);
      }
    }

    // Freeze any `@session` mentions into immutable `context.message(source: "session-reference")` events.
    const sessionSnapshots = extractSessionMentions(text, sessionId);

    const written = store.write(sessionId, time, (append) => {
      if (initialSnapshot !== undefined) {
        append({ type: "system.snapshot", turnId: null, body: initialSnapshot });
      }
      if (initialRulesBlock !== undefined) {
        append({
          type: "context.message",
          turnId: null,
          body: { itemId: newId("itm", time), source: "project-rules", text: initialRulesBlock },
        });
      }
      const started = append({ type: "turn.started", turnId, body: retryOf === undefined ? {} : { retryOf } });
      for (const snap of sessionSnapshots) {
        append({
          type: "context.message",
          turnId,
          body: { itemId: newId("itm", time), source: "session-reference", text: snap },
        });
      }
      const user = append({
        type: "user.message",
        turnId,
        body: {
          itemId: userItemId,
          text,
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
          ...(delivery === undefined ? {} : { delivery }),
        },
      });
      if (needDeclare) {
        append({ type: "tools.declared", turnId, body: { tools: declaredTools } });
      }
      const stepEvt = append({ type: "step.started", turnId, body: step });
      return { started, user, step: stepEvt };
    });
    const saved = written.result;

    const turn = startedTurn(saved.started);
    const item = startedAssistantItem(saved.step);
    const controller = new AbortController();
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    ended.catch(() => {});
    const { cwd } = resolveWorkspaceDir(sessionId, summary);
    const entry: RunningTurn = {
      sessionId,
      turn,
      step,
      item: { ...item, blocks: [] },
      runningTools: new Map(),
      inToolBatch: false,
      postBatchQueue: [],
      controller,
      finishingRan: false,
      cwd,
      projectId: summary.projectId,
      ended,
      settle: { resolve, reject },
    };
    turns.set(sessionId, entry);
    options.onTurnStarted?.({ sessionId, turnId, cwd, projectId: summary.projectId });

    const topic = sessionTopic(sessionId);
    const userItem = userMessageItem(saved.user);
    rpc.notifyTopic(topic, "turn/started", { sessionId, seq: saved.started.seq, turn });
    rpc.notifyTopic(topic, "item/started", { sessionId, seq: saved.user.seq, turnId, item: userItem });
    rpc.notifyTopic(topic, "item/completed", { sessionId, seq: saved.user.seq, turnId, item: userItem });
    rpc.notifyTopic(topic, "item/started", { sessionId, seq: saved.step.seq, turnId, item });
    rpc.notify("session/updated", { session: summaryOf(written.summary) });

    const imageIds = model.input.includes("image") ? collectImageResourceIds(events, attachments) : [];
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;

    if (imageIds.length === 0 || resources === undefined) {
      // Fast synchronous start path (preserves exact sync timing for text-only turns).
      const syncHydration = resolveBlobPath === undefined ? undefined : { resolveBlobPath };
      const baseMessages = historyMessages(events, retryOf, syncHydration);
      const step1Messages = [
        ...baseMessages,
        ...(initialRulesBlock === undefined
          ? []
          : [{ role: "user" as const, text: formatSystemReminder("project-rules", initialRulesBlock) }]),
        ...sessionSnapshots.map((s) => ({
          role: "user" as const,
          text: formatSystemReminder("session-reference", s),
        })),
        {
          role: "user" as const,
          text: formatUserTextWithAttachments(text, attachments, resolveBlobPath),
        },
      ];
      const request = stepRequest(
        step,
        step1Messages,
        declaredTools.length > 0 ? declaredTools : undefined,
        lockedPrompt,
      );
      const firstStream = models.stream(request, controller.signal);
      void runLoop(entry, firstStream);
    } else {
      // Async image hydration path: freeze events at `saved.step.seq` and respect `controller.signal`.
      const stepSeq = saved.step.seq;
      const lazyStream: AsyncIterable<ModelStreamEvent> = (async function* () {
        const hydration = await buildHydration(imageIds, controller.signal);
        if (controller.signal.aborted) {
          yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
          return;
        }
        const frozenEvents = store.events(sessionId).filter((e) => e.seq <= stepSeq);
        const hydratedMessages = historyMessages(frozenEvents, retryOf, hydration);
        const request = stepRequest(
          step,
          hydratedMessages,
          declaredTools.length > 0 ? declaredTools : undefined,
          lockedPrompt,
        );
        yield* models.stream(request, controller.signal);
      })();
      void runLoop(entry, lazyStream);
    }
    return turnId;
  }

  /** Consumes one step's model stream to its terminal AssistantOutput (never throws). */
  async function consumeOneStep(
    entry: RunningTurn,
    stream: AsyncIterable<ModelStreamEvent>,
  ): Promise<{ output: AssistantOutput; completionStatus: "completed" | "interrupted" | "failed" }> {
    const { sessionId } = entry;
    const turnId = entry.turn.id;
    const topic = sessionTopic(sessionId);
    let output: AssistantOutput | undefined;
    let thrown: { error: unknown } | undefined;
    try {
      for await (const event of stream) {
        if (event.type === "start") continue;
        if (event.type === "end") {
          output = event.output;
          break;
        }
        fold(entry.item, event);
        rpc.notifyTopic(topic, "item/delta", { sessionId, turnId, itemId: entry.item.id, delta: event });
      }
    } catch (error) {
      thrown = { error };
    }
    const reason = entry.interruptReason;
    if (output === undefined) {
      options.error("model stream violated its contract", {
        sessionId,
        turnId,
        violation: thrown === undefined ? "no end event" : "threw",
        ...(thrown === undefined ? {} : { error: thrown.error }),
      });
      const broken = brokenEnd(entry);
      return { output: broken.output, completionStatus: broken.completion.status };
    }
    if (output.outcome === "interrupted") {
      if (reason === undefined) {
        options.error("model stream violated its contract", { sessionId, turnId, violation: "unrequested stop" });
        const broken = brokenEnd(entry);
        return { output: broken.output, completionStatus: broken.completion.status };
      }
      return { output, completionStatus: "interrupted" };
    }
    return { output, completionStatus: output.outcome === "failed" ? "failed" : "completed" };
  }

  /** Executes a batch of tool calls from one assistant step with shared-parallel / exclusive-barrier scheduling. */
  async function executeToolBatch(
    entry: RunningTurn,
    toolCalls: readonly ToolCallBlock[],
    repeatTracker: { lastKey: string; consecutive: number },
  ): Promise<void> {
    const toolService = options.getTools?.();
    const { sessionId, step } = entry;
    const turnId = entry.turn.id;
    const topic = sessionTopic(sessionId);
    const summary = store.requireSummary(sessionId);
    const model = models.getModel(summary.modelId);
    const modelSupportsImages = model?.input.includes("image") ?? false;
    const { cwd, sokamiDataRoot } = resolveWorkspaceDir(sessionId, summary);

    // Partition into ordered execution groups: consecutive `shared` calls run concurrently (bounded pool),
    // while `exclusive` (or unknown/malformed) calls run alone as full barriers.
    const groups: { parallel: boolean; calls: ToolCallBlock[] }[] = [];
    for (const call of toolCalls) {
      const def = toolService?.get(call.name);
      const isShared = call.argumentsError === undefined && def?.concurrency === "shared";
      const prev = groups.at(-1);
      if (isShared && prev?.parallel) {
        prev.calls.push(call);
      } else {
        groups.push({ parallel: isShared, calls: [call] });
      }
    }

    // Buffer all post-batch notices (nested AGENTS.md, repeat-tool reminders, mode changes, plan adoptions)
    // so NOTHING ever interleaves between `assistant(toolCall)` and all its `tool.result`s!
    const batchStartSeq = store.lastSeq(sessionId);
    const pendingNestedRulePaths: string[] = [];
    const pendingRepeatReminders: string[] = [];
    let workspaceMutated = false;

    const runSingleCall = async (
      call: ToolCallBlock,
    ): Promise<{
      callItem: ToolCallItem;
      result: ToolResult;
      durationMs: number;
    }> => {
      const callTime = now();
      const callItemId = newId("itm", callTime);
      const writtenCall = store.write(sessionId, callTime, (append) =>
        append({
          type: "tool.call",
          turnId,
          body: {
            itemId: callItemId,
            stepId: step.stepId,
            callId: call.id,
            toolName: call.name,
            arguments: call.arguments,
            cwd,
          },
        }),
      );
      const callItem = startedToolCallItem(writtenCall.result);
      entry.runningTools.set(callItem.id, callItem);
      rpc.notifyTopic(topic, "item/started", { sessionId, seq: writtenCall.result.seq, turnId, item: callItem });

      if (call.argumentsError !== undefined) {
        return {
          callItem,
          result: {
            content: [
              {
                type: "text",
                text: `Invalid JSON arguments for tool "${call.name}": ${call.argumentsError}. Please retry with valid JSON.`,
              },
            ],
            isError: true,
            outcome: "error",
          },
          durationMs: 0,
        };
      }

      if (toolService === undefined) {
        return {
          callItem,
          result: {
            content: [{ type: "text", text: `Tool "${call.name}" is unavailable: no tool service active.` }],
            isError: true,
            outcome: "error",
          },
          durationMs: 0,
        };
      }

      const startedPerf = performance.now();
      let pendingPreview = "";
      let pendingStream: "stdout" | "stderr" | "info" | undefined;
      let throttleTimer: NodeJS.Timeout | undefined;
      const flushDelta = (): void => {
        if (pendingPreview === "") return;
        const chunk = pendingPreview;
        const stream = pendingStream;
        pendingPreview = "";
        pendingStream = undefined;
        const nextPreview = `${callItem.outputPreview ?? ""}${chunk}`;
        callItem.outputPreview =
          nextPreview.length > MAX_TOOL_PREVIEW_CHARS
            ? nextPreview.slice(nextPreview.length - MAX_TOOL_PREVIEW_CHARS)
            : nextPreview;
        rpc.notifyTopic(topic, "item/delta", {
          sessionId,
          turnId,
          itemId: callItem.id,
          delta: { type: "tool.delta", ...(stream === undefined ? {} : { stream }), text: chunk },
        });
      };

      const execCtx: ToolExecutionContext = {
        sessionId,
        turnId,
        stepId: step.stepId,
        callId: call.id,
        cwd,
        workspaceRoot: cwd,
        sokamiDataRoot,
        modelSupportsImages,
        signal: entry.controller.signal,
        onDelta(delta) {
          if (delta.text === "") return;
          if (pendingPreview !== "" && delta.stream !== pendingStream) {
            clearTimeout(throttleTimer);
            throttleTimer = undefined;
            flushDelta();
          }
          pendingPreview += delta.text;
          pendingStream = delta.stream;
          if (throttleTimer === undefined) {
            throttleTimer = setTimeout(() => {
              throttleTimer = undefined;
              flushDelta();
            }, TOOL_DELTA_THROTTLE_MS);
          }
        },
      };

      const result = await toolService.execute(call.name, call.arguments, execCtx);
      clearTimeout(throttleTimer);
      flushDelta();
      const durationMs = Math.max(0, Math.round(performance.now() - startedPerf));
      return { callItem, result, durationMs };
    };

    const commitCallResult = (item: ToolCallItem, result: ToolResult, durationMs: number): void => {
      entry.runningTools.delete(item.id);
      const outcome = result.outcome ?? (result.isError ? "error" : "completed");
      const writtenResult = store.write(sessionId, now(), (append) =>
        append({
          type: "tool.result",
          turnId,
          body: {
            itemId: item.id,
            stepId: item.stepId,
            callId: item.callId,
            toolName: item.toolName,
            content: result.content,
            isError: result.isError,
            ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
            ...(result.resourceIds === undefined ? {} : { resourceIds: result.resourceIds }),
            ...(result.details === undefined ? {} : { details: result.details }),
            durationMs,
            outcome,
          },
        }),
      );
      const completed = completedToolCallItem(item, writtenResult.result);
      rpc.notifyTopic(topic, "item/completed", {
        sessionId,
        seq: writtenResult.result.seq,
        turnId,
        item: completed,
      });

      if (result.paths?.read !== undefined) pendingNestedRulePaths.push(...result.paths.read);
      if (result.paths?.modified !== undefined) {
        pendingNestedRulePaths.push(...result.paths.modified);
        if (result.paths.modified.length > 0) workspaceMutated = true;
      }
      if (!result.isError && (item.toolName === "shell" || item.toolName === "write" || item.toolName === "edit")) {
        workspaceMutated = true;
      }

      // Track consecutive identical calls to prevent silent infinite tool loops.
      const key = canonicalCallKey(item.toolName, item.arguments);
      if (key === repeatTracker.lastKey) {
        repeatTracker.consecutive += 1;
      } else {
        repeatTracker.lastKey = key;
        repeatTracker.consecutive = 1;
      }
      if (REPEAT_TOOL_THRESHOLDS.has(repeatTracker.consecutive)) {
        pendingRepeatReminders.push(
          `You have called "${item.toolName}" with identical arguments ${repeatTracker.consecutive} times in a row. Stop repeating the same call; change your approach or explain what is blocking progress to the user.`,
        );
      }
    };

    entry.inToolBatch = true;
    try {
      for (const group of groups) {
        if (entry.controller.signal.aborted) {
          // Still record `interrupted` tool results for remaining unstarted calls so history stays valid.
          for (const call of group.calls) {
            const t = now();
            const callItemId = newId("itm", t);
            const written = store.write(sessionId, t, (append) => {
              const c = append({
                type: "tool.call",
                turnId,
                body: {
                  itemId: callItemId,
                  stepId: step.stepId,
                  callId: call.id,
                  toolName: call.name,
                  arguments: call.arguments,
                  cwd,
                },
              });
              const r = append({
                type: "tool.result",
                turnId,
                body: {
                  itemId: callItemId,
                  stepId: step.stepId,
                  callId: call.id,
                  toolName: call.name,
                  content: [{ type: "text", text: "Skipped because the turn was stopped." }],
                  isError: true,
                  durationMs: 0,
                  outcome: "interrupted",
                },
              });
              return { c, r };
            });
            const item = startedToolCallItem(written.result.c);
            rpc.notifyTopic(topic, "item/started", { sessionId, seq: written.result.c.seq, turnId, item });
            rpc.notifyTopic(topic, "item/completed", {
              sessionId,
              seq: written.result.r.seq,
              turnId,
              item: completedToolCallItem(item, written.result.r),
            });
          }
          continue;
        }

        if (!group.parallel || group.calls.length === 1) {
          for (const call of group.calls) {
            const outcome = await runSingleCall(call);
            commitCallResult(outcome.callItem, outcome.result, outcome.durationMs);
          }
        } else {
          // Bounded rolling pool (up to MAX_CONCURRENT_SHARED_TOOLS) with strictly ordered commits.
          const results: ({ callItem: ToolCallItem; result: ToolResult; durationMs: number } | undefined)[] =
            Array.from({ length: group.calls.length }, () => undefined);
          let nextIdx = 0;
          const workers = Array.from(
            { length: Math.min(MAX_CONCURRENT_SHARED_TOOLS, group.calls.length) },
            async () => {
              while (true) {
                const idx = nextIdx;
                if (idx >= group.calls.length) return;
                nextIdx += 1;
                const call = group.calls[idx];
                if (call !== undefined) {
                  results[idx] = await runSingleCall(call);
                }
              }
            },
          );
          await Promise.all(workers);
          for (const outcome of results) {
            if (outcome !== undefined) {
              commitCallResult(outcome.callItem, outcome.result, outcome.durationMs);
            }
          }
        }
      }
    } finally {
      entry.inToolBatch = false;
    }

    // Flush deferred external context/plan events (plan.adopted -> permission.mode_changed -> permission-mode)
    // strictly AFTER every `tool.result` of this batch is committed!
    const queuedPostBatch = entry.postBatchQueue.splice(0);
    for (const fn of queuedPostBatch) {
      fn();
    }

    // If a `plan.adopted(clearContext: true)` just reset the context window, re-inject root AGENTS.md right after!
    const prompts = options.getPrompts?.();
    const proj = entry.step.project;
    if (prompts !== undefined && proj !== null) {
      const postEvents = store.events(sessionId);
      const clearedInBatch = postEvents.some(
        (e) => e.seq > batchStartSeq && e.type === "plan.adopted" && e.body.clearContext,
      );
      if (clearedInBatch) {
        const loaded = new Set(extractLoadedRulePaths(postEvents));
        const rootFiles = prompts.discoverRootRules(proj.path).filter((f) => !loaded.has(f.path));
        if (rootFiles.length > 0) {
          const t = now();
          store.write(sessionId, t, (append) =>
            append({
              type: "context.message",
              turnId: null,
              body: { itemId: newId("itm", t), source: "project-rules", text: prompts.formatRules(rootFiles) },
            }),
          );
        }
      }

      if (entry.interruptReason === undefined && pendingNestedRulePaths.length > 0) {
        const loaded = new Set(extractLoadedRulePaths(store.events(sessionId)));
        const nested = prompts.discoverNestedRules(proj.path, pendingNestedRulePaths, loaded);
        if (nested.length > 0) {
          const t = now();
          store.write(sessionId, t, (append) =>
            append({
              type: "context.message",
              turnId,
              body: { itemId: newId("itm", t), source: "project-rules", text: prompts.formatRules(nested) },
            }),
          );
        }
      }
    }

    if (entry.interruptReason === undefined && pendingRepeatReminders.length > 0) {
      const t = now();
      store.write(sessionId, t, (append) => {
        for (const reminder of pendingRepeatReminders) {
          append({
            type: "context.message",
            turnId,
            body: { itemId: newId("itm", t), source: "repeat-tool-reminder", text: reminder },
          });
        }
      });
    }

    if (workspaceMutated && summary.projectId !== null) {
      options.onWorkspaceMutated?.(summary.projectId);
    }
  }

  /** Atomically drains pending mid-turn Steer messages (with attachments & `@session` snapshots) into the active turn. */
  function drainSteerIntoTurn(entry: RunningTurn): boolean {
    const topic = sessionTopic(entry.sessionId);
    const turnId = entry.turn.id;
    const time = now();
    const drained = store.writeAndDrainSteer(entry.sessionId, time, (steers, append) => {
      const userEvents: EventOf<"user.message">[] = [];
      for (const msg of steers) {
        const snapshots = extractSessionMentions(msg.text, entry.sessionId);
        for (const snap of snapshots) {
          append({
            type: "context.message",
            turnId,
            body: { itemId: newId("itm", time), source: "session-reference", text: snap },
          });
        }
        userEvents.push(
          append({
            type: "user.message",
            turnId,
            body: {
              itemId: newId("itm", time),
              text: msg.text,
              ...(msg.attachments !== undefined && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
              delivery: "steer",
            },
          }),
        );
      }
      return userEvents;
    });
    if (drained === undefined) return false;

    const resources = options.getResources?.();
    if (resources !== undefined) {
      const attIds: ResourceId[] = [];
      for (const msg of drained.steers) {
        if (msg.attachments !== undefined) {
          for (const att of msg.attachments) attIds.push(att.resourceId);
        }
      }
      if (attIds.length > 0) resources.attachToSession(attIds, entry.sessionId);
    }

    for (const evt of drained.result) {
      const userItem = userMessageItem(evt);
      rpc.notifyTopic(topic, "item/started", { sessionId: entry.sessionId, seq: evt.seq, turnId, item: userItem });
      rpc.notifyTopic(topic, "item/completed", { sessionId: entry.sessionId, seq: evt.seq, turnId, item: userItem });
    }
    rpc.notify("session/queueUpdated", { sessionId: entry.sessionId, messages: store.listQueue(entry.sessionId) });
    return true;
  }

  /** Broadcasts lightweight dual-metric context usage when prompts or tools are active. */
  function emitContextUsageIfActive(sessionId: SessionId, summary: SummaryState): void {
    const prompts = options.getPrompts?.();
    const tools = options.getTools?.();
    if (prompts === undefined && tools === undefined) return;
    const model = models.getModel(summary.modelId);
    const contextWindow = model?.contextWindow ?? 128_000;
    const proj = options.project(summary);
    const overrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const currentTools = tools?.listModelDefinitions(overrides) ?? [];
    const resources = options.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const currentSystem =
      prompts !== undefined
        ? prompts.renderSystem(summary.projectId, {
            date: localDate(now()),
            os: options.os(),
            project: proj,
            hasTools: currentTools.length > 0,
          })
        : {
            content: renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            }),
            revision: null as string | null,
          };
    const inspection = inspectSessionContext({
      events: store.events(sessionId),
      contextWindow,
      currentSystemPrompt: currentSystem.content,
      currentSystemRevision: currentSystem.revision,
      currentTools,
      ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
    });
    rpc.notifyTopic(sessionTopic(sessionId), "session/contextUsage", { sessionId, usage: inspection.usage });
  }

  /** Runs auto-compaction (`threshold` or `overflow`) inside the active turn loop. */
  async function tryAutoCompact(entry: RunningTurn, trigger: "threshold" | "overflow"): Promise<boolean> {
    const cfg = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8, compactionModelId: null };
    if (!cfg.enabled) return false;
    const summary = store.requireSummary(entry.sessionId);
    const prompts = options.getPrompts?.();
    const tools = options.getTools?.();
    const resources = options.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const proj = options.project(summary);

    if (trigger === "threshold") {
      const model = models.getModel(summary.modelId);
      const contextWindow = model?.contextWindow ?? 128_000;
      const overrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
      const currentTools = tools?.listModelDefinitions(overrides) ?? [];
      const fallbackSys =
        prompts !== undefined
          ? prompts.renderSystem(summary.projectId, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
              hasTools: currentTools.length > 0,
            }).content
          : renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            });
      const inspection = inspectSessionContext({
        events: store.events(entry.sessionId),
        contextWindow,
        currentSystemPrompt: fallbackSys,
        currentSystemRevision: null,
        currentTools,
        ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
      });
      if (inspection.usage.ratio < cfg.threshold) return false;
    }

    try {
      const result = await runSessionCompaction(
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
                os: options.os(),
                project: proj,
                hasTools: (tools?.listModelDefinitions().length ?? 0) > 0,
              }).content;
            }
            return renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            });
          },
          getTools: () =>
            tools?.listModelDefinitions(prompts?.resolveToolDescriptionOverrides(summary.projectId)) ?? [],
          ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
          hydrateImages: (imageIds, signal) => hydrateImageMap(imageIds, signal),
        },
        {
          sessionId: entry.sessionId,
          trigger,
          compactionModelId: cfg.compactionModelId,
          signal: entry.controller.signal,
          activeTurnId: entry.turn.id,
        },
      );
      emitContextUsageIfActive(entry.sessionId, summary);
      return result.status === "completed";
    } catch (error) {
      options.error("auto-compaction failed", { sessionId: entry.sessionId, trigger, error });
      return false;
    }
  }

  /** Opens step N (N >= 2) inside an active turn and returns its model stream. */
  function beginNextStep(entry: RunningTurn): AsyncIterable<ModelStreamEvent> {
    const { sessionId } = entry;
    const turnId = entry.turn.id;
    const summary = store.requireSummary(sessionId);
    const { model, provider, effective, reasoning } = resolveStepConfig(sessionId, summary);
    const time = now();
    const events = store.events(sessionId);
    const permissionMode = options.getPermissionMode?.(sessionId);
    const step: StepSnapshot = {
      stepId: newId("stp", time),
      itemId: newId("itm", time),
      promptVersion: SYSTEM_PROMPT_VERSION,
      date: localDate(time),
      os: options.os(),
      project: options.project(summary),
      provider: { id: provider.id, name: provider.name, protocol: effective.protocol, baseUrl: effective.baseUrl },
      model: { id: model.id, modelId: model.modelId, name: model.name },
      reasoning,
      maxOutputTokens: model.maxOutputTokens,
      ...(permissionMode === undefined ? {} : { permissionMode }),
    };
    const prompts = options.getPrompts?.();
    const toolService = options.getTools?.();
    const declaredTools =
      toolService?.listModelDefinitions(prompts?.resolveToolDescriptionOverrides(summary.projectId)) ?? [];
    const prevDeclared = lastDeclaredTools(events);
    const needDeclare =
      prevDeclared === undefined ? declaredTools.length > 0 : !toolsEqual(prevDeclared, declaredTools);
    const lockedPrompt = latestSystemSnapshot(events)?.content;
    const resources = options.getResources?.();
    const imageIds = model.input.includes("image") ? collectImageResourceIds(events) : [];
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;

    const written = store.write(sessionId, time, (append) => {
      if (needDeclare) append({ type: "tools.declared", turnId, body: { tools: declaredTools } });
      return append({ type: "step.started", turnId, body: step });
    });
    const item = startedAssistantItem(written.result);
    entry.step = step;
    entry.item = { ...item, blocks: [] };
    rpc.notifyTopic(sessionTopic(sessionId), "item/started", {
      sessionId,
      seq: written.result.seq,
      turnId,
      item,
    });

    if (imageIds.length === 0 || resources === undefined) {
      const syncHydration = resolveBlobPath === undefined ? undefined : { resolveBlobPath };
      const request = stepRequest(
        step,
        historyMessages(events, undefined, syncHydration),
        declaredTools.length > 0 ? declaredTools : undefined,
        lockedPrompt,
      );
      return models.stream(request, entry.controller.signal);
    }

    return (async function* () {
      const hydration = await buildHydration(imageIds, entry.controller.signal);
      if (entry.controller.signal.aborted) {
        yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
        return;
      }
      const request = stepRequest(
        step,
        historyMessages(events, undefined, hydration),
        declaredTools.length > 0 ? declaredTools : undefined,
        lockedPrompt,
      );
      yield* models.stream(request, entry.controller.signal);
    })();
  }

  /** Finalizes the turn atomically, awaiting `onTurnFinishing`, emitting notifications, and draining next `queue`. */
  async function finishTurn(
    entry: RunningTurn,
    finalAssistant: AssistantOutput | undefined,
    completion: EventOf<"turn.completed">["body"],
  ): Promise<void> {
    const { sessionId } = entry;
    const turnId = entry.turn.id;

    if (!entry.finishingRan && options.onTurnFinishing !== undefined) {
      entry.finishingRan = true;
      try {
        await options.onTurnFinishing({
          sessionId,
          turnId,
          cwd: entry.cwd,
          projectId: entry.projectId,
          status: completion.status,
        });
      } catch (error) {
        options.error("turn finishing hook failed", { sessionId, turnId, error });
      }
    }

    commitTurnEnd(entry, finalAssistant, completion);
  }

  function commitTurnEnd(
    entry: RunningTurn,
    finalAssistant: AssistantOutput | undefined,
    completion: EventOf<"turn.completed">["body"],
  ): void {
    const { sessionId, step } = entry;
    const turnId = entry.turn.id;
    const save = () =>
      store.write(sessionId, now(), (append) => ({
        message:
          finalAssistant === undefined
            ? undefined
            : append({
                type: "assistant.message",
                turnId,
                body: { itemId: step.itemId, stepId: step.stepId, output: finalAssistant },
              }),
        completed: append({ type: "turn.completed", turnId, body: completion }),
      }));

    let written: ReturnType<typeof save>;
    try {
      written = save();
    } catch (error) {
      options.error("turn end not saved", { sessionId, turnId, error });
      entry.pendingSave = () => commitTurnEnd(entry, finalAssistant, completion);
      entry.settle.reject(error);
      throw error;
    }

    entry.pendingSave = undefined;
    turns.delete(sessionId);
    const { message, completed } = written.result;
    const topic = sessionTopic(sessionId);
    if (message !== undefined) {
      const item = completedAssistantItem(entry.item, message);
      rpc.notifyTopic(topic, "item/completed", { sessionId, seq: message.seq, turnId, item });
    }
    const turn = completedTurn(entry.turn, completed);
    rpc.notifyTopic(topic, "turn/completed", { sessionId, seq: completed.seq, turn });
    rpc.notify("session/updated", { session: summaryOf(written.summary) });
    emitContextUsageIfActive(sessionId, written.summary);
    entry.settle.resolve();

    if (turn.status === "completed") {
      options.onCompleted(sessionId, step);
      // Auto-drain next `queue` message ONLY after a clean, un-interrupted completion.
      // Peek first and delete ONLY AFTER `start()` succeeds so failed validation never loses the queued message!
      if (entry.interruptReason === undefined) {
        const nextQueued = store.peekNextQueued(sessionId);
        if (nextQueued !== undefined) {
          try {
            start(sessionId, {
              text: nextQueued.text,
              ...(nextQueued.attachments === undefined ? {} : { attachments: nextQueued.attachments }),
              delivery: "queue",
            });
            store.removeQueuedMessageIfExists(sessionId, nextQueued.id);
            rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
          } catch (error) {
            options.error("failed to start queued turn", { sessionId, error });
          }
        }
      }
    }
  }

  // Main multi-step loop for one turn. Never rejects; top-level try/catch/finally prevents stuck turns.
  async function runLoop(entry: RunningTurn, initialStream: AsyncIterable<ModelStreamEvent>): Promise<void> {
    const repeatTracker = { lastKey: "", consecutive: 0 };
    let currentStream: AsyncIterable<ModelStreamEvent> | undefined = initialStream;
    let overflowCompacted = false;

    try {
      while (true) {
        const { output, completionStatus } = await consumeOneStep(entry, currentStream);
        currentStream = undefined;

        // Emergency 1x auto-compaction on `model.context_overflow`: persist failed step, compact, and retry seamlessly!
        if (
          output.outcome === "failed" &&
          output.error?.code === "model.context_overflow" &&
          !overflowCompacted &&
          entry.interruptReason === undefined
        ) {
          overflowCompacted = true;
          const writtenFail = store.write(entry.sessionId, now(), (append) =>
            append({
              type: "assistant.message",
              turnId: entry.turn.id,
              body: { itemId: entry.step.itemId, stepId: entry.step.stepId, output },
            }),
          );
          rpc.notifyTopic(sessionTopic(entry.sessionId), "item/completed", {
            sessionId: entry.sessionId,
            seq: writtenFail.result.seq,
            turnId: entry.turn.id,
            item: completedAssistantItem(entry.item, writtenFail.result),
          });
          const compacted = await tryAutoCompact(entry, "overflow");
          if (entry.interruptReason !== undefined) {
            try {
              await finishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            } catch {
              // Recorded in finishTurn.
            }
            return;
          }
          if (compacted) {
            try {
              currentStream = beginNextStep(entry);
              continue;
            } catch (error) {
              options.error("failed to resume step after overflow compaction", {
                sessionId: entry.sessionId,
                turnId: entry.turn.id,
                error,
              });
            }
          }
          try {
            await finishTurn(entry, undefined, { status: "failed" });
          } catch {
            // Recorded in finishTurn.
          }
          return;
        }

        const toolCalls = output.blocks.filter((block): block is ToolCallBlock => block.type === "toolCall");

        // Non-completed outcomes (`failed`, `interrupted`, or `truncated`) or interrupt requested: NEVER execute tool calls.
        if (output.outcome !== "completed" || entry.interruptReason !== undefined) {
          let finalOutput = output;
          let completion: EventOf<"turn.completed">["body"];
          if (entry.interruptReason !== undefined && output.outcome === "completed" && toolCalls.length > 0) {
            // User/shutdown interrupted right as a tool-call step finished: never replay unexecuted tool calls!
            const { replay: _replay, ...rest } = output;
            finalOutput = { ...rest, outcome: "interrupted" };
            completion = { status: "interrupted", interruptReason: entry.interruptReason };
          } else if (
            (completionStatus === "interrupted" || output.outcome === "interrupted") &&
            entry.interruptReason !== undefined
          ) {
            completion = { status: "interrupted", interruptReason: entry.interruptReason };
          } else {
            completion = { status: completionStatus === "failed" ? "failed" : "completed" };
          }
          try {
            await finishTurn(entry, finalOutput, completion);
          } catch {
            // Recorded in finishTurn; retried on stop/shutdown.
          }
          return;
        }

        if (toolCalls.length === 0) {
          // Check if mid-turn Steer arrived while the model generated its final response.
          const hasSteer = store.listQueue(entry.sessionId, "steer").length > 0;
          if (!hasSteer) {
            try {
              await finishTurn(entry, output, { status: "completed" });
            } catch {
              // Recorded in finishTurn.
            }
            return;
          }
          // Persist this step's assistant message, run threshold compaction BEFORE injecting Steer so Steer isn't compacted away!
          const writtenMsg = store.write(entry.sessionId, now(), (append) =>
            append({
              type: "assistant.message",
              turnId: entry.turn.id,
              body: { itemId: entry.step.itemId, stepId: entry.step.stepId, output },
            }),
          );
          rpc.notifyTopic(sessionTopic(entry.sessionId), "item/completed", {
            sessionId: entry.sessionId,
            seq: writtenMsg.result.seq,
            turnId: entry.turn.id,
            item: completedAssistantItem(entry.item, writtenMsg.result),
          });
        } else {
          // Persist assistant message containing tool calls before running the tool batch.
          const writtenMsg = store.write(entry.sessionId, now(), (append) =>
            append({
              type: "assistant.message",
              turnId: entry.turn.id,
              body: { itemId: entry.step.itemId, stepId: entry.step.stepId, output },
            }),
          );
          rpc.notifyTopic(sessionTopic(entry.sessionId), "item/completed", {
            sessionId: entry.sessionId,
            seq: writtenMsg.result.seq,
            turnId: entry.turn.id,
            item: completedAssistantItem(entry.item, writtenMsg.result),
          });
          emitContextUsageIfActive(entry.sessionId, writtenMsg.summary);

          await executeToolBatch(entry, toolCalls, repeatTracker);

          if (entry.interruptReason !== undefined) {
            try {
              await finishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            } catch {
              // Recorded in finishTurn.
            }
            return;
          }
        }

        // Proactive auto-compaction check BEFORE draining mid-turn Steer so fresh Steer instructions stay verbatim!
        await tryAutoCompact(entry, "threshold");

        if (entry.interruptReason !== undefined) {
          try {
            await finishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
          } catch {
            // Recorded in finishTurn.
          }
          return;
        }

        // Drain any Steer messages that arrived during step/tool/compaction before calling the model again.
        drainSteerIntoTurn(entry);

        // Start the next model step in the loop.
        try {
          currentStream = beginNextStep(entry);
        } catch (error) {
          options.error("failed to start next agent step", {
            sessionId: entry.sessionId,
            turnId: entry.turn.id,
            error,
          });
          try {
            await finishTurn(entry, undefined, { status: "failed" });
          } catch {
            // Recorded in finishTurn.
          }
          return;
        }
      }
    } catch (error) {
      options.error("unexpected turn loop failure", { sessionId: entry.sessionId, turnId: entry.turn.id, error });
      if (turns.get(entry.sessionId) === entry && entry.pendingSave === undefined) {
        try {
          await finishTurn(entry, undefined, { status: "failed" });
        } catch {
          // Recorded in finishTurn (sets pendingSave).
        }
      }
    } finally {
      entry.inToolBatch = false;
      entry.postBatchQueue.length = 0;
      if (turns.get(entry.sessionId) === entry && entry.pendingSave === undefined) {
        turns.delete(entry.sessionId);
        entry.settle.resolve();
      }
    }
  }

  async function end(entry: RunningTurn, reason: "user" | "host_shutdown"): Promise<void> {
    if (entry.pendingSave !== undefined) {
      entry.pendingSave();
      return;
    }
    if (entry.interruptReason === undefined) {
      entry.interruptReason = reason;
      entry.controller.abort();
    }
    await entry.ended;
  }

  return {
    start,
    async interrupt(sessionId, turnId) {
      store.requireSummary(sessionId);
      const entry = turns.get(sessionId);
      if (entry === undefined || entry.turn.id !== turnId) {
        throw store.hasTurn(sessionId, turnId)
          ? turnError(TurnErrorCode.notRunning, "the turn has ended", { sessionId, turnId })
          : turnError(TurnErrorCode.notFound, "the session has no such turn", { sessionId, turnId });
      }
      await end(entry, "user");
    },
    async stop(sessionId) {
      const entry = turns.get(sessionId);
      if (entry !== undefined) await end(entry, "user");
    },
    has: (sessionId) => turns.has(sessionId),
    isInToolBatch: (sessionId) => turns.get(sessionId)?.inToolBatch ?? false,
    enqueuePostBatch(sessionId, fn) {
      const entry = turns.get(sessionId);
      if (entry === undefined || !entry.inToolBatch) return false;
      entry.postBatchQueue.push(fn);
      return true;
    },
    running(sessionId) {
      const entry = turns.get(sessionId);
      if (entry === undefined) return undefined;
      const item = structuredClone(entry.item);
      const tools = [...entry.runningTools.values()].map((tool) => structuredClone(tool));
      return { turnId: entry.turn.id, item, items: [item, ...tools] };
    },
    async shutdown() {
      const waiting: Promise<void>[] = [];
      for (const entry of [...turns.values()]) {
        waiting.push(end(entry, "host_shutdown").catch(() => {}));
      }
      await Promise.all(waiting);
    },
  };
}

function turnError(code: TurnErrorCode, message: string, details: Record<string, string | null>): SokamiError {
  return new SokamiError(code, message, { details });
}

function retriedText(sessionId: SessionId, events: readonly SessionEvent[], turnId: TurnId): string {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.text;
  }
  throw new Error(`Session ${sessionId}: turn ${turnId} has no user message`);
}

function retriedAttachments(
  _sessionId: SessionId,
  events: readonly SessionEvent[],
  turnId: TurnId,
): UserAttachment[] | undefined {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.attachments;
  }
  return undefined;
}

function fold(item: AssistantMessageItem, event: ItemDelta): void {
  if (event.type === "tool.delta") return;
  if (event.type === "retrying") {
    item.retrying = {
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      delayMs: event.delayMs,
      retryAt: event.retryAt,
      errorCode: event.errorCode,
    };
    return;
  }
  delete item.retrying;
  if (event.type === "block.end") {
    item.blocks[event.index] = event.block;
    return;
  }
  if (event.type === "toolcall.start") {
    item.blocks[event.index] = { type: "toolCall", id: event.id, name: event.name, arguments: {} };
    return;
  }
  if (event.type === "toolcall.delta") {
    return;
  }
  const type = event.type === "text.delta" ? "text" : "thinking";
  const current = item.blocks[event.index];
  const prevText = current !== undefined && current.type === type ? current.text : "";
  item.blocks[event.index] = { type, text: prevText + event.text };
}

function brokenEnd(entry: RunningTurn): { output: AssistantOutput; completion: EventOf<"turn.completed">["body"] } {
  const blocks = structuredClone(entry.item.blocks);
  const reason = entry.interruptReason;
  if (reason !== undefined) {
    return {
      output: { blocks, outcome: "interrupted" },
      completion: { status: "interrupted", interruptReason: reason },
    };
  }
  return {
    output: {
      blocks,
      outcome: "failed",
      error: { code: "model.unknown", message: "Model stream violated its contract" },
    },
    completion: { status: "failed" },
  };
}
