// Host plugin `projects`: the register of local folders as projects. Provides ctx.projects and project/*.

import { realpath, stat } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type only: they bring in the declarations of ctx.rpc and ctx.storage.
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-storage";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { createRegistry } from "./registry.ts";
import { registerRpc } from "./rpc.ts";
import { ProjectService } from "./service.ts";

export type { Project } from "./protocol.ts";
export type { RemovedProject } from "./registry.ts";
export type { ProjectService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    projects: ProjectService;
  }
  interface Events {
    /** A project was removed and the removal is committed. Dispatched with `ctx.parallel`. */
    "projects/removed"(projectId: ProjectId): void;
    /** A project was relocated to a different directory and the update is committed. Dispatched with `ctx.parallel`. */
    "projects/relocated"(projectId: ProjectId, previousPath: string, nextPath: string): void;
  }
}

export const name = "projects";
export const inject = ["storage", "rpc"];

export const Config = z.strictObject({
  /** The longest wait for one folder check, in milliseconds. */
  folderCheckTimeoutMs: z.number().int().min(1).max(60_000).default(3000),
});

/** Runs the migration, registers the methods and provides the service. */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  ctx.storage.migrate("projects", [initial]);
  const registry = createRegistry({
    storage: ctx.storage,
    fs: { stat, realpath },
    folderCheckTimeoutMs: config.folderCheckTimeoutMs,
    platform: process.platform,
    now: Date.now,
    notifyUpdated: (project) => rpc.notify("project/updated", { project }),
    notifyRemoved: (projectId) => rpc.notify("project/removed", { projectId }),
    emitRemoved: (projectId) => {
      // Not awaited: a failing listener does not undo a removal that is already committed.
      ctx.parallel("projects/removed", projectId).catch((error: unknown) => {
        logger.error("event listeners failed", { event: "projects/removed", error });
      });
    },
    emitRelocated: (projectId, previousPath, nextPath) => {
      ctx.parallel("projects/relocated", projectId, previousPath, nextPath).catch((error: unknown) => {
        logger.error("event listeners failed", { event: "projects/relocated", error });
      });
    },
    warn: (message, fields) => logger.warn(message, fields),
  });
  ctx.effect(() => () => registry.stop());
  registerRpc(ctx, registry);
  new ProjectService(ctx, registry);
}
