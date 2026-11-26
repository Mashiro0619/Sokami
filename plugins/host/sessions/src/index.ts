// Host plugin `sessions`: session events, summaries and drafts; runs turns. Provides ctx.sessions, session/*,
// turn/* and draft/*.

import { release, version } from "node:os";
import type { Context } from "@deepseek-ai/cordis";
// Type only: they bring in the declarations of the services this plugin injects.
import type {} from "@sokami/host-models";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-storage";
import { z } from "zod";
import { createAutoTitle } from "./auto-title.ts";
import { initial } from "./migrations/0001-initial.ts";
import { sessionProtocol } from "./migrations/0002-session-protocol.ts";
import { recoverTurns } from "./recover-turns.ts";
import { registerRpc } from "./rpc.ts";
import { createTurnRunner } from "./run-turn.ts";
import { SessionService } from "./service.ts";
import { createSessionStore } from "./store.ts";
import { type ProjectLookup, readSummary, registeredProject } from "./summary.ts";

export type { SessionService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    sessions: SessionService;
  }
}

export const name = "sessions";
export const inject = ["storage", "rpc", "projects", "models"];

export const Config = z.strictObject({
  /** Whether a title is requested after the first completed turn. */
  autoTitle: z.boolean().default(true),
  /** The most graphemes an automatic title has. */
  autoTitleMaxLength: z.number().int().min(1).max(100).default(60),
  /** The output limit of the title request; never more than the model's own. */
  autoTitleMaxOutputTokens: z.number().int().min(16).default(1024),
});

/**
 * Runs the migration, ends the turns the last run left open, drops drafts of projects that are gone, then
 * registers the methods and provides the service. All of it is synchronous: it is done before the first request.
 */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  const models = ctx.models;
  const projects = ctx.projects;
  const project: ProjectLookup = (id) => projects.get(id);

  ctx.storage.migrate("sessions", [initial, sessionProtocol]);
  const store = createSessionStore(ctx.storage);

  const recovered = recoverTurns(store, Date.now);
  if (recovered > 0) logger.info("interrupted turns recovered", { count: recovered });
  for (const projectId of store.draftProjects()) {
    if (registeredProject(projectId, project) === null) store.setDraft("new", projectId, "");
  }

  const titles = createAutoTitle({
    store,
    models,
    rpc,
    summaryOf: (summary) => readSummary(summary, project),
    now: Date.now,
    config,
    warn: (message, fields) => logger.warn(message, fields),
    error: (message, fields) => logger.error(message, fields),
  });
  const runner = createTurnRunner({
    store,
    models,
    rpc,
    project: (summary) => registeredProject(summary.projectId, project),
    summaryOf: (summary) => readSummary(summary, project),
    now: Date.now,
    os: () => `${version()} ${release()}`,
    error: (message, fields) => logger.error(message, fields),
    onCompleted: (sessionId, step) => titles.consider(sessionId, step),
  });
  const sessions = new SessionService(ctx, { store, runner, titles, rpc, models, project, now: Date.now });

  // Nothing is rewritten: the summaries of the project's sessions read differently now, so they are sent again.
  ctx.on("projects/removed", (projectId) => {
    for (const summary of store.summaries()) {
      if (summary.projectId !== projectId) continue;
      rpc.notify("session/updated", { session: readSummary(summary, project) });
    }
    store.setDraft("new", projectId, "");
  });
  registerRpc(ctx, sessions);
  // One function, because the order matters: no new title request, then the turns, then the title requests.
  ctx.effect(() => async () => {
    titles.close();
    const turnsOver = runner.shutdown();
    const titlesOver = titles.shutdown();
    await Promise.all([turnsOver, titlesOver]);
  });
}
