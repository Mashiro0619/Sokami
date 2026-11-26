// The `session/*`, `turn/*` and `draft/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ParamsOf, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import { z } from "zod";
import { protocolSchema, reasoningSchema } from "./events.ts";
import { type DraftTarget, SessionLimits } from "./protocol.ts";
import type { SessionService } from "./service.ts";

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const turnId = z.custom<TurnId>((value) => isId("trn", value));
const projectId = z.custom<ProjectId>((value) => isId("prj", value));
const modelId = z.custom<ModelId>((value) => isId("mdl", value));

const target: z.ZodType<DraftTarget> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("session"), sessionId }),
  z.strictObject({ kind: z.literal("new"), projectId: projectId.nullable() }),
]);

/** The params schema of `session/list`. */
export const sessionListSchema: z.ZodType<ParamsOf<"session/list">> = z.strictObject({});

/** The params schema of `session/create`. */
export const sessionCreateSchema: z.ZodType<ParamsOf<"session/create">> = z.strictObject({
  projectId: projectId.nullable(),
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
});

/** The params schema of `session/rename`. The handler gets the trimmed title. */
export const sessionRenameSchema: z.ZodType<ParamsOf<"session/rename">> = z.strictObject({
  sessionId,
  title: z.string().trim().min(1).max(SessionLimits.titleMaxLength),
});

/** The params schema of `session/setModel`. */
export const sessionSetModelSchema: z.ZodType<ParamsOf<"session/setModel">> = z.strictObject({
  sessionId,
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
});

/** The params schema of `session/fork`. */
export const sessionForkSchema: z.ZodType<ParamsOf<"session/fork">> = z.strictObject({
  sessionId,
  turnId,
  cut: z.enum(["after", "before"]),
});

/** The params schema of `session/delete`. */
export const sessionDeleteSchema: z.ZodType<ParamsOf<"session/delete">> = z.strictObject({ sessionId });

/** The params schema of `session/subscribe`. */
export const sessionSubscribeSchema: z.ZodType<ParamsOf<"session/subscribe">> = z.strictObject({
  sessionId,
  afterSeq: z.number().int().min(0).exactOptional(),
});

/** The params schema of `session/unsubscribe`. */
export const sessionUnsubscribeSchema: z.ZodType<ParamsOf<"session/unsubscribe">> = z.strictObject({ sessionId });

/** The params schema of `turn/start`. The text is kept as it came. */
export const turnStartSchema: z.ZodType<ParamsOf<"turn/start">> = z.strictObject({
  sessionId,
  input: z.strictObject({
    text: z
      .string()
      .min(1)
      .max(SessionLimits.inputTextMaxLength)
      .refine((value) => value.trim() !== "", "must not be blank"),
  }),
});

/** The params schema of `turn/interrupt`. */
export const turnInterruptSchema: z.ZodType<ParamsOf<"turn/interrupt">> = z.strictObject({ sessionId, turnId });

/** The params schema of `turn/retry`. */
export const turnRetrySchema: z.ZodType<ParamsOf<"turn/retry">> = z.strictObject({ sessionId, turnId });

/** The params schema of `draft/get`. */
export const draftGetSchema: z.ZodType<ParamsOf<"draft/get">> = z.strictObject({ target });

/** The params schema of `draft/set`. */
export const draftSetSchema: z.ZodType<ParamsOf<"draft/set">> = z.strictObject({
  target,
  text: z.string().max(SessionLimits.inputTextMaxLength),
});

/** Registers the thirteen methods. None of them answers a cancellation: a turn is stopped with `turn/interrupt`. */
export function registerRpc(ctx: Context, sessions: SessionService): void {
  const rpc = ctx.rpc;
  rpc.method("session/list", {
    params: sessionListSchema,
    handler: () => ({ sessions: sessions.list() }),
  });
  rpc.method("session/create", {
    params: sessionCreateSchema,
    handler: (params) => ({ session: sessions.create(params) }),
  });
  rpc.method("session/rename", {
    params: sessionRenameSchema,
    handler: ({ sessionId: id, title }) => ({ session: sessions.rename(id, title) }),
  });
  rpc.method("session/setModel", {
    params: sessionSetModelSchema,
    handler: ({ sessionId: id, modelId: model, protocol, reasoning }) => ({
      session: sessions.setModel(id, model, reasoning, protocol ?? null),
    }),
  });
  rpc.method("session/fork", {
    params: sessionForkSchema,
    handler: ({ sessionId: id, turnId: turn, cut }) => ({ session: sessions.fork(id, turn, cut) }),
  });
  rpc.method("session/delete", {
    params: sessionDeleteSchema,
    handler: async ({ sessionId: id }) => {
      await sessions.delete(id);
      return {};
    },
  });
  rpc.method("session/subscribe", {
    params: sessionSubscribeSchema,
    handler: ({ sessionId: id, afterSeq }, call) => sessions.subscribe(call.connection, id, afterSeq),
  });
  rpc.method("session/unsubscribe", {
    params: sessionUnsubscribeSchema,
    handler: ({ sessionId: id }, call) => {
      sessions.unsubscribe(call.connection, id);
      return {};
    },
  });
  rpc.method("turn/start", {
    params: turnStartSchema,
    handler: ({ sessionId: id, input }) => ({ turnId: sessions.startTurn(id, input) }),
  });
  rpc.method("turn/interrupt", {
    params: turnInterruptSchema,
    handler: async ({ sessionId: id, turnId: turn }) => {
      await sessions.interruptTurn(id, turn);
      return {};
    },
  });
  rpc.method("turn/retry", {
    params: turnRetrySchema,
    handler: ({ sessionId: id, turnId: turn }) => ({ turnId: sessions.retryTurn(id, turn) }),
  });
  rpc.method("draft/get", {
    params: draftGetSchema,
    handler: ({ target: place }) => ({ text: sessions.getDraft(place) }),
  });
  rpc.method("draft/set", {
    params: draftSetSchema,
    handler: ({ target: place, text }) => {
      sessions.setDraft(place, text);
      return {};
    },
  });
}
