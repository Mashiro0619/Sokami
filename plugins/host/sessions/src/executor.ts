// External `TurnExecutor` extension point registered by Host plugins (e.g. bundled `extensions/acp`).

import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type {
  ExecutorActivityStatus,
  ExecutorDiff,
  ExecutorUsage,
  InterruptReason,
  SessionExecutorRef,
  TranscriptMessage,
  UserAttachment,
} from "./protocol.ts";

/** Handle for streaming and settling one external assistant message item inside a turn. */
export interface TurnExecutorMessageHandle {
  readonly itemId: ItemId;
  appendText(delta: string): void;
  appendThinking(delta: string): void;
  complete(input?: {
    text?: string;
    thinking?: string;
    handoffSummary?: string;
    outcome?: "completed" | "interrupted" | "failed";
    error?: string;
    usage?: ExecutorUsage;
  }): void;
}

/** Handle for streaming and settling one external tool/activity item inside a turn. */
export interface TurnExecutorActivityHandle {
  readonly itemId: ItemId;
  readonly activityId: string;
  update(patch: {
    title?: string;
    detail?: string;
    output?: string;
    appendOutput?: string;
    diffs?: ExecutorDiff[];
    status?: ExecutorActivityStatus;
  }): void;
  complete(input: {
    status: Exclude<ExecutorActivityStatus, "running">;
    title?: string;
    detail?: string;
    output?: string;
    diffs?: ExecutorDiff[];
  }): void;
}

/** Per-turn context handed to `TurnExecutor.runTurn(...)`. */
export interface TurnExecutorRunContext {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly projectId: ProjectId | null;
  readonly cwd: string;
  readonly executor: SessionExecutorRef;
  readonly input: {
    readonly text: string;
    readonly attachments?: readonly UserAttachment[];
    readonly extraContexts?: ReadonlyArray<{ readonly source: string; readonly text: string }>;
  };
  readonly signal: AbortSignal;
  /** Portable prior transcript (`user` + `assistant` intact text only, excluding the current turn's user message). */
  priorTranscript(): TranscriptMessage[];
  /** Records the exact prompt / handoff dispatched to the external agent ("模型能看到的，一定有记录"). */
  recordInput(info: {
    prompt: string;
    handoffUsed?: boolean;
    handoffMessageCount?: number;
    handoffDeferred?: boolean;
    nativeThreadId?: string;
  }): void;
  /** Opens a streaming `executorMessage` item inside the current turn. */
  startMessage(options?: { handoffSummary?: string }): TurnExecutorMessageHandle;
  /** Opens a streaming `executorActivity` item inside the current turn. */
  startActivity(input: {
    activityId: string;
    kind: string;
    title: string;
    detail?: string;
  }): TurnExecutorActivityHandle;
}

/** Final outcome returned by `TurnExecutor.runTurn(...)`. */
export interface TurnExecutorResult {
  status: "completed" | "interrupted" | "failed";
  error?: string;
  interruptReason?: InterruptReason;
}

/** External turn execution provider registered via `ctx.sessions.registerTurnExecutor(...)`. */
export interface TurnExecutor {
  /** Unique executor kind namespace (e.g. `"ext.acp"`). */
  readonly kind: string;
  /** Validates a `SessionExecutorRef` before assigning it to a session (optional; throws `SokamiError` on invalid id). */
  validate?(ref: SessionExecutorRef): Promise<void> | void;
  /** Runs one turn end-to-end, streaming messages/activities through `runCtx` until completion or `runCtx.signal` abort. */
  runTurn(runCtx: TurnExecutorRunContext): Promise<TurnExecutorResult>;
  /** Cleans up any native thread/process state when a session is deleted or reset (optional). */
  forget?(sessionId: SessionId): Promise<void> | void;
}
