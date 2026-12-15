// Host plugin `changes`: dual-track turn change tracking, structured diffs, and conflict-aware reversible Undo/Redo.

import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { invalidateLegacyAbsoluteGitSnapshots } from "./migrations/0002-invalidate-legacy-absolute-git-snapshots.ts";
import { checkpointJournal } from "./migrations/0003-checkpoint.ts";
import { gitTracking } from "./migrations/0004-git-tracking.ts";
import { ChangesLimits } from "./protocol.ts";
import { ChangesService } from "./service.ts";
import { createChangesStore } from "./store.ts";

export type { ChangesService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    changes: ChangesService;
  }
  interface Events {
    /** Emitted after manual `changes/undo` or `changes/redo` writes one or more files back to disk. */
    "changes/applied"(info: { cwd: string; paths: readonly string[]; projectId?: ProjectId | null }): void;
  }
}

export const name = "changes";
export const inject = ["storage", "rpc", "sessions", "tools", "platform"];

export const Config = z.strictObject({
  maxFileBytes: z
    .number()
    .int()
    .min(1024)
    .max(16 * 1024 * 1024)
    .default(ChangesLimits.maxFileBytes),
  maxSessionBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .default(ChangesLimits.maxSessionBytes),
  diffTimeoutMs: z.number().int().min(10).max(5000).default(ChangesLimits.diffTimeoutMs),
});

const sessionIdSchema = z.custom<SessionId>((value) => isId("ses", value), "must be a session ID");
const turnIdSchema = z.custom<TurnId>((value) => isId("trn", value), "must be a turn ID");

const listParamsSchema: z.ZodType<ParamsOf<"changes/list">> = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
});

const listSessionParamsSchema: z.ZodType<ParamsOf<"changes/listSession">> = z.strictObject({
  sessionId: sessionIdSchema,
});

const diffParamsSchema: z.ZodType<ParamsOf<"changes/diff">> = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  path: z.string().min(1).max(32767),
});

const actionParamsSchema: z.ZodType<ParamsOf<"changes/undo">> = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  paths: z.array(z.string().min(1).max(32767)).max(2000).exactOptional(),
  force: z.boolean().exactOptional(),
});

const checkpointParamsSchema = z.strictObject({ sessionId: sessionIdSchema, throughTurnId: turnIdSchema });

export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const dataDir = ctx.platform.paths().data;
  const changesRootDir = join(dataDir, "changes");
  const scratchBaseDir = join(dataDir, "changes-scratch");

  ctx.storage.migrate("changes", [initial, invalidateLegacyAbsoluteGitSnapshots, checkpointJournal, gitTracking]);
  const store = createChangesStore({
    storage: ctx.storage,
    changesRootDir,
    maxFileBytes: config.maxFileBytes,
    maxSessionBytes: config.maxSessionBytes,
  });

  store.restore.markInterrupted();
  const service = new ChangesService(ctx, {
    store,
    sessions: ctx.sessions,
    rpc: ctx.rpc,
    scratchBaseDir,
    maxFileBytes: config.maxFileBytes,
    diffTimeoutMs: config.diffTimeoutMs,
    now: Date.now,
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  ctx.effect(() => () => service.closeCaptures());

  // Clean up any orphaned snapshot directories left by deleted sessions and crash-orphaned scratch snapshots.
  const validSessions = new Set<string>(ctx.sessions.list().map((summary) => summary.id));
  void store.pruneOrphanDirectories(validSessions);
  void readdir(scratchBaseDir)
    .then((entries) =>
      Promise.all(
        entries
          .filter((entry) => entry.startsWith("snap-"))
          .map((entry) => rm(join(scratchBaseDir, entry), { recursive: true, force: true }).catch(() => {})),
      ),
    )
    .catch(() => {});

  // Hook into turn lifecycle & tool pre-execution.
  ctx.on("sessions/turnStarted", (info) => {
    service.onTurnStarted(info);
  });
  ctx.on("sessions/turnFinishing", async (info) => {
    await service.onTurnFinishing(info);
  });
  ctx.on("sessions/deleted", async (sessionId) => {
    await service.deleteSession(sessionId);
  });
  ctx.on("sessions/eventAppended", ({ sessionId, event }) => {
    if (event.type !== "session.rewound") return;
    const events = ctx.sessions.getEvents(sessionId);
    const anchorId = events.find(
      (item) => item.seq === event.body.keepThroughSeq && item.type === "turn.completed",
    )?.turnId;
    const rewound = new Set<TurnId>([event.body.fromTurnId]);
    for (const item of events) {
      if (item.seq > event.body.keepThroughSeq && item.seq < event.seq && item.turnId !== null) {
        rewound.add(item.turnId);
      }
    }
    void service
      .deleteTurns(sessionId, Array.from(rewound), anchorId ?? undefined)
      .then((removed) => {
        if (removed.length > 0) {
          ctx.rpc.notify("changes/pruned", { sessionId, turnIds: removed });
        }
        ctx.rpc.notifyOrigin("local", "changes/restoreUpdated", { sessionId });
      })
      .catch((error: unknown) => {
        logger.warn("failed to prune rewound turn changes", { sessionId, error });
      });
  });

  ctx.tools.addPreExecuteHook(async ({ tool, target, ctx: execCtx }) => {
    await service.onBeforeToolExecute({
      toolName: tool.name,
      category: tool.category,
      target,
      ctx: execCtx,
    });
  });

  ctx.tools.addPostExecuteHook(({ tool, result, ctx: execCtx }) => {
    const before = result.details?.beforeWriteHash;
    const hash = result.details?.writtenHash;
    const modified = result.paths?.modified;
    if (
      !result.isError &&
      typeof hash === "string" &&
      (before === null || typeof before === "string") &&
      modified?.length === 1 &&
      modified[0]
    ) {
      service.onToolWritten(execCtx, tool.name, modified[0], before, hash);
    }
    return undefined;
  });

  // Register RPC methods.
  ctx.rpc.method("changes/list", {
    params: listParamsSchema,
    allowRemote: true,
    handler: ({ sessionId, turnId }) => service.list(sessionId, turnId),
  });
  ctx.rpc.method("changes/listSession", {
    params: listSessionParamsSchema,
    allowRemote: true,
    handler: ({ sessionId }) => ({ turns: service.listSession(sessionId) }),
  });
  ctx.rpc.method("changes/diff", {
    params: diffParamsSchema,
    allowRemote: true,
    handler: ({ sessionId, turnId, path }, call) => service.diff(sessionId, turnId, path, call.signal),
  });
  const handleChangeAction =
    (run: typeof service.undo) =>
    async ({ sessionId, turnId, paths, force }: z.output<typeof actionParamsSchema>) => {
      if (paths === undefined && run === service.undo) {
        paths = service
          .list(sessionId, turnId)
          .files.filter((file) => file.origin !== "unknown")
          .map((file) => file.path);
      }
      const result = await run
        .call(service, sessionId, turnId, {
          ...(paths === undefined ? {} : { paths }),
          ...(force === undefined ? {} : { force }),
        })
        .finally(() => {
          if (force) ctx.rpc.notifyOrigin("local", "changes/restoreUpdated", { sessionId });
        });
      if (result.changedCount > 0) {
        const applied = result.results.filter((item) => item.outcome === "done").map((item) => item.path);
        const cwd = ctx.sessions.resolveCwd(sessionId);
        const projectId = ctx.sessions.getSummary(sessionId)?.projectId ?? null;
        ctx.parallel("changes/applied", { cwd, paths: applied, projectId }).catch(() => {});
      }
      return result;
    };
  ctx.rpc.method("changes/undo", { params: actionParamsSchema, handler: handleChangeAction(service.undo) });
  ctx.rpc.method("changes/redo", { params: actionParamsSchema, handler: handleChangeAction(service.redo) });
  ctx.rpc.method("changes/prepareRestore", {
    params: checkpointParamsSchema.extend({
      includeUnknown: z.boolean().exactOptional(),
    }),
    handler: ({ sessionId, throughTurnId, includeUnknown }) =>
      service.prepareRestore(sessionId, throughTurnId, includeUnknown),
  });
  ctx.rpc.method("changes/getRestoreStatus", {
    params: listSessionParamsSchema,
    handler: ({ sessionId }) => ({ operations: service.getRestoreStatus(sessionId) }),
  });
  async function withRestoreNotifications<T extends { paths: readonly string[] }>(
    sessionId: SessionId,
    run: () => Promise<T>,
  ) {
    const cwd = ctx.sessions.resolveCwd(sessionId);
    const projectId = ctx.sessions.getSummary(sessionId)?.projectId ?? null;
    try {
      const result = await run();
      void ctx
        .parallel("changes/applied", { cwd, paths: result.paths, projectId })
        .catch((error) => logger.warn("failed to notify file changes", { sessionId, error }));
      return result;
    } finally {
      ctx.rpc.notifyOrigin("local", "changes/restoreUpdated", { sessionId });
    }
  }
  ctx.rpc.method("changes/restoreCheckpoint", {
    params: checkpointParamsSchema.extend({
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      force: z.boolean().exactOptional(),
      includeUnknown: z.boolean().exactOptional(),
    }),
    handler: ({ sessionId, throughTurnId, revision, force, includeUnknown }) =>
      withRestoreNotifications(sessionId, () =>
        service.restoreCheckpoint(sessionId, throughTurnId, revision, force, includeUnknown),
      ),
  });
  ctx.rpc.method("changes/recoverPreviousFiles", {
    params: z.strictObject({ sessionId: sessionIdSchema, id: z.uuid() }),
    handler: ({ sessionId, id }) =>
      withRestoreNotifications(sessionId, () => service.recoverPreviousFiles(sessionId, id)),
  });
}
