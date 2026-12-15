// The `session/*`, `turn/*` and `draft/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import {
  type ItemId,
  isId,
  type ModelId,
  type ParamsOf,
  PermissionModes,
  type ProjectId,
  type QueuedMessageId,
  type SessionId,
  SokamiError,
  type TurnId,
  type WorktreeId,
} from "@sokami/contracts";
import { z } from "zod";
import { draftQuotesSchema } from "./draft-quotes.ts";
import { protocolSchema, reasoningSchema, sessionExecutorRefSchema, userAttachmentSchema } from "./events.ts";
import { sessionTopic } from "./fold-events.ts";
import {
  type DraftTarget,
  SESSION_ACTIONS,
  type SessionAction,
  type SessionActionPolicy,
  SessionErrorCode,
  SessionLimits,
} from "./protocol.ts";
import { createSendReceipts } from "./send-receipts.ts";
import type { SessionService } from "./service.ts";

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const turnId = z.custom<TurnId>((value) => isId("trn", value));
const itemId = z.custom<ItemId>((value) => isId("itm", value));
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
    expectedWorktreeId: z.custom<WorktreeId>((value) => isId("wkt", value)).exactOptional(),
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
  workspace: z.union([z.literal("project"), sessionId]).exactOptional(),
});

const workspaceVersion = z.string().regex(/^[a-f0-9]{64}$/);
export const sessionDeleteSchema: z.ZodType<ParamsOf<"session/delete">> = z.strictObject({
  sessionId,
  workspace: z
    .discriminatedUnion("action", [
      z.strictObject({ action: z.literal("discard"), version: workspaceVersion }),
      z.strictObject({
        action: z.literal("export"),
        version: workspaceVersion,
        targetPath: z.string().min(1).max(32767),
      }),
    ])
    .exactOptional(),
});

export const sessionSubscribeSchema: z.ZodType<ParamsOf<"session/subscribe">> = z.strictObject({
  sessionId,
  afterSeq: z.number().int().min(0).exactOptional(),
});

const historyMethods = new Set([
  "turn/started",
  "item/started",
  "item/delta",
  "item/completed",
  "turn/completed",
] as const);
const readPageSchema: z.ZodType<ParamsOf<"session/readPage">> = z.strictObject({
  sessionId,
  cursor: z.strictObject({ generation: z.number().int().nonnegative(), beforeSeq: z.number().int().positive() }),
});
const readItemSchema: z.ZodType<ParamsOf<"session/readItem">> = z.strictObject({
  sessionId,
  turnId,
  itemId,
  version: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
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

const operationId = z.uuid();
const messageInput = z
  .strictObject({
    text: z.string().max(SessionLimits.inputTextMaxLength),
    attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
  })
  .refine(
    (v) => v.text.trim() !== "" || (v.attachments !== undefined && v.attachments.length > 0),
    "must not be blank when no attachments are provided",
  );
export const sessionStartSchema: z.ZodType<ParamsOf<"session/start">> = z.strictObject({
  operationId,
  projectId: projectId.nullable(),
  modelId,
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
  mode: z.enum(PermissionModes).exactOptional(),
  input: messageInput,
});
export const turnStartSchema: z.ZodType<ParamsOf<"turn/start">> = z.strictObject({
  operationId: operationId.exactOptional(),
  sessionId,
  input: messageInput,
});

export const turnInterruptSchema: z.ZodType<ParamsOf<"turn/interrupt">> = z.strictObject({ sessionId, turnId });

export const turnRetrySchema: z.ZodType<ParamsOf<"turn/retry">> = z.strictObject({
  sessionId,
  turnId,
  itemId: itemId.exactOptional(),
});

export const turnEditSchema: z.ZodType<ParamsOf<"turn/edit">> = z.strictObject({
  sessionId,
  turnId,
  itemId,
  input: z.strictObject({
    text: z.string().max(SessionLimits.inputTextMaxLength),
    attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
  }),
});

export const turnEnqueueSchema: z.ZodType<ParamsOf<"turn/enqueue">> = z
  .strictObject({
    sessionId,
    operationId: operationId.exactOptional(),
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
  quotes: draftQuotesSchema.exactOptional(),
  target,
  expectedRevision: z.number().int().nonnegative(),
  text: z.string().max(SessionLimits.inputTextMaxLength),
  attachments: z.array(userAttachmentSchema).max(20).exactOptional(),
});

function canInvoke(action: SessionAction, origin: "local" | "remote", external: boolean): boolean {
  switch (SESSION_ACTIONS[action]) {
    case "metadata":
      return true;
    case "local":
      return origin === "local";
    case "native":
      return !external;
    case "drive":
      return origin === "local" || !external;
  }
}

function actionPolicy(origin: "local" | "remote"): SessionActionPolicy {
  const methods = Object.keys(SESSION_ACTIONS) as SessionAction[];
  return {
    native: methods.filter((action) => canInvoke(action, origin, false)),
    external: methods.filter((action) => canInvoke(action, origin, true)),
    externalRestriction: origin === "remote" ? "local_only" : null,
  };
}

function assertRemoteAction(
  call: { origin: "local" | "remote" },
  sessions: SessionService,
  id: SessionId,
  action: SessionAction,
): void {
  // Preserve the local service's specific errors for retry/edit on external turns.
  if (call.origin === "remote" && !canInvoke(action, call.origin, sessions.getSummary(id)?.executor != null)) {
    throw new SokamiError(
      "permission.forbidden",
      "External executor sessions can only be driven from local connections",
    );
  }
}

/** Registers all `session/*`, `turn/*` and `draft/*` RPC methods. */
export function registerRpc(ctx: Context, sessions: SessionService): void {
  const rpc = ctx.rpc;
  rpc.method("execution/stop", {
    params: z.discriminatedUnion("scope", [
      z.strictObject({ scope: z.literal("all"), operationId: operationId.exactOptional() }),
      z.strictObject({
        scope: z.literal("session"),
        sessionId,
        includeDescendants: z.boolean(),
        operationId: operationId.exactOptional(),
      }),
    ]),
    handler: (params) => sessions.stopExecutions(params),
  });
  rpc.method("execution/getStopReceipt", {
    params: z.strictObject({ operationId }),
    handler: (params) => ({ receipt: sessions.getStopReceipt(params.operationId) }),
  });
  rpc.method("session/list", {
    params: sessionListSchema,
    allowRemote: true,
    handler: (_params, call) => ({ sessions: sessions.list(), actions: actionPolicy(call.origin) }),
  });
  const receipts = createSendReceipts(ctx.storage);
  rpc.method("session/getSendReceipt", {
    params: z.strictObject({ operationId }),
    allowRemote: true,
    handler: (params, call) => ({ receipt: receipts.get(params.operationId, call.origin) }),
  });
  rpc.method("session/start", {
    params: sessionStartSchema,
    allowRemote: true,
    handler: async (params, call) => {
      const accepted = await receipts.run("session/start", params, call.origin, (tx) =>
        sessions.startSession(params, call.origin, tx),
      );
      const session = sessions.getSummary(accepted.sessionId);
      if (!session || !accepted.turnId) throw new SokamiError("session.not_found", "Session no longer exists");
      return { session, turnId: accepted.turnId };
    },
  });
  rpc.method("session/create", {
    params: sessionCreateSchema,
    allowRemote: true,
    handler: (params, call) => {
      if (call.origin === "remote" && params.executor !== undefined && params.executor !== null) {
        throw new SokamiError("permission.forbidden", "External executors can only be attached from local connections");
      }
      const createOpts = { origin: call.origin } as const;
      return params.executor !== undefined && params.executor !== null
        ? sessions.createAsync(params, createOpts).then((session) => ({ session }))
        : { session: sessions.create(params, createOpts) };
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
    allowRemote: true,
    handler: ({ sessionId: id, archived, pinned, tags, worktree, expectedWorktreeId }, call) => {
      if (call.origin === "remote" && worktree !== undefined) {
        throw new SokamiError("permission.forbidden", "Worktree metadata can only be modified from local connections");
      }
      if (worktree === null) {
        const binding = sessions.getSummary(id)?.worktree;
        if (!binding?.inherited || binding.id !== expectedWorktreeId) {
          throw new SokamiError("session.invalid_worktree", "Only a matching borrowed worktree can be released");
        }
      }
      return {
        session: sessions.updateMeta(id, {
          ...(archived === undefined ? {} : { archived }),
          ...(pinned === undefined ? {} : { pinned }),
          ...(tags === undefined ? {} : { tags }),
          ...(worktree === undefined ? {} : { worktree }),
        }),
      };
    },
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
    handler: ({ sessionId: id, modelId: model, protocol, reasoning }, call) => {
      assertRemoteAction(call, sessions, id, "session/setModel");
      return {
        session: sessions.setModel(id, model, reasoning, protocol ?? null),
      };
    },
  });
  rpc.method("session/fork", {
    params: sessionForkSchema,
    allowRemote: true,
    handler: ({ sessionId: id, turnId: turn, cut, workspace }, call) => {
      assertRemoteAction(call, sessions, id, "session/fork");
      return {
        session: sessions.fork(id, turn, cut, {
          origin: call.origin,
          ...(workspace === undefined ? {} : { workspace }),
        }),
      };
    },
  });
  rpc.method("session/rewind", {
    params: sessionRewindSchema,
    allowRemote: true,
    handler: ({ sessionId: id, throughTurnId }, call) => {
      assertRemoteAction(call, sessions, id, "session/rewind");
      return sessions.hasActiveDescendantExecution(id)
        ? sessions.rewindAsync(id, throughTurnId, { origin: call.origin })
        : sessions.rewind(id, throughTurnId, { origin: call.origin });
    },
  });
  rpc.method("session/prepareDelete", {
    params: z.strictObject({ sessionId }),
    allowRemote: true,
    handler: async ({ sessionId: id }, call) => {
      assertRemoteAction(call, sessions, id, "session/delete");
      return { workspace: await sessions.prepareDelete(id, call.signal) };
    },
  });
  rpc.method("session/delete", {
    params: sessionDeleteSchema,
    allowRemote: true,
    handler: async ({ sessionId: id, workspace }, call) => {
      assertRemoteAction(call, sessions, id, "session/delete");
      if (workspace && call.origin !== "local") {
        throw new SokamiError(
          SessionErrorCode.workspaceConfirmationRequired,
          "Confirm workspace deletion on the desktop",
        );
      }
      await sessions.delete(id, workspace, call.signal);
      return {};
    },
  });
  rpc.method("session/subscribe", {
    params: sessionSubscribeSchema,
    allowRemote: true,
    handler: ({ sessionId: id, afterSeq }, call) => {
      const content = sessions.subscribe(call.connection, id, afterSeq, call.origin);
      const cursor = rpc.trackTopic?.(call.connection, sessionTopic(id), historyMethods);
      if (cursor !== undefined) content.subscriptionCursor = cursor;
      return content;
    },
  });
  rpc.method("session/readPage", {
    params: readPageSchema,
    allowRemote: true,
    handler: ({ sessionId: id, cursor }, call) => sessions.readPage(id, cursor, call.origin),
  });
  rpc.method("session/readWindow", {
    params: z.union([
      z.strictObject({ sessionId, generation: z.number().int().nonnegative(), turnId, itemId: itemId.exactOptional() }),
      z.strictObject({
        sessionId,
        newerCursor: z.strictObject({
          generation: z.number().int().nonnegative(),
          afterSeq: z.number().int().positive(),
        }),
      }),
    ]),
    allowRemote: true,
    handler: (params, call) => sessions.readWindow(params, call.origin),
  });
  rpc.method("session/readCompaction", {
    params: z.strictObject({
      sessionId,
      itemId,
      version: z.number().int().positive(),
      offset: z.number().int().nonnegative(),
    }),
    allowRemote: true,
    handler: (params) => sessions.readCompaction(params),
  });
  rpc.method("session/readItem", {
    params: readItemSchema,
    allowRemote: true,
    handler: (params) => sessions.readHistoryItem(params),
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
    allowRemote: true,
    handler: ({ sessionId: id }, call) => {
      assertRemoteAction(call, sessions, id, "session/inspectContext");
      return sessions.inspectContext(id, { remote: call.origin === "remote" });
    },
  });
  rpc.method("session/compact", {
    params: sessionCompactSchema,
    allowRemote: true,
    handler: async ({ sessionId: id, instructions }, call) => {
      assertRemoteAction(call, sessions, id, "session/compact");
      return {
        compaction: await sessions.compact(id, instructions),
      };
    },
  });
  rpc.method("session/refreshPrompt", {
    params: sessionRefreshPromptSchema,
    allowRemote: true,
    handler: ({ sessionId: id }, call) => {
      assertRemoteAction(call, sessions, id, "session/refreshPrompt");
      return sessions.refreshPrompt(id);
    },
  });
  rpc.method("turn/start", {
    params: turnStartSchema,
    allowRemote: true,
    handler: (params, call) => {
      const { sessionId: id, input } = params;
      assertRemoteAction(call, sessions, id, "turn/start");
      if (params.operationId)
        return receipts
          .run("turn/start", params, call.origin, async (tx) => {
            tx.reserve(id);
            const message = { ...input, actor: "human" as const, onTurnPersist: tx.acceptTurn };
            if (sessions.hasBeforeUserMessageHooks()) await sessions.startTurnAsync(id, message);
            else sessions.startTurn(id, message);
          })
          .then(({ turnId }) => {
            if (!turnId) throw new Error("No accepted turn");
            return { turnId };
          });
      const humanInput = { ...input, actor: "human" as const };
      return sessions.hasBeforeUserMessageHooks()
        ? sessions.startTurnAsync(id, humanInput).then((turnId) => ({ turnId }))
        : { turnId: sessions.startTurn(id, humanInput) };
    },
  });
  rpc.method("turn/interrupt", {
    params: turnInterruptSchema,
    allowRemote: true,
    handler: async ({ sessionId: id, turnId: turn }, call) => {
      assertRemoteAction(call, sessions, id, "turn/interrupt");
      await sessions.interruptTurn(id, turn);
      return {};
    },
  });
  rpc.method("turn/retry", {
    params: turnRetrySchema,
    allowRemote: true,
    handler: ({ sessionId: id, turnId: turn, itemId: item }, call) => {
      assertRemoteAction(call, sessions, id, "turn/retry");
      const options = { origin: call.origin, ...(item === undefined ? {} : { itemId: item }) };
      return sessions.hasBeforeUserMessageHooks()
        ? sessions.replayTurnAsync(id, turn, options)
        : sessions.retryTurn(id, turn, options);
    },
  });
  rpc.method("turn/edit", {
    params: turnEditSchema,
    allowRemote: true,
    handler: ({ sessionId: id, turnId: turn, itemId: item, input }, call) => {
      assertRemoteAction(call, sessions, id, "turn/edit");
      const opts = { origin: call.origin, itemId: item } as const;
      return sessions.hasBeforeUserMessageHooks()
        ? sessions.replayTurnAsync(id, turn, opts, input)
        : sessions.editTurn(id, turn, input, opts);
    },
  });
  rpc.method("turn/enqueue", {
    params: turnEnqueueSchema,
    allowRemote: true,
    handler: (params, call) => {
      const { sessionId: id, text, attachments, mode } = params;
      assertRemoteAction(call, sessions, id, "turn/enqueue");
      if (params.operationId)
        return receipts
          .run("turn/enqueue", params, call.origin, (tx) => {
            tx.reserve(id);
            sessions.enqueueTurn(id, { ...params, actor: "human", onPersist: tx.acceptMessage });
          })
          .then(({ messageId, createdAt, position }) => {
            if (!messageId || position === undefined) throw new Error("No accepted queue entry");
            return {
              message: {
                id: messageId,
                sessionId: id,
                text,
                ...(attachments?.length ? { attachments } : {}),
                mode,
                position,
                createdAt,
                updatedAt: createdAt,
              },
            };
          });
      return {
        message: sessions.enqueueTurn(id, {
          text,
          ...(attachments === undefined ? {} : { attachments }),
          mode,
          actor: "human",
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
  rpc.method("turn/queueRestoreDraft", {
    params: z.strictObject({
      sessionId,
      messageId: queuedMessageId,
      updatedAt: z.number().int().nonnegative(),
      expectedRevision: z.number().int().nonnegative(),
    }),
    handler: ({ sessionId, messageId, updatedAt, expectedRevision }) =>
      sessions.restoreQueuedDraft(sessionId, messageId, updatedAt, expectedRevision),
  });
  rpc.method("turn/queueRemove", {
    params: turnQueueRemoveSchema,
    allowRemote: true,
    handler: ({ sessionId: id, messageId }, call) => {
      assertRemoteAction(call, sessions, id, "turn/queueRemove");
      sessions.removeQueue(id, messageId);
      return {};
    },
  });
  rpc.method("turn/queuePromote", {
    params: turnQueuePromoteSchema,
    allowRemote: true,
    handler: ({ sessionId: id, messageId, mode }, call) => {
      assertRemoteAction(call, sessions, id, "turn/queuePromote");
      return { messages: sessions.promoteQueue(id, messageId, mode) };
    },
  });
  rpc.method("draft/get", {
    params: draftGetSchema,
    allowRemote: true,
    handler: ({ target: place }, call) => {
      if (call.origin === "remote" && place.kind === "new")
        throw new SokamiError("permission.forbidden", "New drafts are device-local");
      return sessions.getDraftRecord(place);
    },
  });
  rpc.method("draft/set", {
    params: draftSetSchema,
    allowRemote: true,
    handler: ({ target: place, text, attachments, expectedRevision, quotes }, call) => {
      if (call.origin === "remote" && place.kind === "new")
        throw new SokamiError("permission.forbidden", "New drafts are device-local");
      return { revision: sessions.setDraft(place, text, expectedRevision, attachments, quotes) };
    },
  });
}
