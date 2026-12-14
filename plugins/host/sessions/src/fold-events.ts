// Folds session events into the two things read from them: the summary row and the turns with their items.

import { assertNever, type ItemId, type ModelId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { EventOf, OutlineEvent, SessionEvent } from "./events.ts";
import type {
  AssistantMessageItem,
  CompactionEntry,
  ExecutorActivityItem,
  ExecutorMessageItem,
  InterruptReason,
  Item,
  PlanProposalItem,
  SessionContent,
  SessionExecutorRef,
  SessionMarker,
  SessionTodoItem,
  SessionTodoState,
  SessionWorktreeInfo,
  ToolCallItem,
  Turn,
  TurnStatus,
  UserMessageItem,
} from "./protocol.ts";
import { foldSessionStats, hasSessionStatsActivity } from "./stats.ts";
import { defaultTitle } from "./title.ts";

const SESSION_METADATA_EVENT_TYPES = new Set<SessionEvent["type"]>([
  "session.created",
  "session.executor_changed",
  "session.meta_updated",
  "session.model_changed",
  "permission.mode_changed",
  "system.snapshot",
  "session.forked",
]);

function preservedAcrossRewind(event: OutlineEvent): boolean {
  if (SESSION_METADATA_EVENT_TYPES.has(event.type)) return true;
  // Preserve explicit user renames across rewind, while letting auto-generated titles & `title.requested` reset when turn 1 is edited.
  return event.type === "session.renamed" && event.body.source === "user";
}

/**
 * Projects an append-only session event log onto its active timeline after applying any `session.rewound` events:
 * - Conversation events (turns, items, compactions, plan adoptions, context messages) with `seq > keepThroughSeq`
 *   preceding a `session.rewound` are excised from the active branch.
 * - Session-level metadata/config events are preserved in order so session title, model, permission mode, system
 *   snapshot, and fork lineage stay intact across in-place edits.
 */
export function projectActiveEvents<T extends OutlineEvent>(events: readonly T[]): T[] {
  let hasRewind = false;
  for (const event of events) {
    if (event.type === "session.rewound") {
      hasRewind = true;
      break;
    }
  }
  if (!hasRewind) return [...events];

  const active: T[] = [];
  for (const event of events) {
    if (event.type === "session.rewound") {
      const keep = event.body.keepThroughSeq;
      let writeIdx = 0;
      for (let i = 0; i < active.length; i += 1) {
        const prev = active[i];
        if (prev !== undefined && (prev.seq <= keep || preservedAcrossRewind(prev))) {
          active[writeIdx] = prev;
          writeIdx += 1;
        }
      }
      active.length = writeIdx;
    } else {
      active.push(event);
    }
  }
  return active;
}

/** Collects all `TurnId`s superseded by a later `turn.started` with `retryOf`, plus an optional pending `retryOf`. */
export function collectSupersededTurns(events: readonly SessionEvent[], extra?: TurnId): Set<TurnId> {
  const superseded = new Set<TurnId>();
  if (extra !== undefined) superseded.add(extra);
  for (const event of events) {
    if (event.type === "turn.started" && event.body.retryOf !== undefined) {
      superseded.add(event.body.retryOf);
    }
  }
  return superseded;
}

/** The RPC notification topic for one session's live event stream. */
export function sessionTopic(sessionId: SessionId): string {
  return `session:${sessionId}`;
}

/** What `sessions_summary` holds of a session. The project is the recorded one, not resolved. */
export interface SummaryState {
  sessionId: SessionId;
  projectId: ProjectId | null;
  title: string;
  modelId: ModelId;
  protocol: ModelProtocol | null;
  reasoning: ReasoningLevel;
  createdAt: number;
  lastActivityAt: number;
  lastTurn: { id: TurnId; status: TurnStatus; interruptReason?: InterruptReason } | null;
  parentSessionId: SessionId | null;
  kind: "root" | "subagent";
  agentRole: string | null;
  delegationDepth: number;
  worktree: SessionWorktreeInfo | null;
  archivedAt: number | null;
  pinned: boolean;
  tags: string[];
  executor: SessionExecutorRef | null;
}

/** The summary after `event`. `summary` is `undefined` only before `session.created`. */
export function applyToSummary(
  summary: SummaryState | undefined,
  sessionId: SessionId,
  event: SessionEvent,
): SummaryState {
  if (event.type === "session.created") {
    if (summary !== undefined) throw new Error(`Session ${sessionId}: second session.created at seq ${event.seq}`);
    return {
      sessionId,
      projectId: event.body.projectId,
      title: "",
      modelId: event.body.modelId,
      protocol: event.body.protocol ?? null,
      reasoning: event.body.reasoning,
      createdAt: event.createdAt,
      lastActivityAt: event.createdAt,
      lastTurn: null,
      parentSessionId: event.body.parentSessionId ?? null,
      kind: event.body.kind ?? "root",
      agentRole: event.body.agentRole ?? null,
      delegationDepth: event.body.delegationDepth ?? 0,
      worktree: event.body.worktree ?? null,
      archivedAt: null,
      pinned: false,
      tags: [],
      executor: event.body.executor ?? null,
    };
  }
  if (summary === undefined) {
    throw new Error(`Session ${sessionId}: event at seq ${event.seq} comes before session.created`);
  }
  switch (event.type) {
    case "session.executor_changed":
      return { ...summary, executor: event.body.executor };
    case "session.renamed":
      return { ...summary, title: event.body.title };
    case "session.meta_updated":
      return {
        ...summary,
        ...(event.body.archivedAt !== undefined ? { archivedAt: event.body.archivedAt } : {}),
        ...(event.body.pinned !== undefined ? { pinned: event.body.pinned } : {}),
        ...(event.body.tags !== undefined ? { tags: [...event.body.tags] } : {}),
        ...(event.body.worktree !== undefined ? { worktree: event.body.worktree } : {}),
      };
    case "session.model_changed":
      return {
        ...summary,
        modelId: event.body.modelId,
        protocol: event.body.protocol ?? null,
        reasoning: event.body.reasoning,
      };
    case "session.forked":
      // What came before was copied: the forked session begins as an independent active root session here.
      return {
        ...summary,
        createdAt: event.createdAt,
        lastActivityAt: event.createdAt,
        kind: "root",
        parentSessionId: null,
        agentRole: null,
        delegationDepth: 0,
        worktree: null,
        archivedAt: null,
        pinned: false,
      };
    case "turn.started":
      return { ...summary, lastActivityAt: event.createdAt, lastTurn: { id: event.turnId, status: "running" } };
    case "user.message":
      // An empty title means no message and no rename so far: neither of the two ever sets an empty one.
      return summary.title === "" ? { ...summary, title: defaultTitle(event.body.text) } : summary;
    case "turn.completed": {
      const { status, interruptReason } = event.body;
      return {
        ...summary,
        lastTurn: { id: event.turnId, status, ...(interruptReason === undefined ? {} : { interruptReason }) },
      };
    }
    case "session.rewound":
    case "session.auxiliary_usage":
    case "title.requested":
    case "context.message":
    case "tools.declared":
    case "step.started":
    case "assistant.message":
    case "tool.call":
    case "tool.result":
    case "permission.mode_changed":
    case "approval.requested":
    case "approval.resolved":
    case "clarification.requested":
    case "clarification.resolved":
    case "plan.proposed":
    case "plan.resolved":
    case "plan.adopted":
    case "system.snapshot":
    case "compaction.requested":
    case "compaction.completed":
    case "executor.input":
    case "executor.message_started":
    case "executor.message":
    case "executor.activity_started":
    case "executor.activity_ended":
      return summary;
    default:
      return assertNever(event);
  }
}

/** The summary all active (un-rewound) events of a session add up to. */
export function foldSummary(sessionId: SessionId, events: readonly SessionEvent[]): SummaryState {
  let summary: SummaryState | undefined;
  for (const event of projectActiveEvents(events)) summary = applyToSummary(summary, sessionId, event);
  if (summary === undefined) throw new Error(`Session ${sessionId}: no events`);
  return summary;
}

/** The turn a `turn.started` event opens. */
export function startedTurn(event: EventOf<"turn.started">): Turn {
  const { retryOf, executor } = event.body;
  return {
    id: event.turnId,
    status: "running",
    ...(retryOf === undefined ? {} : { retryOf }),
    ...(executor === undefined ? {} : { executor }),
    startedAt: event.createdAt,
  };
}

/** `turn` as its `turn.completed` event leaves it. */
export function completedTurn(turn: Turn, event: EventOf<"turn.completed">): Turn {
  const { status, interruptReason, error } = event.body;
  return {
    ...turn,
    status,
    ...(interruptReason === undefined ? {} : { interruptReason }),
    ...(error === undefined ? {} : { error }),
    completedAt: event.createdAt,
  };
}

/** The item of a `user.message` event. It is complete from the start. */
export function userMessageItem(event: EventOf<"user.message">): UserMessageItem {
  return {
    type: "userMessage",
    id: event.body.itemId,
    startedAt: event.createdAt,
    completedAt: event.createdAt,
    text: event.body.text,
    ...(event.body.attachments !== undefined && event.body.attachments.length > 0
      ? { attachments: event.body.attachments }
      : {}),
    ...(event.body.delivery === undefined ? {} : { delivery: event.body.delivery }),
    ...(event.body.missingResourceIds && { missingResourceIds: event.body.missingResourceIds }),
  };
}

/** The assistant message a `step.started` event announces: the request it comes from, and no content yet. */
export function startedAssistantItem(event: EventOf<"step.started">): AssistantMessageItem {
  const { provider, model } = event.body;
  return {
    type: "assistantMessage",
    id: event.body.itemId,
    stepId: event.body.stepId,
    startedAt: event.createdAt,
    request: {
      provider: { id: provider.id, name: provider.name, baseUrl: provider.baseUrl },
      model: { id: model.id, modelId: model.modelId, name: model.name },
      reasoning: event.body.reasoning,
    },
    blocks: [],
  };
}

/** `item` with the output its `assistant.message` event saved. `replay` and `rawFinishReason` stay behind. */
export function completedAssistantItem(
  item: AssistantMessageItem,
  event: EventOf<"assistant.message">,
): AssistantMessageItem {
  const { blocks, outcome, error, usage, timing } = event.body.output;
  const { cacheBreak } = event.body;
  const { retrying: _retrying, ...rest } = item;
  return {
    ...rest,
    completedAt: event.createdAt,
    blocks,
    outcome,
    ...(error === undefined ? {} : { error }),
    ...(usage === undefined ? {} : { usage }),
    ...(timing === undefined ? {} : { timing }),
    ...(cacheBreak === undefined ? {} : { cacheBreak }),
  };
}

/** The running tool call item announced by `tool.call`. */
export function startedToolCallItem(event: EventOf<"tool.call">): ToolCallItem {
  return {
    type: "toolCall",
    id: event.body.itemId,
    stepId: event.body.stepId,
    callId: event.body.callId,
    toolName: event.body.toolName,
    arguments: event.body.arguments,
    cwd: event.body.cwd,
    status: "running",
    startedAt: event.createdAt,
  };
}

/** `item` completed with its `tool.result` event. */
export function completedToolCallItem(item: ToolCallItem, event: EventOf<"tool.result">): ToolCallItem {
  const { outputPreview: _preview, ...rest } = item;
  return {
    ...rest,
    status: event.body.outcome,
    completedAt: event.createdAt,
    content: event.body.content,
    isError: event.body.isError,
    durationMs: event.body.durationMs,
    ...(event.body.truncated === undefined ? {} : { truncated: event.body.truncated }),
    ...(event.body.resourceIds === undefined ? {} : { resourceIds: event.body.resourceIds }),
    ...(event.body.outputRef && { outputResourceId: event.body.outputRef.resourceId }),
    ...(event.body.missingResourceIds && { missingResourceIds: event.body.missingResourceIds }),
    ...(event.body.details === undefined ? {} : { details: event.body.details }),
  };
}

/** Options for folding session content and timeline markers. */
export interface FoldContentOptions {
  /** Optional live lookup for model display names on legacy events that predate `modelName` snapshots. */
  resolveModelName?: (modelId: ModelId) => string | undefined;
}

function sameMarkerAnchor(a: SessionMarker, b: SessionMarker): boolean {
  return a.turnId === b.turnId && a.afterItemId === b.afterItemId && (a.afterFork === true) === (b.afterFork === true);
}

function isNoopMarker(marker: SessionMarker): boolean {
  if (marker.kind === "permissionMode") {
    return marker.previousMode === marker.mode;
  }
  return (
    marker.previousModelId === marker.modelId &&
    marker.previousProtocol === marker.protocol &&
    marker.previousReasoning === marker.reasoning
  );
}

function pushCoalescedMarker(markers: SessionMarker[], incoming: SessionMarker, barrierSeq: number): void {
  for (let i = markers.length - 1; i >= 0; i--) {
    const existing = markers[i];
    if (existing === undefined) continue;
    if (existing.seq <= barrierSeq || !sameMarkerAnchor(existing, incoming)) break;
    if (existing.kind !== incoming.kind) continue;

    const merged: SessionMarker =
      existing.kind === "model" && incoming.kind === "model"
        ? {
            ...incoming,
            previousModelId: existing.previousModelId,
            previousModelName: existing.previousModelName,
            previousProtocol: existing.previousProtocol,
            previousReasoning: existing.previousReasoning,
          }
        : existing.kind === "permissionMode" && incoming.kind === "permissionMode"
          ? {
              ...incoming,
              previousMode: existing.previousMode,
            }
          : incoming;

    markers.splice(i, 1);
    if (!isNoopMarker(merged)) {
      markers.push(merged);
    }
    return;
  }
  if (!isNoopMarker(incoming)) {
    markers.push(incoming);
  }
}

/**
 * Extracts coalesced timeline switch markers (`session.model_changed` and `permission.mode_changed`) from `events`:
 * - Switches before the first turn never produce a floating marker.
 * - Mid-turn switches anchor to the last item started before the switch; if the turn finishes with no further items
 *   after the switch, the trailing marker normalizes to the turn boundary (`afterItemId: null`) so it renders after
 *   the turn footer and coalesces with any subsequent idle switches.
 * - Consecutive switches of the same kind at the same anchor (without crossing a fork or compaction) coalesce into
 *   one net change, and net no-ops (e.g. A -> B -> A) disappear cleanly.
 */
export function foldMarkers(
  events: readonly OutlineEvent[],
  resolveModelName?: (modelId: ModelId) => string | undefined,
): SessionMarker[] {
  if (!events.some((e) => e.type === "session.model_changed" || e.type === "permission.mode_changed")) return [];
  const activeEvents = projectActiveEvents(events);
  // Pre-pass: gather recorded model display names from step snapshots and model-change snapshots so even legacy
  // events without `modelName` render human-readable names when the model was used anywhere in the session.
  const knownModelNames = new Map<ModelId, string>();
  for (const event of activeEvents) {
    if (event.type === "step.started") {
      knownModelNames.set(event.body.model.id, event.body.model.name);
    } else if ((event.type === "session.created" || event.type === "session.model_changed") && event.body.modelName) {
      knownModelNames.set(event.body.modelId, event.body.modelName);
    }
  }
  const nameOf = (modelId: ModelId, explicit?: string): string =>
    explicit ?? knownModelNames.get(modelId) ?? resolveModelName?.(modelId) ?? modelId;

  const markers: SessionMarker[] = [];
  let currentModelId: ModelId | undefined;
  let currentModelName = "";
  let currentProtocol: ModelProtocol | null = null;
  let currentReasoning: ReasoningLevel = "off";

  let activeTurnId: TurnId | null = null;
  let lastTurnId: TurnId | null = null;
  let activeTurnLastItemId: ItemId | null = null;
  let lastForkSeq = 0;
  let lastCompactionSeq = 0;
  let hasTurnAfterFork = false;

  // Pre-compute the set of metadata event seqs (`session.model_changed` / `permission.mode_changed`) that occurred
  // inside a rewound turn segment before `session.rewound` excised that turn, so `foldMarkers` still tracks the net
  // current model/mode accurately while normalizing rewound switches cleanly to the surviving turn boundary.
  const rewoundMetadataSeqs = new Set<number>();
  {
    const seenMeta: number[] = [];
    for (const event of events) {
      if (event.type === "session.model_changed" || event.type === "permission.mode_changed") {
        seenMeta.push(event.seq);
      } else if (event.type === "session.rewound") {
        const keep = event.body.keepThroughSeq;
        for (const s of seenMeta) {
          if (s > keep) rewoundMetadataSeqs.add(s);
        }
      }
    }
  }

  for (const event of activeEvents) {
    switch (event.type) {
      case "session.created":
        currentModelId = event.body.modelId;
        currentModelName = nameOf(event.body.modelId, event.body.modelName);
        currentProtocol = event.body.protocol ?? null;
        currentReasoning = event.body.reasoning;
        break;
      case "turn.started":
        activeTurnId = event.turnId;
        lastTurnId = event.turnId;
        activeTurnLastItemId = null;
        hasTurnAfterFork = true;
        break;
      case "user.message":
      case "step.started":
      case "tool.call":
      case "plan.proposed":
      case "executor.message_started":
      case "executor.activity_started":
        if (event.turnId === activeTurnId) {
          activeTurnLastItemId = event.body.itemId;
        }
        break;
      case "turn.completed":
        if (event.turnId === activeTurnId) {
          // Any switch that happened after the last item of this turn had no subsequent step/tool inside the turn;
          // normalize it to the turn boundary so it displays below the turn footer and coalesces with idle switches.
          for (let i = markers.length - 1; i >= 0; i--) {
            const m = markers[i];
            if (m === undefined || m.turnId !== activeTurnId) break;
            if (m.afterItemId !== null && m.afterItemId === activeTurnLastItemId) {
              markers[i] = { ...m, afterItemId: null };
            }
          }
          activeTurnId = null;
          activeTurnLastItemId = null;
        }
        break;
      case "session.forked":
        // Only the latest fork is represented by `forkedFrom`; clear `afterFork` from markers of any earlier fork.
        for (let i = 0; i < markers.length; i++) {
          const prev = markers[i];
          if (prev?.afterFork === true) {
            const { afterFork: _dropped, ...rest } = prev;
            markers[i] = rest;
          }
        }
        lastForkSeq = event.seq;
        hasTurnAfterFork = false;
        break;
      case "compaction.requested":
      case "compaction.completed":
        lastCompactionSeq = event.seq;
        break;
      case "session.model_changed": {
        const previousModelId = currentModelId;
        const previousModelName = currentModelName;
        const previousProtocol = currentProtocol;
        const previousReasoning = currentReasoning;
        const nextModelId = event.body.modelId;
        const nextModelName = nameOf(nextModelId, event.body.modelName);
        const nextProtocol = event.body.protocol ?? null;
        const nextReasoning = event.body.reasoning;

        currentModelId = nextModelId;
        currentModelName = nextModelName;
        currentProtocol = nextProtocol;
        currentReasoning = nextReasoning;

        const turnId = activeTurnId ?? lastTurnId;
        if (turnId === null || previousModelId === undefined) break;

        const isRewoundMeta = rewoundMetadataSeqs.has(event.seq);
        const afterFork = (activeTurnId === null || isRewoundMeta) && lastForkSeq > 0 && !hasTurnAfterFork;
        const barrierSeq = Math.max(lastForkSeq, lastCompactionSeq);
        pushCoalescedMarker(
          markers,
          {
            kind: "model",
            seq: event.seq,
            createdAt: event.createdAt,
            turnId,
            afterItemId: activeTurnId !== null && !isRewoundMeta ? activeTurnLastItemId : null,
            ...(afterFork ? { afterFork: true as const } : {}),
            modelId: nextModelId,
            modelName: nextModelName,
            protocol: nextProtocol,
            reasoning: nextReasoning,
            previousModelId,
            previousModelName,
            previousProtocol,
            previousReasoning,
          },
          barrierSeq,
        );
        break;
      }
      case "permission.mode_changed": {
        const turnId = activeTurnId ?? lastTurnId;
        if (turnId === null) break;
        const isRewoundMeta = rewoundMetadataSeqs.has(event.seq);
        const afterFork = (activeTurnId === null || isRewoundMeta) && lastForkSeq > 0 && !hasTurnAfterFork;
        const barrierSeq = Math.max(lastForkSeq, lastCompactionSeq);
        pushCoalescedMarker(
          markers,
          {
            kind: "permissionMode",
            seq: event.seq,
            createdAt: event.createdAt,
            turnId,
            afterItemId: activeTurnId !== null && !isRewoundMeta ? activeTurnLastItemId : null,
            ...(afterFork ? { afterFork: true as const } : {}),
            previousMode: event.body.previousMode,
            mode: event.body.mode,
          },
          barrierSeq,
        );
        break;
      }
      case "session.rewound":
      case "session.renamed":
      case "session.meta_updated":
      case "session.auxiliary_usage":
      case "title.requested":
      case "context.message":
      case "tools.declared":
      case "assistant.message":
      case "tool.result":
      case "approval.requested":
      case "approval.resolved":
      case "clarification.requested":
      case "clarification.resolved":
      case "plan.resolved":
      case "plan.adopted":
      case "system.snapshot":
      case "session.executor_changed":
      case "executor.input":
      case "executor.message":
      case "executor.activity_ended":
        break;
      default:
        assertNever(event);
    }
  }
  return markers;
}

/**
 * The turns and items of a session. With `afterSeq`, only the turns that have an event after it and the turns
 * still running; each of them with all its items.
 */
export function foldContent(
  sessionId: SessionId,
  events: readonly SessionEvent[],
  afterSeq?: number,
  options?: FoldContentOptions,
  outline?: {
    measurements: readonly OutlineEvent[];
    tasks: readonly SessionEvent[];
    stats: ReturnType<typeof foldSessionStats>;
  },
): SessionContent {
  interface Entry {
    turn: Turn;
    items: Item[];
    positions: Map<string, number>;
    lastSeq: number;
  }
  const entries: Entry[] = [];
  const byTurn = new Map<TurnId, Entry>();
  const compactions: CompactionEntry[] = [];
  const compactionById = new Map<string, CompactionEntry>();
  let forkedFrom: SessionContent["forkedFrom"];
  let hasTurnAfterFork = false;
  const activeEvents = projectActiveEvents(events);
  const entryOf = (event: SessionEvent & { turnId: TurnId }): Entry => {
    const entry = byTurn.get(event.turnId);
    if (entry === undefined) {
      throw new Error(`Session ${sessionId}: event at seq ${event.seq} belongs to a turn that never started`);
    }
    entry.lastSeq = event.seq;
    return entry;
  };
  const appendItem = (entry: Entry, item: Item) => {
    entry.positions.set(item.id, entry.items.length);
    entry.items.push(item);
  };
  for (const event of activeEvents) {
    switch (event.type) {
      case "turn.started": {
        const entry: Entry = { turn: startedTurn(event), items: [], positions: new Map(), lastSeq: event.seq };
        entries.push(entry);
        byTurn.set(event.turnId, entry);
        hasTurnAfterFork = true;
        break;
      }
      case "user.message":
        appendItem(entryOf(event), userMessageItem(event));
        break;
      case "step.started":
        appendItem(entryOf(event), startedAssistantItem(event));
        break;
      case "assistant.message": {
        const entry = entryOf(event);
        const { items } = entry;
        const index = entry.positions.get(event.body.itemId) ?? -1;
        const item = items[index];
        if (item === undefined || item.type !== "assistantMessage") {
          throw new Error(`Session ${sessionId}: assistant message at seq ${event.seq} has no step`);
        }
        items[index] = completedAssistantItem(item, event);
        break;
      }
      case "tool.call":
        appendItem(entryOf(event), startedToolCallItem(event));
        break;
      case "tool.result": {
        const entry = entryOf(event);
        const { items } = entry;
        const index = entry.positions.get(event.body.itemId) ?? -1;
        const item = items[index];
        if (item === undefined || item.type !== "toolCall") {
          throw new Error(`Session ${sessionId}: tool result at seq ${event.seq} has no tool.call`);
        }
        items[index] = completedToolCallItem(item, event);
        break;
      }
      case "plan.proposed": {
        const proposal: PlanProposalItem = {
          type: "planProposal",
          id: event.body.itemId,
          planId: event.body.planId,
          title: event.body.title,
          markdown: event.body.markdown,
          resourceId: event.body.resourceId,
          ...(event.body.missingResourceIds && { missingResourceIds: event.body.missingResourceIds }),
          status: "pending",
          startedAt: event.createdAt,
        };
        appendItem(entryOf(event), proposal);
        break;
      }
      case "plan.resolved": {
        const entry = entryOf(event);
        const { items } = entry;
        const index = entry.positions.get(event.body.itemId) ?? -1;
        const item = items[index];
        if (item === undefined || item.type !== "planProposal") {
          throw new Error(`Session ${sessionId}: plan.resolved at seq ${event.seq} has no plan.proposed`);
        }
        items[index] = {
          ...item,
          status: event.body.status,
          ...(event.body.feedback === undefined ? {} : { feedback: event.body.feedback }),
          completedAt: event.createdAt,
        };
        break;
      }
      case "turn.completed": {
        const entry = entryOf(event);
        entry.turn = completedTurn(entry.turn, event);
        break;
      }
      case "session.forked":
        for (let i = 0; i < compactions.length; i++) {
          const prev = compactions[i];
          if (prev?.afterFork === true) {
            const { afterFork: _dropped, ...rest } = prev;
            compactions[i] = rest;
            compactionById.set(rest.id, rest);
          }
        }
        forkedFrom = { ...event.body.from, inheritedTurns: entries.length };
        hasTurnAfterFork = false;
        break;
      case "compaction.requested": {
        const afterTurnId = entries.at(-1)?.turn.id ?? null;
        const afterFork = forkedFrom !== undefined && !hasTurnAfterFork;
        const rec: CompactionEntry = {
          id: event.body.itemId,
          afterTurnId,
          ...(afterFork ? { afterFork: true as const } : {}),
          afterSeq: event.seq,
          firstKeptSeq: event.body.firstKeptSeq,
          status: "running",
          trigger: event.body.trigger,
          mode: event.body.mode,
          summary: "",
          readFiles: [],
          modifiedFiles: [],
          createdAt: event.createdAt,
        };
        compactions.push(rec);
        compactionById.set(rec.id, rec);
        break;
      }
      case "compaction.completed": {
        const existing = compactionById.get(event.body.itemId);
        const afterFork = existing?.afterFork === true || (forkedFrom !== undefined && !hasTurnAfterFork);
        const updated: CompactionEntry = {
          id: event.body.itemId,
          afterTurnId: existing?.afterTurnId ?? entries.at(-1)?.turn.id ?? null,
          ...(afterFork ? { afterFork: true as const } : {}),
          afterSeq: event.seq,
          firstKeptSeq: event.body.firstKeptSeq,
          status: event.body.status,
          trigger: existing?.trigger ?? "manual",
          mode: existing?.mode ?? "prefix_replay",
          summary: event.body.summary,
          readFiles: event.body.readFiles,
          modifiedFiles: event.body.modifiedFiles,
          ...(event.body.tokensBefore === undefined ? {} : { tokensBefore: event.body.tokensBefore }),
          ...(event.body.tokensAfter === undefined ? {} : { tokensAfter: event.body.tokensAfter }),
          ...(event.body.error === undefined ? {} : { error: event.body.error }),
          createdAt: existing?.createdAt ?? event.createdAt,
          completedAt: event.createdAt,
        };
        if (existing !== undefined) {
          const idx = compactions.indexOf(existing);
          if (idx !== -1) compactions[idx] = updated;
        } else {
          compactions.push(updated);
        }
        compactionById.set(updated.id, updated);
        break;
      }
      case "executor.message_started": {
        const msg: ExecutorMessageItem = {
          type: "executorMessage",
          id: event.body.itemId,
          executor: event.body.executor,
          startedAt: event.createdAt,
          text: "",
          ...(event.body.handoffSummary === undefined ? {} : { handoffSummary: event.body.handoffSummary }),
        };
        appendItem(entryOf(event), msg);
        break;
      }
      case "executor.message": {
        const entry = entryOf(event);
        const { items } = entry;
        const index = entry.positions.get(event.body.itemId) ?? -1;
        const existing = items[index];
        const completed: ExecutorMessageItem = {
          type: "executorMessage",
          id: event.body.itemId,
          executor: event.body.executor,
          startedAt: existing?.startedAt ?? event.createdAt,
          completedAt: event.createdAt,
          text: event.body.text,
          ...(event.body.thinking === undefined ? {} : { thinking: event.body.thinking }),
          ...(event.body.handoffSummary !== undefined
            ? { handoffSummary: event.body.handoffSummary }
            : existing?.type === "executorMessage" && existing.handoffSummary !== undefined
              ? { handoffSummary: existing.handoffSummary }
              : {}),
          outcome: event.body.outcome,
          ...(event.body.error === undefined ? {} : { error: event.body.error }),
          ...(event.body.usage === undefined ? {} : { usage: event.body.usage }),
        };
        if (index !== -1) items[index] = completed;
        else appendItem(entry, completed);
        break;
      }
      case "executor.activity_started": {
        const act: ExecutorActivityItem = {
          type: "executorActivity",
          id: event.body.itemId,
          activityId: event.body.activityId,
          executor: event.body.executor,
          kind: event.body.kind,
          title: event.body.title,
          status: "running",
          ...(event.body.detail === undefined ? {} : { detail: event.body.detail }),
          startedAt: event.createdAt,
        };
        appendItem(entryOf(event), act);
        break;
      }
      case "executor.activity_ended": {
        const entry = entryOf(event);
        const { items } = entry;
        const index = entry.positions.get(event.body.itemId) ?? -1;
        const existing = items[index];
        if (existing === undefined || existing.type !== "executorActivity") {
          throw new Error(`No executor.activity_started for executor.activity_ended at seq ${event.seq}`);
        }
        items[index] = {
          ...existing,
          status: event.body.status,
          ...(event.body.title === undefined ? {} : { title: event.body.title }),
          ...(event.body.detail === undefined ? {} : { detail: event.body.detail }),
          ...(event.body.output === undefined ? {} : { output: event.body.output }),
          ...(event.body.diffs === undefined ? {} : { diffs: event.body.diffs }),
          completedAt: event.createdAt,
          durationMs: event.body.durationMs,
        };
        break;
      }
      case "session.created":
      case "session.executor_changed":
      case "executor.input":
      case "session.rewound":
      case "session.renamed":
      case "session.meta_updated":
      case "session.model_changed":
      case "session.auxiliary_usage":
      case "title.requested":
      case "context.message":
      case "tools.declared":
      case "permission.mode_changed":
      case "approval.requested":
      case "approval.resolved":
      case "clarification.requested":
      case "clarification.resolved":
      case "plan.adopted":
      case "system.snapshot":
        break;
      default:
        assertNever(event);
    }
  }
  const kept =
    afterSeq === undefined
      ? entries
      : entries.filter((entry) => entry.lastSeq > afterSeq || entry.turn.status === "running");
  const markers = foldMarkers(outline?.measurements ?? events, options?.resolveModelName);
  const stats = outline?.stats ?? foldSessionStats(events);
  const todos = foldSessionTodos(outline?.tasks ?? events);
  return {
    seq: events.at(-1)?.seq ?? 0,
    turns: kept.map(({ turn, items }) => ({ turn, items })),
    ...(compactions.length > 0 ? { compactions } : {}),
    ...(markers.length > 0 ? { markers } : {}),
    ...(hasSessionStatsActivity(stats) ? { stats } : {}),
    ...(todos === undefined ? {} : { todos }),
    ...(forkedFrom === undefined ? {} : { forkedFrom }),
  };
}

function extractTodoItemsFromDetails(details: unknown): {
  readonly todos: SessionTodoItem[];
  readonly explanation?: string;
} | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return null;
  const obj = details as Record<string, unknown>;
  if (!Array.isArray(obj.todos)) return null;
  const todos: SessionTodoItem[] = [];
  for (const raw of obj.todos) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    if (typeof item.content !== "string") return null;
    const content = item.content.trim();
    if (content === "") return null;
    const status = item.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return null;
    todos.push({ content, status });
  }
  const explanation =
    typeof obj.explanation === "string" && obj.explanation.trim() !== "" ? obj.explanation.trim() : undefined;
  return { todos, ...(explanation === undefined ? {} : { explanation }) };
}

/**
 * Pure projection of the active in-session `todo_write` checklist across the un-rewound event stream.
 * - Skips superseded retry turns and failed/denied/interrupted `todo_write` calls.
 * - Clears when `todo_write` commits an empty list `[]`, when `plan.adopted` clears context, or when a new
 *   non-retry turn starts after every previous item was already `completed`.
 * - Preserves unfinished checklists across turns so multi-turn tasks never lose remaining steps.
 */
export function foldSessionTodos(
  events: readonly SessionEvent[],
  initial?: SessionTodoState,
): SessionTodoState | undefined {
  const active = projectActiveEvents(events);
  const superseded = collectSupersededTurns(active);
  let state: SessionTodoState | undefined = initial;

  for (const event of active) {
    if (event.type === "plan.adopted" && event.body.clearContext) {
      state = undefined;
      continue;
    }
    if (event.type === "turn.started") {
      if (superseded.has(event.turnId)) continue;
      if (
        event.body.retryOf === undefined &&
        state !== undefined &&
        state.todos.every((item) => item.status === "completed")
      ) {
        state = undefined;
      }
      continue;
    }
    if (
      event.type === "tool.result" &&
      event.body.toolName === "todo_write" &&
      event.body.outcome === "completed" &&
      !event.body.isError &&
      !superseded.has(event.turnId)
    ) {
      const parsed = extractTodoItemsFromDetails(event.body.details);
      if (parsed === null) continue;
      if (parsed.todos.length === 0) {
        state = undefined;
      } else {
        state = {
          todos: parsed.todos,
          ...(parsed.explanation === undefined ? {} : { explanation: parsed.explanation }),
          updatedAt: event.createdAt,
          turnId: event.turnId,
          callId: event.body.callId,
        };
      }
    }
  }
  return state;
}
