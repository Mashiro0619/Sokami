// Runs turns: accepts a message or a retry, consumes the model stream, saves the end, and stops on request.

import { newId, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { AssistantOutput, ModelStreamEvent } from "@sokami/host-models/protocol";
import type { RpcService } from "@sokami/host-rpc";
import { historyMessages, stepRequest } from "./build-request.ts";
import type { EventOf, SessionEvent, StepSnapshot } from "./events.ts";
import {
  completedAssistantItem,
  completedTurn,
  type SummaryState,
  startedAssistantItem,
  startedTurn,
  userMessageItem,
} from "./fold-events.ts";
import {
  type AssistantMessageItem,
  type ItemDelta,
  type SessionSummary,
  type Turn,
  TurnErrorCode,
} from "./protocol.ts";
import type { SessionStore } from "./store.ts";
import { localDate, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

export interface TurnRunnerOptions {
  store: SessionStore;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  rpc: Pick<RpcService, "notify" | "notifyTopic">;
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
  /** Accepts a message, or a retry of the last turn, and starts the model request. Returns the new turn. */
  start(sessionId: SessionId, input: { text: string } | { retryOf: TurnId }): TurnId;
  /** Stops the running turn `turnId`. Resolves when it has ended, is saved and its notifications are out. */
  interrupt(sessionId: SessionId, turnId: TurnId): Promise<void>;
  /** Stops the session's running turn, whichever it is. Resolves at once without one. */
  stop(sessionId: SessionId): Promise<void>;
  /** Whether the session has a running turn. */
  has(sessionId: SessionId): boolean;
  /** The session's running turn: its ID and the assistant message as far as it has come. */
  running(sessionId: SessionId): { turnId: TurnId; item: AssistantMessageItem } | undefined;
  /** Ends every running turn as `host_shutdown`. Resolves when all of them are over, saved or not. */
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
  /** The assistant message being generated; its blocks grow with the stream. */
  item: AssistantMessageItem;
  controller: AbortController;
  /** Set when the turn is first asked to stop; never changed afterwards. */
  interruptReason?: "user" | "host_shutdown";
  /** There once the stream is over: what the end transaction writes. It stays while that has not succeeded. */
  end?: { output: AssistantOutput; completion: EventOf<"turn.completed">["body"] };
  /** Resolves when the turn has ended, is saved and its notifications are out; rejects when saving failed. */
  ended: Promise<void>;
  settle: { resolve(): void; reject(error: unknown): void };
}

/** Creates the runner. Nothing runs yet. */
export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const { store, models, rpc, summaryOf, now } = options;
  const turns = new Map<SessionId, RunningTurn>();

  function start(sessionId: SessionId, input: { text: string } | { retryOf: TurnId }): TurnId {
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
    const lastTurnId = summary.lastTurn?.id ?? null;
    if (retryOf !== undefined && retryOf !== lastTurnId) {
      throw turnError(TurnErrorCode.notLast, "only the last turn can be retried", {
        sessionId,
        turnId: retryOf,
        lastTurnId,
      });
    }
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

    const time = now();
    const events = store.events(sessionId);
    const text = "text" in input ? input.text : retriedText(sessionId, events, input.retryOf);
    const turnId = newId("trn", time);
    const userItemId = newId("itm", time);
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
    };
    const request = stepRequest(step, [...historyMessages(events, retryOf), { role: "user", text }]);

    const written = store.write(sessionId, time, (append) => ({
      started: append({ type: "turn.started", turnId, body: retryOf === undefined ? {} : { retryOf } }),
      user: append({ type: "user.message", turnId, body: { itemId: userItemId, text } }),
      step: append({ type: "step.started", turnId, body: step }),
    }));
    const saved = written.result;

    const turn = startedTurn(saved.started);
    const item = startedAssistantItem(saved.step);
    const controller = new AbortController();
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    // A failed end is logged where it happens, and often nobody is waiting for this turn.
    ended.catch(() => {});
    const entry: RunningTurn = {
      sessionId,
      turn,
      step,
      // Its own blocks: what was announced below stays empty while this one grows.
      item: { ...item, blocks: [] },
      controller,
      ended,
      settle: { resolve, reject },
    };
    turns.set(sessionId, entry);

    const topic = sessionTopic(sessionId);
    const userItem = userMessageItem(saved.user);
    rpc.notifyTopic(topic, "turn/started", { sessionId, seq: saved.started.seq, turn });
    rpc.notifyTopic(topic, "item/started", { sessionId, seq: saved.user.seq, turnId, item: userItem });
    rpc.notifyTopic(topic, "item/completed", { sessionId, seq: saved.user.seq, turnId, item: userItem });
    rpc.notifyTopic(topic, "item/started", { sessionId, seq: saved.step.seq, turnId, item });
    rpc.notify("session/updated", { session: summaryOf(written.summary) });

    // The snapshot above is the configuration this call reads: nothing was awaited in between.
    void consume(entry, models.stream(request, controller.signal));
    return turnId;
  }

  // Never rejects: whatever the stream does, the turn ends.
  async function consume(entry: RunningTurn, stream: AsyncIterable<ModelStreamEvent>): Promise<void> {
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
    let end: NonNullable<RunningTurn["end"]>;
    if (output === undefined) {
      // `ctx.models` promises exactly one `end`. A turn does not stay running because that promise was broken.
      options.error("model stream violated its contract", {
        sessionId,
        turnId,
        violation: thrown === undefined ? "no end event" : "threw",
        ...(thrown === undefined ? {} : { error: thrown.error }),
      });
      end = brokenEnd(entry);
    } else if (output.outcome === "interrupted") {
      if (reason === undefined) {
        options.error("model stream violated its contract", { sessionId, turnId, violation: "unrequested stop" });
        end = brokenEnd(entry);
      } else {
        end = { output, completion: { status: "interrupted", interruptReason: reason } };
      }
    } else {
      // A natural result ends the turn as it is, even when a stop was asked for in the meantime.
      end = { output, completion: { status: output.outcome === "failed" ? "failed" : "completed" } };
    }
    entry.end = end;
    try {
      finish(entry, end);
    } catch {
      // Logged in finish() and handed to whoever waits on `ended`; the turn stays for a later attempt.
    }
  }

  /** The end step: saves the output and the end of the turn, then tells. Throws when saving fails. */
  function finish(entry: RunningTurn, end: NonNullable<RunningTurn["end"]>): void {
    const { sessionId, step } = entry;
    const turnId = entry.turn.id;
    const save = () =>
      store.write(sessionId, now(), (append) => ({
        message: append({
          type: "assistant.message",
          turnId,
          body: { itemId: step.itemId, stepId: step.stepId, output: end.output },
        }),
        completed: append({ type: "turn.completed", turnId, body: end.completion }),
      }));
    let written: ReturnType<typeof save>;
    try {
      written = save();
    } catch (error) {
      options.error("turn end not saved", { sessionId, turnId, error });
      entry.settle.reject(error);
      throw error;
    }
    turns.delete(sessionId);
    const { message, completed } = written.result;
    const topic = sessionTopic(sessionId);
    const item = completedAssistantItem(entry.item, message);
    const turn = completedTurn(entry.turn, completed);
    rpc.notifyTopic(topic, "item/completed", { sessionId, seq: message.seq, turnId, item });
    rpc.notifyTopic(topic, "turn/completed", { sessionId, seq: completed.seq, turn });
    rpc.notify("session/updated", { session: summaryOf(written.summary) });
    entry.settle.resolve();
    if (turn.status === "completed") options.onCompleted(sessionId, step);
  }

  // Steps 2 to 4 of stopping. The part before the wait runs in the caller's synchronous step.
  async function end(entry: RunningTurn, reason: "user" | "host_shutdown"): Promise<void> {
    if (entry.end !== undefined) {
      // The stream is over and only saving is left: nothing to abort, try that again.
      finish(entry, entry.end);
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
    running(sessionId) {
      const entry = turns.get(sessionId);
      // A copy: the caller's result must not grow with the stream.
      return entry === undefined ? undefined : { turnId: entry.turn.id, item: structuredClone(entry.item) };
    },
    async shutdown() {
      const waiting: Promise<void>[] = [];
      for (const entry of [...turns.values()]) {
        // A turn whose end could not be saved again is left to the next start; finish() logged it.
        waiting.push(end(entry, "host_shutdown").catch(() => {}));
      }
      await Promise.all(waiting);
    },
  };
}

function turnError(code: TurnErrorCode, message: string, details: Record<string, string | null>): SokamiError {
  return new SokamiError(code, message, { details });
}

// The text a retry sends again: that of the retried turn's user message.
function retriedText(sessionId: SessionId, events: readonly SessionEvent[], turnId: TurnId): string {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.text;
  }
  throw new Error(`Session ${sessionId}: turn ${turnId} has no user message`);
}

function fold(item: AssistantMessageItem, event: ItemDelta): void {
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
  const type = event.type === "text.delta" ? "text" : "thinking";
  // Indexes are handed out in the order blocks appear, so a new block is always the next one.
  const block = item.blocks[event.index] ?? { type, text: "" };
  item.blocks[event.index] = { ...block, text: block.text + event.text };
}

// How a turn ends whose stream broke its contract: with what was folded so far. A stop this plugin asked for
// explains a stream that broke off; anything else is a failure.
function brokenEnd(entry: RunningTurn): NonNullable<RunningTurn["end"]> {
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
