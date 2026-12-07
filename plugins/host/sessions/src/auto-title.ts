// The automatic title: one small model request after the first completed turn, at most once per session.

import type { SessionId } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { AssistantOutput, ModelStreamEvent, ReasoningLevel } from "@sokami/host-models/protocol";
import type { RpcService } from "@sokami/host-rpc";
import type { StepSnapshot, TitleSnapshot } from "./events.ts";
import { projectActiveEvents, type SummaryState } from "./fold-events.ts";
import type { SessionSummary } from "./protocol.ts";
import { foldSessionStats, hasSessionStatsActivity } from "./stats.ts";
import type { SessionStore } from "./store.ts";
import { normalizeTitle } from "./title.ts";
import { TITLE_PROMPT_VERSION, titleRequest } from "./title-prompt.ts";

export interface AutoTitleOptions {
  store: SessionStore;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  rpc: Pick<RpcService, "notify" | "notifyTopic">;
  summaryOf(summary: SummaryState): SessionSummary;
  now(): number;
  config: { autoTitle: boolean; autoTitleMaxLength: number; autoTitleMaxOutputTokens: number };
  /** Dynamic runtime override from `ctx.settings` (`sessions.autoTitle`). */
  isEnabled?: () => boolean;
  /** Optional dedicated auxiliary model ID from `ctx.settings` (`sessions.titleModel`). */
  getTitleModelId?: () => import("@sokami/contracts").ModelId | null;
  /** Optional reasoning level for auto-title generation (`sessions.titleReasoning`, default `"off"`). */
  getTitleReasoning?: () => ReasoningLevel;
  /** Optional custom title system prompt from `@sokami/host-prompts`. */
  getTitlePrompt?: (projectId: SummaryState["projectId"]) => string | undefined;
  warn(message: string, fields: Record<string, unknown>): void;
  error(message: string, fields: Record<string, unknown>): void;
}

/** The title requests under way, one per session at most. */
export interface AutoTitle {
  /**
   * A turn of the session ended as `completed` with `step`: sends the title request when the session is due
   * one. Never throws: the turn is over, and a title is not worth failing anything for.
   */
  consider(sessionId: SessionId, step: StepSnapshot): void;
  /** Aborts the session's title request, if one is under way. Its result is dropped. */
  abort(sessionId: SessionId): void;
  /** From now on no title request is started. */
  close(): void;
  /** Aborts every title request. Resolves when their streams are over. */
  shutdown(): Promise<void>;
}

/** Creates the title requests' owner. Nothing is sent yet. */
export function createAutoTitle(options: AutoTitleOptions): AutoTitle {
  const { store, models, rpc, config } = options;
  const requests = new Map<SessionId, { controller: AbortController; done: Promise<void> }>();
  let closed = false;

  function consider(sessionId: SessionId, step: StepSnapshot): void {
    const enabled = options.isEnabled?.() ?? config.autoTitle;
    if (closed || !enabled) return;
    try {
      const marks = store.titleMarks(sessionId);
      if (marks.requested || marks.renamedByUser) return;
      const summary = store.summary(sessionId);
      const overrideModelId = options.getTitleModelId?.() ?? null;
      const targetModelId = overrideModelId ?? step.model.id;
      // The chosen model (auxiliary override or the model that just answered).
      const model = models.getModel(targetModelId) ?? models.getModel(step.model.id);
      const provider = model === undefined ? undefined : models.getProvider(model.providerId);
      if (model === undefined || provider === undefined) return;
      const active = projectActiveEvents(store.events(sessionId));
      const first = active.find(
        (event): event is Extract<typeof event, { type: "user.message" }> => event.type === "user.message",
      );
      if (first === undefined) throw new Error(`Session ${sessionId}: a completed turn without a user message`);
      // Attachment-only first messages (`text === ""`) skip calling the title model on empty input so a later text turn can title cleanly.
      const trimmedFirstText = first.body.text.trim();
      const firstTextEvent =
        trimmedFirstText !== ""
          ? first
          : active.find(
              (event): event is Extract<typeof event, { type: "user.message" }> =>
                event.type === "user.message" && event.body.text.trim() !== "",
            );
      if (firstTextEvent === undefined) return;
      const { supported, defaultProtocol } = models.resolveProtocols(provider.protocol, model);
      const titleProtocol =
        model.id === step.model.id && supported.includes(step.provider.protocol)
          ? step.provider.protocol
          : defaultProtocol;
      const effective = models.resolveEffectiveBaseUrl(provider, model, titleProtocol);
      const customPrompt = options.getTitlePrompt?.(summary?.projectId ?? null)?.trim();
      const desiredReasoning = options.getTitleReasoning?.() ?? "off";
      const effectiveReasoning: ReasoningLevel =
        desiredReasoning !== "off" && model.reasoningLevels.includes(desiredReasoning) ? desiredReasoning : "off";
      const tokenBudget =
        effectiveReasoning === "off"
          ? config.autoTitleMaxOutputTokens
          : Math.max(config.autoTitleMaxOutputTokens, 1024);
      const snapshot: TitleSnapshot = {
        promptVersion: TITLE_PROMPT_VERSION,
        itemId: firstTextEvent.body.itemId,
        provider: { id: provider.id, name: provider.name, protocol: effective.protocol, baseUrl: effective.baseUrl },
        model: { id: model.id, modelId: model.modelId, name: model.name },
        maxOutputTokens: Math.min(tokenBudget, model.maxOutputTokens),
        ...(effectiveReasoning === "off" ? {} : { reasoning: effectiveReasoning }),
        ...(customPrompt !== undefined && customPrompt !== "" ? { systemPrompt: customPrompt } : {}),
      };
      const baseReq = titleRequest(snapshot, firstTextEvent.body.text);
      const request =
        customPrompt !== undefined && customPrompt !== "" ? { ...baseReq, system: customPrompt } : baseReq;
      store.write(sessionId, options.now(), (append) =>
        append({ type: "title.requested", turnId: null, body: snapshot }),
      );
      const controller = new AbortController();
      const done = consume(
        sessionId,
        models.stream(request, controller.signal),
        controller.signal,
        firstTextEvent.body.itemId,
      );
      requests.set(sessionId, { controller, done });
    } catch (error) {
      options.error("title request not recorded", { sessionId, error });
    }
  }

  // Never rejects.
  async function consume(
    sessionId: SessionId,
    stream: AsyncIterable<ModelStreamEvent>,
    signal: AbortSignal,
    sourceItemId: string,
  ): Promise<void> {
    let output: AssistantOutput | undefined;
    let thrown: { error: unknown } | undefined;
    try {
      for await (const event of stream) {
        if (event.type !== "end") continue;
        output = event.output;
        break;
      }
    } catch (error) {
      thrown = { error };
    }
    requests.delete(sessionId);
    if (closed || signal.aborted) return;
    const usable = output !== undefined && (output.outcome === "completed" || output.outcome === "truncated");
    const title = output !== undefined && usable ? normalizeTitle(output.blocks, config.autoTitleMaxLength) : "";
    try {
      const stillActive =
        title !== "" &&
        store.summary(sessionId) !== undefined &&
        !store.titleMarks(sessionId).renamedByUser &&
        projectActiveEvents(store.events(sessionId)).some(
          (evt) => evt.type === "user.message" && evt.body.itemId === sourceItemId,
        );
      if (stillActive) {
        const usage = output?.usage;
        const written = store.write(sessionId, options.now(), (append) =>
          append({
            type: "session.renamed",
            turnId: null,
            body: { title, source: "auto", ...(usage === undefined ? {} : { usage }) },
          }),
        );
        rpc.notify("session/updated", { session: options.summaryOf(written.summary) });
        if (usage !== undefined) {
          const stats = foldSessionStats(store.events(sessionId));
          if (hasSessionStatsActivity(stats)) {
            rpc.notifyTopic(`session:${sessionId}`, "session/statsUpdated", { sessionId, stats });
          }
        }
        return;
      }
    } catch (error) {
      // `title.requested` is recorded: this session gets no second try. The user can rename it.
      options.error("title not saved", { sessionId, error });
      return;
    }
    options.warn("title discarded", {
      sessionId,
      outcome: output?.outcome ?? null,
      errorCode: output?.error?.code ?? null,
      errorMessage: output?.error?.message ?? null,
      usage: output?.usage ?? null,
      ...(thrown === undefined ? {} : { error: thrown.error }),
    });
  }

  return {
    consider,
    abort(sessionId) {
      requests.get(sessionId)?.controller.abort();
    },
    close() {
      closed = true;
    },
    async shutdown() {
      closed = true;
      const waiting = [...requests.values()].map((request) => {
        request.controller.abort();
        return request.done;
      });
      await Promise.all(waiting);
    },
  };
}
