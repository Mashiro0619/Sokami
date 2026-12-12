// Host plugin `memory`: transparent Markdown memories, anti-resurrection tombstones, context index, tools, and opt-in distillation.

import type { Context } from "@deepseek-ai/cordis";
import {
  isId,
  type MemoryTombstoneId,
  type ModelId,
  type ParamsOf,
  type ProjectId,
  type SessionId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type { SearchService } from "@sokami/host-search";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { tombstoneSummary } from "./migrations/0002-tombstone-summary.ts";
import { MemorySettingsKey } from "./protocol.ts";
import { MemoryService } from "./service.ts";

export type { MemoryService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    memory: MemoryService;
  }
}

export const name = "memory";
export const inject = ["storage", "rpc", "settings"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((v) => isId("prj", v));
const sessionIdSchema = z.custom<SessionId>((v) => isId("ses", v));
const tombstoneIdSchema = z.custom<MemoryTombstoneId>((v) => isId("mem", v));
const scopeSchema = z.enum(["global", "project"]);
const typeSchema = z.enum(["user", "feedback", "project", "reference"]);

const requireProjectForProjectScope = <T extends { scope: "global" | "project"; projectId?: ProjectId | null }>(
  v: T,
): boolean => v.scope !== "project" || (v.projectId !== undefined && v.projectId !== null);

const listSchema: z.ZodType<ParamsOf<"memory/list">> = z
  .strictObject({
    scope: scopeSchema,
    projectId: projectIdSchema.nullable().exactOptional(),
    ensureDir: z.boolean().exactOptional(),
  })
  .refine(requireProjectForProjectScope, 'projectId is required when scope is "project"');
const readSchema: z.ZodType<ParamsOf<"memory/read">> = z
  .strictObject({
    scope: scopeSchema,
    projectId: projectIdSchema.nullable().exactOptional(),
    slug: z.string().min(1).max(128),
  })
  .refine(requireProjectForProjectScope, 'projectId is required when scope is "project"');
const writeSchema: z.ZodType<ParamsOf<"memory/write">> = z
  .strictObject({
    scope: scopeSchema,
    projectId: projectIdSchema.nullable().exactOptional(),
    slug: z.string().min(1).max(128),
    name: z.string().min(1).max(160),
    description: z.string().max(400),
    type: typeSchema,
    body: z.string().max(64_000),
  })
  .refine(requireProjectForProjectScope, 'projectId is required when scope is "project"');
const deleteSchema: z.ZodType<ParamsOf<"memory/delete">> = z
  .strictObject({
    scope: scopeSchema,
    projectId: projectIdSchema.nullable().exactOptional(),
    slug: z.string().min(1).max(128),
  })
  .refine(requireProjectForProjectScope, 'projectId is required when scope is "project"');
const listTombstonesSchema: z.ZodType<ParamsOf<"memory/listTombstones">> = z.strictObject({
  scope: scopeSchema.exactOptional(),
  projectId: projectIdSchema.nullable().exactOptional(),
});
const clearTombstoneSchema: z.ZodType<ParamsOf<"memory/clearTombstone">> = z.strictObject({
  id: tombstoneIdSchema,
});
const distillSessionSchema: z.ZodType<ParamsOf<"memory/distillSession">> = z.strictObject({
  sessionId: sessionIdSchema,
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.storage.migrate("memory", [initial, tombstoneSummary]);
  // Product Decision #1: Background automatic distillation is OPT-IN (default OFF).
  ctx.settings.declare(MemorySettingsKey.distillationEnabled, { schema: z.boolean(), default: false });
  ctx.settings.declare(MemorySettingsKey.distillationModel, {
    schema: z.custom<ModelId>((v) => isId("mdl", v)).nullable(),
    default: null,
  });

  let dataDir: string | undefined;
  let sessions: Pick<SessionService, "getSummary" | "getEvents" | "recordAuxiliaryUsage"> | undefined;
  let models: Pick<ModelService, "stream" | "getModel"> | undefined;
  let search:
    | (Pick<SearchService, "syncMemoryDocument" | "removeMemoryDocument" | "queryMemories"> &
        Partial<Pick<SearchService, "pruneMemoryScope" | "onIndexRecreated">>)
    | undefined;

  const service = new MemoryService(ctx, {
    storage: ctx.storage,
    getDataDir: () => dataDir,
    getSessions: () => sessions,
    getModels: () => models,
    getSettings: () => ctx.settings,
    getRpc: () => ctx.rpc,
    getSearch: () => search,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.plugin({
    name: "memory",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      if (search !== undefined) {
        service.syncAllScopesToSearch();
      }
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });
  ctx.plugin({
    name: "memory",
    inject: ["models"],
    apply(inner: Context) {
      models = inner.models;
      inner.effect(() => () => {
        models = undefined;
      });
    },
  });
  ctx.plugin({
    name: "memory",
    inject: ["search"],
    apply(inner: Context) {
      search = inner.search;
      if (dataDir !== undefined) {
        service.syncAllScopesToSearch();
      }
      const unsubRecreate = inner.search.onIndexRecreated?.(() => {
        service.syncAllScopesToSearch();
      });
      inner.effect(() => () => {
        unsubRecreate?.();
        search = undefined;
      });
    },
  });

  ctx.settings.watch(MemorySettingsKey.distillationEnabled, (enabled) => {
    if (!enabled) {
      service.clearAllIdleTimers();
    }
  });

  ctx.plugin({
    name: "memory",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.sessions.registerContextSource({
        id: "memory-index",
        auxiliary: true,
        order: 25,
        refreshWhenChanged: true,
        collect: ({ projectId, events }) => service.renderIndexForContext(projectId, events),
      });
      inner.on("sessions/turnStarted", ({ sessionId }) => {
        service.cancelIdleDistillation(sessionId);
      });
      inner.on("sessions/turnCompleted", ({ sessionId, status }) => {
        if (status === "completed") {
          service.scheduleDistillationIfEligible(sessionId);
        }
      });
      inner.on("sessions/eventAppended", ({ sessionId, event }) => {
        if (event.type === "session.rewound" || (event.type === "turn.started" && event.body.retryOf !== undefined)) {
          service.invalidateDistillation(sessionId);
        }
      });
      inner.on("sessions/deleted", (sessionId) => {
        service.onSessionDeleted(sessionId);
      });
      inner.effect(() => () => {
        sessions = undefined;
      });
    },
  });

  ctx.plugin({
    name: "memory",
    inject: ["tools"],
    apply(inner: Context) {
      inner.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));
      inner.tools.addPreGuardHook(({ tool, ctx: execCtx }) => {
        if ((execCtx.delegationDepth ?? 0) <= 0) return undefined;
        if (tool.name === "memory_save") {
          return {
            decision: "deny",
            outcome: "denied",
            reason:
              "Delegated subagents cannot mutate persistent memories (`memory_save` is restricted to root sessions). Report durable findings back to the parent session instead.",
          };
        }
        if (tool.name === "memory_delete") {
          return {
            decision: "deny",
            outcome: "denied",
            reason:
              "Delegated subagents cannot delete persistent memories (`memory_delete` is restricted to root sessions).",
          };
        }
        return undefined;
      });
    },
  });

  ctx.rpc.method("memory/list", {
    params: listSchema,
    handler: ({ scope, projectId, ensureDir }) =>
      service.list(scope, projectId ?? null, ensureDir === undefined ? undefined : { ensureDir }),
  });
  ctx.rpc.method("memory/read", {
    params: readSchema,
    handler: ({ scope, projectId, slug }) => ({ document: service.read(scope, slug, projectId ?? null) }),
  });
  ctx.rpc.method("memory/write", {
    params: writeSchema,
    handler: (params) => ({ document: service.write(params, { clearMatchingTombstone: true }) }),
  });
  ctx.rpc.method("memory/delete", {
    params: deleteSchema,
    handler: ({ scope, projectId, slug }) => ({ tombstone: service.delete(scope, slug, projectId ?? null) }),
  });
  ctx.rpc.method("memory/listTombstones", {
    params: listTombstonesSchema,
    handler: (params) => ({ tombstones: service.listTombstones(params) }),
  });
  ctx.rpc.method("memory/clearTombstone", {
    params: clearTombstoneSchema,
    handler: ({ id }) => {
      service.clearTombstone(id);
      return {};
    },
  });
  ctx.rpc.method("memory/distillSession", {
    params: distillSessionSchema,
    handler: ({ sessionId }) => service.distillSession(sessionId),
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
