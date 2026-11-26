// The ten session event types, the schema that checks an event read from the disk, and the row decoder.

import {
  type ItemId,
  isId,
  type JsonValue,
  type ModelId,
  type ModelProviderId,
  type ProjectId,
  type SessionId,
  type StepId,
  type TurnId,
} from "@sokami/contracts";
import type {
  AssistantOutput,
  ModelErrorCode,
  ModelProtocol,
  ModelUsage,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import { z } from "zod";
import type { ForkCut, InterruptReason } from "./protocol.ts";

/** The provider a request went to, as it was then. No headers, switches or key: they are not model-visible. */
export interface ProviderSnapshot {
  id: ModelProviderId;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
}

/** The model a request used, as it was then. `modelId` is the name sent to the provider. */
export interface ModelSnapshot {
  id: ModelId;
  modelId: string;
  name: string;
}

/** The body of `step.started`: every variable input of one model request. */
export interface StepSnapshot {
  stepId: StepId;
  /** The assistant message this step will produce. */
  itemId: ItemId;
  promptVersion: number;
  /** The day in the Host's time zone, `YYYY-MM-DD`. */
  date: string;
  os: string;
  project: { name: string; path: string } | null;
  provider: ProviderSnapshot;
  model: ModelSnapshot;
  reasoning: ReasoningLevel;
  maxOutputTokens: number;
}

/** The body of `title.requested`: every variable input of the title request. */
export interface TitleSnapshot {
  promptVersion: number;
  /** The user message that is the input. */
  itemId: ItemId;
  provider: ProviderSnapshot;
  model: ModelSnapshot;
  maxOutputTokens: number;
}

/** An event before it is appended: the type, the turn it belongs to and the body. */
export type NewEvent =
  | {
      type: "session.created";
      turnId: null;
      body: {
        projectId: ProjectId | null;
        modelId: ModelId;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
      };
    }
  | { type: "session.renamed"; turnId: null; body: { title: string; source: "user" | "auto"; usage?: ModelUsage } }
  | {
      type: "session.model_changed";
      turnId: null;
      body: { modelId: ModelId; protocol?: ModelProtocol | null; reasoning: ReasoningLevel };
    }
  // Marks a fork: the events before it were copied from the session `from` names, cut at that turn, and the ones
  // after it are this session's own. A fork of a fork carries its source's marker along: the last one is its own.
  | { type: "session.forked"; turnId: null; body: { from: { sessionId: SessionId; turnId: TurnId; cut: ForkCut } } }
  | { type: "title.requested"; turnId: null; body: TitleSnapshot }
  | { type: "turn.started"; turnId: TurnId; body: { retryOf?: TurnId } }
  | { type: "user.message"; turnId: TurnId; body: { itemId: ItemId; text: string } }
  | { type: "step.started"; turnId: TurnId; body: StepSnapshot }
  | { type: "assistant.message"; turnId: TurnId; body: { itemId: ItemId; stepId: StepId; output: AssistantOutput } }
  | {
      type: "turn.completed";
      turnId: TurnId;
      body: { status: "completed" | "interrupted" | "failed"; interruptReason?: InterruptReason };
    };

/** An event of a session as it is saved. */
export type SessionEvent = NewEvent & {
  /** Counts from 1 within the session, without gaps. */
  seq: number;
  createdAt: number;
};

/** The event of one type. */
export type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

/** The columns of `sessions_event` a row is decoded from. */
export interface EventRow {
  seq: unknown;
  type: unknown;
  turn_id: unknown;
  created_at: unknown;
  body_json: unknown;
}

// Every member is listed: a value missing here would make its sessions unreadable.
function oneOf<T extends string>(table: Record<T, true>): z.ZodType<T> {
  return z.custom<T>((value) => typeof value === "string" && Object.hasOwn(table, value));
}

/** One of the four wire protocols. Also the schema of the `protocol` parameter. */
export const protocolSchema: z.ZodType<ModelProtocol> = oneOf<ModelProtocol>({
  "openai-completions": true,
  "openai-responses": true,
  "anthropic-messages": true,
  "google-generative-ai": true,
});

/** One of the seven reasoning levels. Also the schema of the `reasoning` parameter. */
export const reasoningSchema: z.ZodType<ReasoningLevel> = oneOf<ReasoningLevel>({
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
});

const modelErrorCode = oneOf<ModelErrorCode>({
  "model.unavailable": true,
  "model.credential_unavailable": true,
  "model.unauthorized": true,
  "model.not_found": true,
  "model.rate_limited": true,
  "model.quota_exceeded": true,
  "model.context_overflow": true,
  "model.invalid_request": true,
  "model.refused": true,
  "model.network": true,
  "model.timeout": true,
  "model.server_error": true,
  "model.empty_response": true,
  "model.unknown": true,
});

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const sessionTurnId = z.custom<TurnId>((value) => isId("trn", value));
const stepId = z.custom<StepId>((value) => isId("stp", value));
const itemId = z.custom<ItemId>((value) => isId("itm", value));
const modelId = z.custom<ModelId>((value) => isId("mdl", value));
const providerId = z.custom<ModelProviderId>((value) => isId("mpr", value));
const projectId = z.custom<ProjectId>((value) => isId("prj", value));
// The body came out of JSON.parse: whatever is there is a JSON value.
const json = z.custom<JsonValue>((value) => value !== undefined);
const interruptReason = z.enum(["user", "host_shutdown", "host_restarted"]);

// The shapes below belong to `models`. They are loose: the output is handed back to the model layer as it was
// saved, so a field this plugin does not know stays in place instead of failing the read.
const usage = z.looseObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  reasoningTokens: z.number().exactOptional(),
});

const output: z.ZodType<AssistantOutput> = z.looseObject({
  blocks: z.array(
    z.discriminatedUnion("type", [
      z.looseObject({ type: z.literal("text"), text: z.string() }),
      z.looseObject({
        type: z.literal("thinking"),
        text: z.string(),
        redacted: z.boolean().exactOptional(),
        durationMs: z.number().exactOptional(),
      }),
    ]),
  ),
  outcome: z.enum(["completed", "truncated", "interrupted", "failed"]),
  rawFinishReason: z.string().exactOptional(),
  error: z
    .looseObject({ code: modelErrorCode, message: z.string(), rawMessage: z.string().exactOptional() })
    .exactOptional(),
  usage: usage.exactOptional(),
  replay: z.looseObject({ adapter: z.string(), version: z.number(), data: json }).exactOptional(),
});

const provider = z.strictObject({
  id: providerId,
  name: z.string(),
  protocol: protocolSchema,
  baseUrl: z.string(),
});
const model = z.strictObject({ id: modelId, modelId: z.string(), name: z.string() });
const selection = z.strictObject({
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
});

const eventSchema: z.ZodType<NewEvent> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session.created"),
    turnId: z.null(),
    body: z.strictObject({
      projectId: projectId.nullable(),
      modelId,
      protocol: protocolSchema.nullable().exactOptional(),
      reasoning: reasoningSchema,
    }),
  }),
  z.strictObject({
    type: z.literal("session.renamed"),
    turnId: z.null(),
    body: z.strictObject({ title: z.string().min(1), source: z.enum(["user", "auto"]), usage: usage.exactOptional() }),
  }),
  z.strictObject({ type: z.literal("session.model_changed"), turnId: z.null(), body: selection }),
  z.strictObject({
    type: z.literal("session.forked"),
    turnId: z.null(),
    body: z.strictObject({
      from: z.strictObject({ sessionId, turnId: sessionTurnId, cut: z.enum(["after", "before"]) }),
    }),
  }),
  z.strictObject({
    type: z.literal("title.requested"),
    turnId: z.null(),
    body: z.strictObject({ promptVersion: z.number().int(), itemId, provider, model, maxOutputTokens: z.number() }),
  }),
  z.strictObject({
    type: z.literal("turn.started"),
    turnId: sessionTurnId,
    body: z.strictObject({ retryOf: sessionTurnId.exactOptional() }),
  }),
  z.strictObject({
    type: z.literal("user.message"),
    turnId: sessionTurnId,
    body: z.strictObject({ itemId, text: z.string() }),
  }),
  z.strictObject({
    type: z.literal("step.started"),
    turnId: sessionTurnId,
    body: z.strictObject({
      stepId,
      itemId,
      promptVersion: z.number().int(),
      date: z.string(),
      os: z.string(),
      project: z.strictObject({ name: z.string(), path: z.string() }).nullable(),
      provider,
      model,
      reasoning: reasoningSchema,
      maxOutputTokens: z.number(),
    }),
  }),
  z.strictObject({
    type: z.literal("assistant.message"),
    turnId: sessionTurnId,
    body: z.strictObject({ itemId, stepId, output }),
  }),
  z.strictObject({
    type: z.literal("turn.completed"),
    turnId: sessionTurnId,
    body: z
      .strictObject({
        status: z.enum(["completed", "interrupted", "failed"]),
        interruptReason: interruptReason.exactOptional(),
      })
      // An interrupted turn always says why; no other turn does.
      .refine((body) => (body.status === "interrupted") === (body.interruptReason !== undefined)),
  }),
]);

/**
 * Checks one row of `sessions_event` and returns the event. Throws for a type this version does not know and
 * for a body of the wrong shape: skipping an event would change what every later one means.
 */
export function decodeEvent(sessionId: SessionId, row: EventRow): SessionEvent {
  const { seq, created_at: createdAt, body_json: bodyJson } = row;
  const fail = (cause: unknown): Error =>
    new Error(`Session ${sessionId}: invalid event at seq ${String(seq)}`, { cause });
  if (typeof seq !== "number" || typeof createdAt !== "number" || typeof bodyJson !== "string") {
    throw fail(new Error("Malformed row"));
  }
  let body: unknown;
  try {
    body = JSON.parse(bodyJson);
  } catch (error) {
    throw fail(error);
  }
  const parsed = eventSchema.safeParse({ type: row.type, turnId: row.turn_id, body });
  if (!parsed.success) throw fail(parsed.error);
  return { ...parsed.data, seq, createdAt };
}
