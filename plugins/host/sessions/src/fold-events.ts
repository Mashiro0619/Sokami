// Folds session events into the two things read from them: the summary row and the turns with their items.

import { assertNever, type ModelId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { EventOf, SessionEvent } from "./events.ts";
import type {
  AssistantMessageItem,
  InterruptReason,
  Item,
  SessionContent,
  Turn,
  TurnStatus,
  UserMessageItem,
} from "./protocol.ts";
import { defaultTitle } from "./title.ts";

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
    };
  }
  if (summary === undefined) {
    throw new Error(`Session ${sessionId}: event at seq ${event.seq} comes before session.created`);
  }
  switch (event.type) {
    case "session.renamed":
      return { ...summary, title: event.body.title };
    case "session.model_changed":
      return {
        ...summary,
        modelId: event.body.modelId,
        protocol: event.body.protocol ?? null,
        reasoning: event.body.reasoning,
      };
    case "session.forked":
      // What came before was copied: the session itself begins here.
      return { ...summary, createdAt: event.createdAt, lastActivityAt: event.createdAt };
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
    case "title.requested":
    case "step.started":
    case "assistant.message":
      return summary;
    default:
      return assertNever(event);
  }
}

/** The summary all of a session's events add up to. */
export function foldSummary(sessionId: SessionId, events: readonly SessionEvent[]): SummaryState {
  let summary: SummaryState | undefined;
  for (const event of events) summary = applyToSummary(summary, sessionId, event);
  if (summary === undefined) throw new Error(`Session ${sessionId}: no events`);
  return summary;
}

/** The turn a `turn.started` event opens. */
export function startedTurn(event: EventOf<"turn.started">): Turn {
  const { retryOf } = event.body;
  return {
    id: event.turnId,
    status: "running",
    ...(retryOf === undefined ? {} : { retryOf }),
    startedAt: event.createdAt,
  };
}

/** `turn` as its `turn.completed` event leaves it. */
export function completedTurn(turn: Turn, event: EventOf<"turn.completed">): Turn {
  const { status, interruptReason } = event.body;
  return {
    ...turn,
    status,
    ...(interruptReason === undefined ? {} : { interruptReason }),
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
  const { blocks, outcome, error, usage } = event.body.output;
  const { retrying: _retrying, ...rest } = item;
  return {
    ...rest,
    completedAt: event.createdAt,
    blocks,
    outcome,
    ...(error === undefined ? {} : { error }),
    ...(usage === undefined ? {} : { usage }),
  };
}

/**
 * The turns and items of a session. With `afterSeq`, only the turns that have an event after it and the turns
 * still running; each of them with all its items.
 */
export function foldContent(sessionId: SessionId, events: readonly SessionEvent[], afterSeq?: number): SessionContent {
  interface Entry {
    turn: Turn;
    items: Item[];
    lastSeq: number;
  }
  const entries: Entry[] = [];
  const byTurn = new Map<TurnId, Entry>();
  let forkedFrom: SessionContent["forkedFrom"];
  const entryOf = (event: SessionEvent & { turnId: TurnId }): Entry => {
    const entry = byTurn.get(event.turnId);
    if (entry === undefined) {
      throw new Error(`Session ${sessionId}: event at seq ${event.seq} belongs to a turn that never started`);
    }
    entry.lastSeq = event.seq;
    return entry;
  };
  for (const event of events) {
    switch (event.type) {
      case "turn.started": {
        const entry: Entry = { turn: startedTurn(event), items: [], lastSeq: event.seq };
        entries.push(entry);
        byTurn.set(event.turnId, entry);
        break;
      }
      case "user.message":
        entryOf(event).items.push(userMessageItem(event));
        break;
      case "step.started":
        entryOf(event).items.push(startedAssistantItem(event));
        break;
      case "assistant.message": {
        const { items } = entryOf(event);
        const index = items.findIndex((item) => item.id === event.body.itemId);
        const item = items[index];
        if (item === undefined || item.type !== "assistantMessage") {
          throw new Error(`Session ${sessionId}: assistant message at seq ${event.seq} has no step`);
        }
        items[index] = completedAssistantItem(item, event);
        break;
      }
      case "turn.completed": {
        const entry = entryOf(event);
        entry.turn = completedTurn(entry.turn, event);
        break;
      }
      case "session.forked":
        forkedFrom = { ...event.body.from, inheritedTurns: entries.length };
        break;
      case "session.created":
      case "session.renamed":
      case "session.model_changed":
      case "title.requested":
        break;
      default:
        assertNever(event);
    }
  }
  const kept =
    afterSeq === undefined
      ? entries
      : entries.filter((entry) => entry.lastSeq > afterSeq || entry.turn.status === "running");
  return {
    seq: events.at(-1)?.seq ?? 0,
    turns: kept.map(({ turn, items }) => ({ turn, items })),
    ...(forkedFrom === undefined ? {} : { forkedFrom }),
  };
}
