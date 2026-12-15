// Host plugin `search`: derived SQLite FTS5 index (`<dataDir>/search-index.db`), RPCs, and `session_search` tool.

import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { type CredentialId, isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type {} from "@sokami/host-platform";
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { SearchSettingsKey } from "./protocol.ts";
import { SearchService } from "./service.ts";
import { buildStatisticalShapeDigest } from "./text.ts";

export type { SearchService } from "./service.ts";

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
export const sessionMessagesSchema: z.ZodType<ParamsOf<"search/sessionMessages">> = z.strictObject({
  query: z.string().trim().min(1).max(200),
});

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
const queryMemoriesSchema: z.ZodType<ParamsOf<"search/queryMemories">> = z.strictObject({
  query: z.string().max(400),
  scope: z.enum(["global", "project", "all"]).exactOptional(),
  projectId: projectIdSchema.nullable().exactOptional(),
  limit: z.number().int().min(1).max(50).exactOptional(),
});
const setEmbeddingApiKeySchema: z.ZodType<ParamsOf<"search/setEmbeddingApiKey">> = z.strictObject({
  apiKey: z.string().max(4096).nullable(),
});
const emptySchema = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(SearchSettingsKey.modelToolEnabled, { schema: z.boolean(), default: true });
  ctx.settings.declare(SearchSettingsKey.modelToolDefaultScope, {
    schema: z.enum(["project", "all"]),
    default: "project",
  });
  ctx.settings.declare(SearchSettingsKey.embeddingBaseUrl, { schema: z.string().max(4096), default: "" });
  ctx.settings.declare(SearchSettingsKey.embeddingModel, { schema: z.string().max(256), default: "" });
  ctx.settings.declare(SearchSettingsKey.embeddingCredentialId, {
    schema: z.custom<CredentialId>((v) => isId("crd", v)).nullable(),
    default: null,
  });

  const dbPath = join(ctx.platform.paths().data, "search-index.db");
  let sessions:
    | Pick<SessionService, "listSearchHeads" | "getSearchHead" | "readSearchPage" | "getSummary" | "getMessageItemId">
    | undefined;
  let credentials: Pick<CredentialsService, "get" | "set" | "delete"> | undefined;

  let resources: ResourceService | undefined;
  ctx.plugin({
    name: "search",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });

  const service = new SearchService(ctx, {
    readOutput: async (sessionId, id) => {
      if (!resources?.isOwnedBySession(id, sessionId) || resources.get(id)?.kind !== "tool_output")
        throw new Error("No owned tool output resource");
      return resources.readBuffer(id);
    },
    dbPath,
    getSessions: () => sessions,
    getSettings: () => ctx.settings,
    getCredentials: () => credentials,
    scheduler: ctx.platform.scheduler,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.plugin({
    name: "search",
    inject: ["credentials"],
    apply(inner: Context) {
      credentials = inner.credentials;
      inner.effect(() => () => {
        credentials = undefined;
      });
    },
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.onProjectRemoved(projectId);
  });

  ctx.plugin({
    name: "search",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.rpc.method("search/sessionMessages", {
        allowRemote: true,
        params: sessionMessagesSchema,
        handler: ({ query }) => service.querySessionMessages(query, inner.sessions),
      });
      inner.on("sessions/created", (sessionId) => {
        service.onSessionCreated(sessionId);
      });
      inner.on("sessions/eventAppended", ({ sessionId, event, summary }) => {
        service.onEventAppended(sessionId, event, summary);
      });
      inner.on("sessions/deleted", (sessionId) => {
        service.onSessionDeleted(sessionId);
      });
      inner.sessions.registerContextSource({
        id: "post-compaction-recall",
        auxiliary: true,
        order: 35,
        refreshWhenChanged: true,
        collect: ({ sessionId, events, incomingUser }) =>
          service.collectPostCompactionRecall(sessionId, events, incomingUser),
      });
      // Compare per-session cursors even after a clean stop. An empty session may legitimately have zero hits.
      void service.scheduleBackfill();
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
      inner.tools.registerOutputIndexer({
        isAvailable: (sessionId) => service.isOutputIndexingAvailable(sessionId),
        describeOutput: (text) => buildStatisticalShapeDigest(text, 512),
        hasLostBet: (sessionId, toolKey) => service.hasLostBet(sessionId, toolKey),
        markLostBet: (sessionId, toolKey) => service.markLostBet(sessionId, toolKey),
      });
    },
  });

  ctx.rpc.method("search/query", {
    params: querySchema,
    handler: (params) => {
      const result = service.query(params, true);
      const source = sessions;
      if (!source) return result;
      return {
        ...result,
        hits: result.hits.map((hit) => {
          if (!hit.turnId) return hit;
          const itemId = source.getMessageItemId(hit.sessionId, hit.turnId, hit.seq, hit.kind === "tool_output");
          return itemId ? { ...hit, itemId } : hit;
        }),
      };
    },
  });
  ctx.rpc.method("search/queryMemories", {
    params: queryMemoriesSchema,
    handler: (params, call) => service.queryMemories({ ...params, signal: call.signal }),
  });
  ctx.rpc.method("search/rebuild", {
    params: emptySchema,
    handler: async () => ({ status: await service.rebuild() }),
  });
  ctx.rpc.method("search/status", {
    params: emptySchema,
    handler: () => ({ status: service.status() }),
  });
  ctx.rpc.method("search/setEmbeddingApiKey", {
    params: setEmbeddingApiKeySchema,
    handler: ({ apiKey }) => service.setEmbeddingApiKey(apiKey),
  });
  ctx.rpc.method("search/getEmbeddingConfig", {
    params: emptySchema,
    handler: () => service.getEmbeddingConfigSummary(),
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
