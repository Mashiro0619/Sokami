// Builds the model request of a step from the session's events: which messages go in, and the request itself.

import type { StepId, TurnId } from "@sokami/contracts";
import type { AssistantOutput, ModelMessage, ModelRequest } from "@sokami/host-models/protocol";
import type { SessionEvent, StepSnapshot } from "./events.ts";
import { renderSystemPrompt } from "./system-prompt.ts";

function hasText(output: AssistantOutput): boolean {
  return output.blocks.some((block) => block.type === "text" && block.text.trim() !== "");
}

/**
 * The messages `events` contribute to a request, in their order: the user message of every turn nothing
 * retries, each followed by its assistant message when that has a text block that is not blank.
 *
 * `retryOf` is the turn the request's own turn retries when its `turn.started` is not among `events` yet.
 * An assistant message that is left out leaves two user messages next to each other; they are not merged.
 */
export function historyMessages(events: readonly SessionEvent[], retryOf?: TurnId): ModelMessage[] {
  const superseded = new Set<TurnId>();
  if (retryOf !== undefined) superseded.add(retryOf);
  const sources = new Map<StepId, Extract<ModelMessage, { role: "assistant" }>["source"]>();
  for (const event of events) {
    if (event.type === "turn.started" && event.body.retryOf !== undefined) superseded.add(event.body.retryOf);
    if (event.type === "step.started") {
      sources.set(event.body.stepId, { providerId: event.body.provider.id, modelId: event.body.model.modelId });
    }
  }
  const messages: ModelMessage[] = [];
  for (const event of events) {
    if (event.type === "user.message") {
      if (!superseded.has(event.turnId)) messages.push({ role: "user", text: event.body.text });
    } else if (event.type === "assistant.message") {
      if (superseded.has(event.turnId) || !hasText(event.body.output)) continue;
      const source = sources.get(event.body.stepId);
      if (source === undefined) throw new Error(`No step.started for the assistant message at seq ${event.seq}`);
      messages.push({ role: "assistant", output: event.body.output, source });
    }
  }
  return messages;
}

/** The request a `step.started` body stands for, given the messages that go with it. */
export function stepRequest(step: StepSnapshot, messages: ModelMessage[]): ModelRequest {
  return {
    modelId: step.model.id,
    protocol: step.provider.protocol,
    system: renderSystemPrompt(step.promptVersion, { date: step.date, os: step.os, project: step.project }),
    messages,
    reasoning: step.reasoning,
    maxOutputTokens: step.maxOutputTokens,
  };
}
