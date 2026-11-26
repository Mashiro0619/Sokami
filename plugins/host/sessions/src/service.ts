// SessionService: ctx.sessions. Sessions, their content, turns and drafts as one service.

import { type Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, newId, type ProjectId, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ModelConfigErrorCode, ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type { ConnectionId, RpcService } from "@sokami/host-rpc";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import type { AutoTitle } from "./auto-title.ts";
import { foldContent, type SummaryState } from "./fold-events.ts";
import { planFork } from "./fork.ts";
import { type DraftTarget, type ForkCut, type SessionContent, type SessionSummary, TurnErrorCode } from "./protocol.ts";
import { sessionTopic, type TurnRunner } from "./run-turn.ts";
import type { DraftKind, SessionStore } from "./store.ts";
import { type ProjectLookup, readSummary, registeredProject } from "./summary.ts";

/** What the service is made of. All of it is created in `apply`. */
export interface SessionServiceParts {
  store: SessionStore;
  runner: TurnRunner;
  titles: AutoTitle;
  rpc: Pick<RpcService, "notify" | "subscribe" | "unsubscribe" | "clearTopic">;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols">;
  project: ProjectLookup;
  now(): number;
}

/**
 * `ctx.sessions`. Every method but `delete()` and `interruptTurn()` is synchronous: checks, writes and
 * notifications happen in one step. Business failures are `SokamiError`; a caller's mistake is an `RpcError`
 * with `-32602`.
 */
export class SessionService extends Service {
  private readonly parts: SessionServiceParts;

  constructor(ctx: Context, parts: SessionServiceParts) {
    super(ctx, "sessions");
    this.parts = parts;
  }

  /** The summaries of all sessions, in no particular order. */
  list(): SessionSummary[] {
    return this.parts.store.summaries().map((summary) => this.read(summary));
  }

  /** Creates a session without turns. Throws `project.not_found` and `model.not_found`. */
  create(input: {
    projectId: ProjectId | null;
    modelId: ModelId;
    protocol?: ModelProtocol | null;
    reasoning: ReasoningLevel;
  }): SessionSummary {
    const { store, now } = this.parts;
    const { projectId, modelId, reasoning } = input;
    const protocol = input.protocol ?? null;
    this.requireProject(projectId);
    this.requireSelection(modelId, reasoning, protocol);
    const time = now();
    const sessionId = newId("ses", time);
    const { summary } = store.write(sessionId, time, (append) =>
      append({
        type: "session.created",
        turnId: null,
        body: { projectId, modelId, ...(protocol === null ? {} : { protocol }), reasoning },
      }),
    );
    return this.publish(summary);
  }

  /** Changes the title; `title` is trimmed and not empty. From then on the session gets no automatic title. */
  rename(sessionId: SessionId, title: string): SessionSummary {
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    if (current.title === title) return this.read(current);
    const { summary } = store.write(sessionId, now(), (append) =>
      append({ type: "session.renamed", turnId: null, body: { title, source: "user" } }),
    );
    return this.publish(summary);
  }

  /** Changes the model, protocol, and reasoning level the next request uses. A request under way is not affected. */
  setModel(
    sessionId: SessionId,
    modelId: ModelId,
    reasoning: ReasoningLevel,
    protocol: ModelProtocol | null = null,
  ): SessionSummary {
    const { store, now } = this.parts;
    const current = store.requireSummary(sessionId);
    this.requireSelection(modelId, reasoning, protocol);
    if (current.modelId === modelId && current.protocol === protocol && current.reasoning === reasoning) {
      return this.read(current);
    }
    const { summary } = store.write(sessionId, now(), (append) =>
      append({
        type: "session.model_changed",
        turnId: null,
        body: { modelId, ...(protocol === null ? {} : { protocol }), reasoning },
      }),
    );
    return this.publish(summary);
  }

  /**
   * Forks the session at one of its turns and returns the new session. It starts with a copy of the source's
   * events up to the cut and keeps the source's project, its selection and, when turns came along, its title;
   * with `before`, the message the cut goes back to is its draft. The source is not touched. Throws
   * `turn.not_found`, and `turn.not_ended` for `after` at a turn that is still running.
   */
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
    const byUser = store.titleMarks(sessionId).renamedByUser;
    const time = now();
    const { summary } = store.fork(
      {
        sourceId: sessionId,
        targetId: newId("ses", time),
        throughSeq: plan.throughSeq,
        now: time,
        draft: plan.draft ?? "",
      },
      (append, inherited) => {
        append({ type: "session.forked", turnId: null, body: { from: { sessionId, turnId, cut } } });
        // Whatever the source became after the cut is not in the copy: its title and its selection are carried
        // over. A fork without a turn has nothing to be named after yet and gets its title like a new session.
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
          append({
            type: "session.model_changed",
            turnId: null,
            body: {
              modelId: source.modelId,
              ...(source.protocol === null ? {} : { protocol: source.protocol }),
              reasoning: source.reasoning,
            },
          });
        }
      },
    );
    return this.publish(summary);
  }

  /** Deletes all of the session. Resolves when the data is gone and `session/removed` is out. */
  async delete(sessionId: SessionId): Promise<void> {
    const { store, runner, titles, rpc } = this.parts;
    for (;;) {
      // Checked again after each wait: another delete() may have finished in the meantime.
      store.requireSummary(sessionId);
      if (!runner.has(sessionId)) break;
      await runner.stop(sessionId);
    }
    titles.abort(sessionId);
    store.remove(sessionId);
    rpc.notify("session/removed", { sessionId });
    rpc.clearTopic(sessionTopic(sessionId));
  }

  /**
   * Subscribes the connection to the session's content and returns it. With `afterSeq`, only the turns that
   * changed after it and the one that is running. Nothing is subscribed when this throws.
   */
  subscribe(connection: ConnectionId, sessionId: SessionId, afterSeq?: number): SessionContent {
    const { store, runner, rpc } = this.parts;
    store.requireSummary(sessionId);
    if (afterSeq !== undefined && afterSeq > store.lastSeq(sessionId)) {
      throw invalid("afterSeq", "must not be greater than the session's seq");
    }
    const content = foldContent(sessionId, store.events(sessionId), afterSeq);
    const running = runner.running(sessionId);
    if (running !== undefined) {
      // What was received so far lives in memory only.
      for (const { turn, items } of content.turns) {
        if (turn.id !== running.turnId) continue;
        const index = items.findIndex((item) => item.id === running.item.id);
        if (index !== -1) items[index] = running.item;
      }
    }
    rpc.subscribe(connection, sessionTopic(sessionId));
    return content;
  }

  /** Ends the subscription. Succeeds without one and for a session that is gone. */
  unsubscribe(connection: ConnectionId, sessionId: SessionId): void {
    this.parts.rpc.unsubscribe(connection, sessionTopic(sessionId));
  }

  /** Sends a message and returns the new turn. The model request has started when this returns. */
  startTurn(sessionId: SessionId, input: { text: string }): TurnId {
    return this.parts.runner.start(sessionId, { text: input.text });
  }

  /** Retries the last turn and returns the new turn. */
  retryTurn(sessionId: SessionId, turnId: TurnId): TurnId {
    return this.parts.runner.start(sessionId, { retryOf: turnId });
  }

  /** Stops the running turn. Resolves when it has ended, is saved and its notifications are out. */
  interruptTurn(sessionId: SessionId, turnId: TurnId): Promise<void> {
    return this.parts.runner.interrupt(sessionId, turnId);
  }

  /** The draft of the place; empty without one. */
  getDraft(target: DraftTarget): string {
    const [kind, id] = this.draftKey(target);
    return this.parts.store.draft(kind, id);
  }

  /** Saves the draft of the place as it is; an empty text deletes it. No notification. */
  setDraft(target: DraftTarget, text: string): void {
    const [kind, id] = this.draftKey(target);
    this.parts.store.setDraft(kind, id, text);
  }

  private read(summary: SummaryState): SessionSummary {
    return readSummary(summary, this.parts.project);
  }

  private publish(summary: SummaryState): SessionSummary {
    const session = this.read(summary);
    this.parts.rpc.notify("session/updated", { session });
    return session;
  }

  private requireProject(projectId: ProjectId | null): void {
    if (projectId === null || registeredProject(projectId, this.parts.project) !== null) return;
    throw new SokamiError("project.not_found" satisfies ProjectErrorCode, "the project does not exist or was removed", {
      details: { projectId },
    });
  }

  private requireSelection(modelId: ModelId, reasoning: ReasoningLevel, protocol: ModelProtocol | null): void {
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
