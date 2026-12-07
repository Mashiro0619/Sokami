// The `session/*`, `turn/*` and `draft/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import {
  isId,
  type ModelId,
  type ParamsOf,
  type ProjectId,
  type QueuedMessageId,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import { z } from "zod";
import { protocolSchema, reasoningSchema, sessionExecutorRefSchema, userAttachmentSchema } from "./events.ts";
import { type DraftTarget, SessionLimits } from "./protocol.ts";
import type { SessionService } from "./service.ts";

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const turnId = z.custom<TurnId>((value) => isId("trn", value));
const projectId = z.custom<ProjectId>((value) => isId("prj", value));
const modelId = z.custom<ModelId>((value) => isId("mdl", value));
const queuedMessageId = z.custom<QueuedMessageId>((value) => isId("que", value));
const queueMode = z.enum(["steer", "queue"]);

const target: z.ZodType<DraftTarget> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("session"), sessionId }),
  z.strictObject({ kind: z.literal("new"), projectId: projectId.nullable() }),
]);

export const sessionListSchema: z.ZodType<ParamsOf<"session/list">> = z.strictObject({});

export const sessionCreateSchema: z.ZodType<ParamsOf<"session/create">> = z.strictObject({
  projectId: projectId.nullable(),
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
  executor: sessionExecutorRefSchema.nullable().exactOptional(),
});

export const sessionSetExecutorSchema: z.ZodType<ParamsOf<"session/setExecutor">> = z.strictObject({
  sessionId,
  executor: sessionExecutorRefSchema.nullable(),
});

export const sessionRenameSchema: z.ZodType<ParamsOf<"session/rename">> = z.strictObject({
  sessionId,
  title: z.string().trim().min(1).max(SessionLimits.titleMaxLength),
});

export const sessionUpdateMetaSchema: z.ZodType<ParamsOf<"session/updateMeta">> = z
  .strictObject({
    sessionId,
    archived: z.boolean().exactOptional(),
    pinned: z.boolean().exactOptional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(20).exactOptional(),
    worktree: z.null().exactOptional(),
  })
  .refine(
    (v) => v.archived !== undefined || v.pinned !== undefined || v.tags !== undefined || v.worktree !== undefined,
    "at least one of archived, pinned, tags, or worktree must be provided",
  );

export const sessionExportMarkdownSchema: z.ZodType<ParamsOf<"session/exportMarkdown">> = z.strictObject({
  sessionId,
  includeThinking: z.boolean().exactOptional(),
  includeToolOutputs: z.boolean().exactOptional(),
});

export const sessionSetModelSchema: z.ZodType<ParamsOf<"session/setModel">> = z.strictObject({
  sessionId,
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
});

export const sessionForkSchema: z.ZodType<ParamsOf<"session/fork">> = z.strictObject({
  sessionId,
  turnId,
  cut: z.enum(["after", "before"]),
});

export const sessionDeleteSchema: z.ZodType<ParamsOf<"session/delete">> = z.strictObject({ sessionId });

export const sessionSubscribeSchema: z.ZodType<ParamsOf<"session/subscribe">> = z.strictObject({
  sessionId,
  afterSeq: z.number().int().min(0).exactOptional(),
});

export const sessionUnsubscribeSchema: z.ZodType<ParamsOf<"session/unsubscribe">> = z.strictObject({ sessionId });

export const sessionInspectContextSchema: z.ZodType<ParamsOf<"session/inspectContext">> = z.strictObject({ sessionId });

export const sessionCompactSchema: z.ZodType<ParamsOf<"session/compact">> = z.strictObject({
  sessionId,
  instructions: z.string().max(4000).exactOptional(),
});

export const sessionRefreshPromptSchema: z.ZodType<ParamsOf<"session/refreshPrompt">> = z.strictObject({ sessionId });

export const sessionRewindSchema: z.ZodType<ParamsOf<"session/rewind">> = z.strictObject({
  sessionId,
  throughTurnId: turnId,
});

export const turnStartSchema: z.ZodType<ParamsOf<"turn/start">> = z.strictObject({
  sessionId,
  input: z
    .strictObject({
      text: z.string().max(SessionLimits.inputTextMaxLength),
      attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
    })
    .refine(
      (v) => v.text.trim() !== "" || (v.attachments !== undefined && v.attachments.length > 0),
      "must not be blank when no attachments are provided",
    ),
});

export const turnInterruptSchema: z.ZodType<ParamsOf<"turn/interrupt">> = z.strictObject({ sessionId, turnId });

export const turnRetrySchema: z.ZodType<ParamsOf<"turn/retry">> = z.strictObject({ sessionId, turnId });

export const turnEditSchema: z.ZodType<ParamsOf<"turn/edit">> = z.strictObject({
  sessionId,
  turnId,
  input: z.strictObject({
    text: z.string().max(SessionLimits.inputTextMaxLength),
    attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
  }),
});

export const turnEnqueueSchema: z.ZodType<ParamsOf<"turn/enqueue">> = z
  .strictObject({
    sessionId,
    text: z.string().max(SessionLimits.inputTextMaxLength),
    attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
    mode: queueMode,
  })
  .refine(
    (v) => v.text.trim() !== "" || (v.attachments !== undefined && v.attachments.length > 0),
    "must not be blank when no attachments are provided",
  );

export const turnQueueListSchema: z.ZodType<ParamsOf<"turn/queueList">> = z.strictObject({ sessionId });

export const turnQueueUpdateSchema: z.ZodType<ParamsOf<"turn/queueUpdate">> = z
  .strictObject({
    sessionId,
    messageId: queuedMessageId,
    text: z.string().max(SessionLimits.inputTextMaxLength).exactOptional(),
    mode: queueMode.exactOptional(),
  })
  .refine((v) => v.text !== undefined || v.mode !== undefined, "at least one of text or mode must be provided");

export const turnQueueRemoveSchema: z.ZodType<ParamsOf<"turn/queueRemove">> = z.strictObject({
  sessionId,
  messageId: queuedMessageId,
});

export const turnQueuePromoteSchema: z.ZodType<ParamsOf<"turn/queuePromote">> = z.strictObject({
  sessionId,
  messageId: queuedMessageId,
  mode: queueMode.exactOptional(),
});

export const draftGetSchema: z.ZodType<ParamsOf<"draft/get">> = z.strictObject({ target });

export const draftSetSchema: z.ZodType<ParamsOf<"draft/set">> = z.strictObject({
  target,
  text: z.string().max(SessionLimits.inputTextMaxLength),
  attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
});

/** Registers all `session/*`, `turn/*`, and `draft/*` RPC methods. */
export function registerRpc(ctx: Context, sessions: SessionService): void {
  const rpc = ctx.rpc;
  rpc.method("session/list", {
    params: sessionListSchema,
    allowRemote: true,
    handler: () => ({ sessions: sessions.list() }),
  });
  rpc.method("session/create", {
    params: sessionCreateSchema,
    allowRemote: true,
    handler: (params, call) => {
      if (call.origin === "remote" && params.executor !== undefined && params.executor !== null) {
        throw new SokamiError("permission.forbidden", "External executors can only be attached from local connections");
      }
      return params.executor !== undefined && params.executor !== null
        ? sessions.createAsync(params).then((session) => ({ session }))
        : { session: sessions.create(params) };
    },
  });
  rpc.method("session/setExecutor", {
    params: sessionSetExecutorSchema,
    handler: async ({ sessionId: id, executor }) => ({ session: await sessions.setExecutor(id, executor) }),
  });
  rpc.method("session/rename", {
    params: sessionRenameSchema,
    allowRemote: true,
    handler: ({ sessionId: id, title }) => ({ session: sessions.rename(id, title) }),
  });
  rpc.method("session/updateMeta", {
    params: sessionUpdateMetaSchema,
    handler: ({ sessionId: id, archived, pinned, tags, worktree }) => ({
      session: sessions.updateMeta(id, {
        ...(archived === undefined ? {} : { archived }),
        ...(pinned === undefined ? {} : { pinned }),
        ...(tags === undefined ? {} : { tags }),
        ...(worktree === undefined ? {} : { worktree }),
      }),
    }),
  });
  rpc.method("session/exportMarkdown", {
    params: sessionExportMarkdownSchema,
    handler: ({ sessionId: id, includeThinking, includeToolOutputs }) =>
      sessions.exportMarkdown(id, {
        ...(includeThinking === undefined ? {} : { includeThinking }),
        ...(includeToolOutputs === undefined ? {} : { includeToolOutputs }),
      }),
  });
  rpc.method("session/setModel", {
    params: sessionSetModelSchema,
    allowRemote: true,
    handler: ({ sessionId: id, modelId: model, protocol, reasoning }) => ({
      session: sessions.setModel(id, model, reasoning, protocol ?? null),
    }),
  });
  rpc.method("session/fork", {
    params: sessionForkSchema,
    handler: ({ sessionId: id, turnId: turn, cut }) => ({ session: sessions.fork(id, turn, cut) }),
  });
  rpc.method("session/rewind", {
    params: sessionRewindSchema,
    handler: ({ sessionId: id, throughTurnId }) => sessions.rewind(id, throughTurnId),
  });
  rpc.method("session/delete", {
    params: sessionDeleteSchema,
    allowRemote: true,
    handler: async ({ sessionId: id }) => {
      await sessions.delete(id);
      return {};
    },
  });
  rpc.method("session/subscribe", {
    params: sessionSubscribeSchema,
    allowRemote: true,
    handler: ({ sessionId: id, afterSeq }, call) => sessions.subscribe(call.connection, id, afterSeq),
  });
  rpc.method("session/unsubscribe", {
    params: sessionUnsubscribeSchema,
    allowRemote: true,
    handler: ({ sessionId: id }, call) => {
      sessions.unsubscribe(call.connection, id);
      return {};
    },
  });
  rpc.method("session/inspectContext", {
    params: sessionInspectContextSchema,
    handler: ({ sessionId: id }) => sessions.inspectContext(id),
  });
  rpc.method("session/compact", {
    params: sessionCompactSchema,
    handler: async ({ sessionId: id, instructions }) => ({
      compaction: await sessions.compact(id, instructions),
    }),
  });
  rpc.method("session/refreshPrompt", {
    params: sessionRefreshPromptSchema,
    handler: ({ sessionId: id }) => sessions.refreshPrompt(id),
  });
  rpc.method("turn/start", {
    params: turnStartSchema,
    allowRemote: true,
    handler: ({ sessionId: id, input }, call) => {
      if (call.origin === "remote" && (sessions.getSummary(id)?.executor ?? null) !== null) {
        throw new SokamiError(
          "permission.forbidden",
          "External executor sessions can only be driven from local connections",
        );
      }
      return sessions.hasBeforeUserMessageHooks()
        ? sessions.startTurnAsync(id, input).then((turnId) => ({ turnId }))
        : { turnId: sessions.startTurn(id, input) };
    },
  });
  rpc.method("turn/interrupt", {
    params: turnInterruptSchema,
    allowRemote: true,
    handler: async ({ sessionId: id, turnId: turn }) => {
      await sessions.interruptTurn(id, turn);
      return {};
    },
  });
  rpc.method("turn/retry", {
    params: turnRetrySchema,
    handler: ({ sessionId: id, turnId: turn }) => ({ turnId: sessions.retryTurn(id, turn) }),
  });
  rpc.method("turn/edit", {
    params: turnEditSchema,
    handler: ({ sessionId: id, turnId: turn, input }) =>
      sessions.hasBeforeUserMessageHooks()
        ? sessions.editTurnAsync(id, turn, input).then((turnId) => ({ turnId }))
        : { turnId: sessions.editTurn(id, turn, input) },
  });
  rpc.method("turn/enqueue", {
    params: turnEnqueueSchema,
    allowRemote: true,
    handler: ({ sessionId: id, text, attachments, mode }, call) => {
      if (call.origin === "remote" && (sessions.getSummary(id)?.executor ?? null) !== null) {
        throw new SokamiError(
          "permission.forbidden",
          "External executor sessions can only be driven from local connections",
        );
      }
      return {
        message: sessions.enqueueTurn(id, {
          text,
          ...(attachments === undefined ? {} : { attachments }),
          mode,
        }),
      };
    },
  });
  rpc.method("turn/queueList", {
    params: turnQueueListSchema,
    allowRemote: true,
    handler: ({ sessionId: id }) => ({ messages: sessions.listQueue(id) }),
  });
  rpc.method("turn/queueUpdate", {
    params: turnQueueUpdateSchema,
    handler: ({ sessionId: id, messageId, text, mode }) => ({
      message: sessions.updateQueue(id, messageId, {
        ...(text === undefined ? {} : { text }),
        ...(mode === undefined ? {} : { mode }),
      }),
    }),
  });
  rpc.method("turn/queueRemove", {
    params: turnQueueRemoveSchema,
    handler: ({ sessionId: id, messageId }) => {
      sessions.removeQueue(id, messageId);
      return {};
    },
  });
  rpc.method("turn/queuePromote", {
    params: turnQueuePromoteSchema,
    handler: ({ sessionId: id, messageId, mode }) => ({ messages: sessions.promoteQueue(id, messageId, mode) }),
  });
  rpc.method("draft/get", {
    params: draftGetSchema,
    handler: ({ target: place }) => sessions.getDraftRecord(place),
  });
  rpc.method("draft/set", {
    params: draftSetSchema,
    handler: ({ target: place, text, attachments }) => {
      sessions.setDraft(place, text, attachments);
      return {};
    },
  });
}
