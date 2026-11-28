// Host plugin `search`: derived SQLite FTS5 index (`<dataDir>/search-index.db`), RPCs, and `session_search` tool.

import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { SearchSettingsKey } from "./protocol.ts";
import { SearchService } from "./service.ts";

export type { SearchService } from "./service.ts";
export {
  buildCjkBigrams,
  buildFtsQuery,
  buildHighlightedPreview,
  buildHighlightedSnippet,
  capToolOutputForIndex,
  parseFtsClauses,
  prepareFtsText,
} from "./text.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    search: SearchService;
  }
}

export const name = "search";
export const inject = ["platform", "rpc", "settings"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((v) => isId("prj", v));
const sessionIdSchema = z.custom<SessionId>((v) => isId("ses", v));
const docKindSchema = z.enum(["title", "user", "assistant", "tool_output"]);

const querySchema: z.ZodType<ParamsOf<"search/query">> = z.strictObject({
  query: z.string().max(400),
  projectId: projectIdSchema.nullable().exactOptional(),
  sessionId: sessionIdSchema.exactOptional(),
  includeToolOutputs: z.boolean().exactOptional(),
  includeArchived: z.boolean().exactOptional(),
  includeSubagents: z.boolean().exactOptional(),
  kinds: z.array(docKindSchema).min(1).max(4).exactOptional(),
  limit: z.number().int().min(1).max(100).exactOptional(),
});
const emptySchema = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(SearchSettingsKey.modelToolEnabled, { schema: z.boolean(), default: true });
  ctx.settings.declare(SearchSettingsKey.modelToolDefaultScope, {
    schema: z.enum(["project", "all"]),
    default: "project",
  });

  const dbPath = join(ctx.platform.paths().data, "search-index.db");
  let sessions: Pick<SessionService, "list" | "getSummary" | "getEvents"> | undefined;

  const service = new SearchService(ctx, {
    dbPath,
    getSessions: () => sessions,
    getSettings: () => ctx.settings,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.onProjectRemoved(projectId);
  });

  ctx.plugin({
    name: "search",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.on("sessions/created", (sessionId) => {
        service.onSessionCreated(sessionId);
      });
      inner.on("sessions/eventAppended", ({ sessionId, event, summary }) => {
        service.onEventAppended(sessionId, event, summary);
      });
      inner.on("sessions/deleted", (sessionId) => {
        service.onSessionDeleted(sessionId);
      });
      // Non-blocking chunked backfill when freshly created, incomplete, or empty while sessions already exist.
      const { documentCount } = service.status();
      if (service.needsBackfill || (documentCount === 0 && inner.sessions.list().length > 0)) {
        void service.scheduleBackfill();
      }
      inner.effect(() => () => {
        sessions = undefined;
      });
    },
  });

  ctx.plugin({
    name: "search",
    inject: ["tools"],
    apply(inner: Context) {
      inner.tools.registerDynamicProvider(service.createDynamicToolProvider());
    },
  });

  ctx.rpc.method("search/query", {
    params: querySchema,
    handler: (params) => service.query(params),
  });
  ctx.rpc.method("search/rebuild", {
    params: emptySchema,
    handler: async () => ({ status: await service.rebuild() }),
  });
  ctx.rpc.method("search/status", {
    params: emptySchema,
    handler: () => ({ status: service.status() }),
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
