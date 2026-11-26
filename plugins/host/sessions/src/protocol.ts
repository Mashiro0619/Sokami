// The Host plugin's contract with the GUI: summaries, turns, items, the thirteen methods and seven notifications.
// Types and constants only.

import type { ItemId, ModelId, ModelProviderId, ProjectId, SessionId, StepId, TurnId } from "@sokami/contracts";
import type {
  AssistantBlock,
  AssistantOutcome,
  ModelError,
  ModelProtocol,
  ModelStreamEvent,
  ModelUsage,
  ReasoningLevel,
} from "@sokami/host-models/protocol";

/** How a turn ended, or that it has not. */
export type TurnStatus = "running" | "completed" | "interrupted" | "failed";

/** Why a turn was cut short. */
export type InterruptReason = "user" | "host_shutdown" | "host_restarted";

/** The work one user input led to. */
export interface Turn {
  id: TurnId;
  status: TurnStatus;
  /** Always there with `interrupted`, never otherwise. */
  interruptReason?: InterruptReason;
  /** The turn this one retries. A turn something else retries is superseded. */
  retryOf?: TurnId;
  startedAt: number;
  /** Missing while the turn runs. */
  completedAt?: number;
}

export interface UserMessageItem {
  type: "userMessage";
  id: ItemId;
  startedAt: number;
  completedAt: number;
  text: string;
}

export interface AssistantMessageItem {
  type: "assistantMessage";
  id: ItemId;
  stepId: StepId;
  startedAt: number;
  /** Missing while the message is being generated. */
  completedAt?: number;
  /** What of the request's snapshot the interface shows; the names are those of that moment. */
  request: {
    provider: { id: ModelProviderId; name: string; baseUrl: string };
    model: { id: ModelId; modelId: string; name: string };
    reasoning: ReasoningLevel;
  };
  /** While generating: what has arrived so far. */
  blocks: AssistantBlock[];
  /** Present only while an automatic transient retry countdown is waiting before the next attempt. */
  retrying?: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    retryAt: number;
    errorCode: ModelError["code"];
  };
  /** There once the generation ended. */
  outcome?: AssistantOutcome;
  /** There with `failed`. */
  error?: ModelError;
  usage?: ModelUsage;
}

/** What the conversation shows and the model context is made of. The union grows in later versions. */
export type Item = UserMessageItem | AssistantMessageItem;

/** The part of a session the sidebar and the title bar show. */
export interface SessionSummary {
  id: SessionId;
  /** The registered project of the session; `null` without one and when it was removed. */
  projectId: ProjectId | null;
  /** The session's project once it was removed: its ID, and the name and path it had then; `null` otherwise. */
  removedProject: { id: ProjectId; name: string; path: string } | null;
  /** Empty: no message yet and never renamed. */
  title: string;
  modelId: ModelId;
  /** Selected wire protocol for multi-protocol models, or `null` to use the model's default protocol. */
  protocol: ModelProtocol | null;
  reasoning: ReasoningLevel;
  /** When the session was created; for a fork, when it was forked. */
  createdAt: number;
  /** When the last turn started; `createdAt` when none has started since the session was created or forked. */
  lastActivityAt: number;
  lastTurn: { id: TurnId; status: TurnStatus; interruptReason?: InterruptReason } | null;
}

/**
 * Where a fork cuts its source at a turn: `after` keeps everything up to the end of that turn, `before` keeps
 * what came before the turn's message was first sent.
 */
export type ForkCut = "after" | "before";

/** The content of a session as `session/subscribe` returns it. */
export interface SessionContent {
  /** The `seq` of the session's last event: what the content corresponds to. */
  seq: number;
  /** In the order the turns started; each with all its items. */
  turns: { turn: Turn; items: Item[] }[];
  /**
   * There for a forked session: the session and the turn it was forked at, and how many of its turns, counted
   * from the first, were copied from there. The source may be gone by now.
   */
  forkedFrom?: { sessionId: SessionId; turnId: TurnId; cut: ForkCut; inheritedTurns: number };
}

/** A place a draft belongs to: a session, or the "new session" place of a project or of no project. */
export type DraftTarget = { kind: "session"; sessionId: SessionId } | { kind: "new"; projectId: ProjectId | null };

/** What `item/delta` carries: stream events of the model layer forwarded while generating. */
export type ItemDelta = Extract<ModelStreamEvent, { type: "text.delta" | "thinking.delta" | "block.end" | "retrying" }>;

declare module "@sokami/contracts" {
  interface Methods {
    "session/list": { params: Record<string, never>; result: { sessions: SessionSummary[] } };
    "session/create": {
      params: {
        projectId: ProjectId | null;
        modelId: ModelId;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
      };
      result: { session: SessionSummary };
    };
    "session/rename": { params: { sessionId: SessionId; title: string }; result: { session: SessionSummary } };
    "session/setModel": {
      params: { sessionId: SessionId; modelId: ModelId; protocol?: ModelProtocol | null; reasoning: ReasoningLevel };
      result: { session: SessionSummary };
    };
    "session/fork": {
      params: { sessionId: SessionId; turnId: TurnId; cut: ForkCut };
      result: { session: SessionSummary };
    };
    "session/delete": { params: { sessionId: SessionId }; result: Record<string, never> };
    "session/subscribe": { params: { sessionId: SessionId; afterSeq?: number }; result: SessionContent };
    "session/unsubscribe": { params: { sessionId: SessionId }; result: Record<string, never> };
    "turn/start": { params: { sessionId: SessionId; input: { text: string } }; result: { turnId: TurnId } };
    "turn/interrupt": { params: { sessionId: SessionId; turnId: TurnId }; result: Record<string, never> };
    "turn/retry": { params: { sessionId: SessionId; turnId: TurnId }; result: { turnId: TurnId } };
    "draft/get": { params: { target: DraftTarget }; result: { text: string } };
    "draft/set": { params: { target: DraftTarget; text: string }; result: Record<string, never> };
  }
  interface Notifications {
    /** A summary was created or changed: insert or replace by `session.id`. Goes to every connection. */
    "session/updated": { session: SessionSummary };
    "session/removed": { sessionId: SessionId };
    /** The five below go to the connections subscribed to the session. `seq` is that of the event they stand for. */
    "turn/started": { sessionId: SessionId; seq: number; turn: Turn };
    "item/started": { sessionId: SessionId; seq: number; turnId: TurnId; item: Item };
    /** Not saved anywhere: `item/completed` carries the whole item. */
    "item/delta": { sessionId: SessionId; turnId: TurnId; itemId: ItemId; delta: ItemDelta };
    "item/completed": { sessionId: SessionId; seq: number; turnId: TurnId; item: Item };
    "turn/completed": { sessionId: SessionId; seq: number; turn: Turn };
  }
}

/** `code` values of the `SokamiError` about a session. */
export const SessionErrorCode = {
  notFound: "session.not_found",
} as const;
export type SessionErrorCode = (typeof SessionErrorCode)[keyof typeof SessionErrorCode];

/** `code` values of the `SokamiError` about a turn. */
export const TurnErrorCode = {
  notFound: "turn.not_found",
  notRunning: "turn.not_running",
  notEnded: "turn.not_ended",
  notLast: "turn.not_last",
  alreadyRunning: "turn.already_running",
  modelUnavailable: "turn.model_unavailable",
  protocolUnsupported: "turn.protocol_unsupported",
  reasoningUnsupported: "turn.reasoning_unsupported",
} as const;
export type TurnErrorCode = (typeof TurnErrorCode)[keyof typeof TurnErrorCode];

/** Limits the GUI aligns its inputs with, in UTF-16 code units. */
export const SessionLimits = {
  /** `input.text` of `turn/start` and `text` of `draft/set`. */
  inputTextMaxLength: 1048576,
  /** `title` of `session/rename`. */
  titleMaxLength: 100,
} as const;
export type SessionLimits = typeof SessionLimits;
