// Host plugin `mcp`: Stdio & Streamable HTTP MCP clients, OAuth 2.1, `.mcp.json` trust gate, and deferred tool loading.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type {} from "@sokami/host-platform";
import type { ProjectService } from "@sokami/host-projects";
import type {} from "@sokami/host-references";
import type {} from "@sokami/host-rpc";
import type { SandboxService } from "@sokami/host-sandbox";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { secretAcl } from "./migrations/0002-secret-acl.ts";
import { sessionTools } from "./migrations/0003-session-tools.ts";
import { type McpServerConfig, McpSettingsKey } from "./protocol.ts";
import { McpService } from "./service.ts";

export { computeServerTrustDigest, sanitizeMcpToolName } from "./config.ts";
export type { McpService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    mcp: McpService;
  }
}

export const name = "mcp";
export const inject = ["storage", "rpc", "settings"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value));
const toolLoadingSchema = z.enum(["auto", "eager", "deferred"]);
const stringRecordSchema = z.record(z.string().min(1).max(200), z.string().max(4096));

const serverConfigSchema: z.ZodType<McpServerConfig> = z.strictObject({
  name: z.string().min(1).max(128),
  transport: z.enum(["stdio", "http"]),
  command: z.string().min(1).max(1024).exactOptional(),
  args: z.array(z.string().max(2048)).max(128).exactOptional(),
  env: stringRecordSchema.exactOptional(),
  cwd: z.string().max(1024).exactOptional(),
  url: z.string().min(1).max(2048).exactOptional(),
  headers: stringRecordSchema.exactOptional(),
  enabled: z.boolean().exactOptional(),
  disabledTools: z.array(z.string().min(1).max(128)).max(500).exactOptional(),
  toolLoading: toolLoadingSchema.exactOptional(),
  startupTimeoutSec: z.number().int().min(3).max(180).exactOptional(),
  toolTimeoutSec: z.number().int().min(5).max(300).exactOptional(),
  oauth: z
    .strictObject({
      enabled: z.boolean().exactOptional(),
      clientId: z.string().min(1).max(256).exactOptional(),
      scopes: z.array(z.string().min(1).max(128)).max(32).exactOptional(),
    })
    .exactOptional(),
});

const listServersSchema: z.ZodType<ParamsOf<"mcp/listServers">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
});
const upsertServerSchema: z.ZodType<ParamsOf<"mcp/upsertServer">> = z.strictObject({
  config: serverConfigSchema,
});
const removeServerSchema: z.ZodType<ParamsOf<"mcp/removeServer">> = z.strictObject({
  name: z.string().min(1).max(128),
});
const setServerEnabledSchema: z.ZodType<ParamsOf<"mcp/setServerEnabled">> = z.strictObject({
  key: z.string().min(1).max(256),
  enabled: z.boolean(),
});
const setToolEnabledSchema: z.ZodType<ParamsOf<"mcp/setToolEnabled">> = z.strictObject({
  key: z.string().min(1).max(256),
  toolName: z.string().min(1).max(128),
  enabled: z.boolean(),
});
const setToolLoadingSchema: z.ZodType<ParamsOf<"mcp/setToolLoading">> = z.strictObject({
  key: z.string().min(1).max(256),
  mode: toolLoadingSchema,
});
const trustProjectSchema: z.ZodType<ParamsOf<"mcp/trustProjectServer">> = z.strictObject({
  projectId: projectIdSchema,
  serverName: z.string().min(1).max(128),
  digest: z.string().length(64),
});
const revokeTrustSchema: z.ZodType<ParamsOf<"mcp/revokeProjectTrust">> = z.strictObject({
  projectId: projectIdSchema,
  serverName: z.string().min(1).max(128),
});
const keyOnlySchema: z.ZodType<ParamsOf<"mcp/reconnect">> = z.strictObject({
  key: z.string().min(1).max(256),
});
const listPromptsSchema: z.ZodType<ParamsOf<"mcp/listPrompts">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
});
const getPromptSchema: z.ZodType<ParamsOf<"mcp/getPrompt">> = z.strictObject({
  serverName: z.string().min(1).max(128),
  promptName: z.string().min(1).max(256),
  args: stringRecordSchema.exactOptional(),
  projectId: projectIdSchema.nullable().exactOptional(),
});
const listResourcesSchema: z.ZodType<ParamsOf<"mcp/listResources">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  serverName: z.string().min(1).max(128).exactOptional(),
});
const readResourceSchema: z.ZodType<ParamsOf<"mcp/readResource">> = z.strictObject({
  serverName: z.string().min(1).max(128),
  uri: z.string().min(1).max(2048),
  projectId: projectIdSchema.nullable().exactOptional(),
});
const SERVER_KEY_RE = /^(?:global:[^:\s/\\][^:\r\n]{0,127}|project:prj_[a-zA-Z0-9_-]{1,64}:[^:\r\n]{1,128})$/;
const storeSecretSchema: z.ZodType<ParamsOf<"mcp/storeSecret">> = z.strictObject({
  serverKey: z.string().min(1).max(256).regex(SERVER_KEY_RE, "invalid MCP server key"),
  secret: z.string().min(1).max(16_384),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.storage.migrate("mcp", [initial, secretAcl, sessionTools]);
  ctx.settings.declare(McpSettingsKey.deferThreshold, {
    schema: z.number().int().min(0).max(500),
    default: 20,
  });

  let dataDir: string | undefined;
  let projects: Pick<ProjectService, "get" | "list"> | undefined;
  let credentials: Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
  let sessions: Pick<SessionService, "getEvents"> | undefined;
  let sandbox: Pick<SandboxService, "getMode" | "getOrCreateEmptyReadOnlyRoot" | "prepareProcessExecution"> | undefined;

  ctx.plugin({
    name: "mcp",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });
  ctx.plugin({
    name: "mcp",
    inject: ["projects"],
    apply(inner: Context) {
      projects = inner.projects;
      inner.effect(() => () => {
        projects = undefined;
      });
    },
  });
  ctx.plugin({
    name: "mcp",
    inject: ["credentials"],
    apply(inner: Context) {
      credentials = inner.credentials;
      inner.effect(() => () => {
        credentials = undefined;
      });
    },
  });
  ctx.plugin({
    name: "mcp-sandbox",
    inject: ["sandbox"],
    apply(inner: Context) {
      sandbox = inner.sandbox;
      inner.effect(() => () => {
        sandbox = undefined;
      });
    },
  });

  const service = new McpService(ctx, {
    storage: ctx.storage,
    getDataDir: () => dataDir,
    getProjects: () => projects,
    getSettings: () => ctx.settings,
    getCredentials: () => credentials,
    getSessions: () => sessions,
    getSandbox: () => sandbox,
    getRpc: () => ctx.rpc,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.plugin({
    name: "mcp",
    inject: ["tools"],
    apply(inner: Context) {
      inner.tools.registerDynamicProvider((scope) => service.buildDynamicToolsForSession(scope));
    },
  });

  ctx.plugin({
    name: "mcp",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.effect(() => () => {
        sessions = undefined;
      });
      inner.sessions.registerContextSource({
        id: "mcp-catalog",
        auxiliary: true,
        order: 35,
        refreshWhenChanged: true,
        collect: ({ sessionId, projectId }) => service.renderDeferredCatalog(projectId, sessionId),
      });
      inner.sessions.addBeforeUserMessageHook(async ({ projectId, text, signal }) => {
        // Briefly wait for any already-connecting trusted MCP servers so Turn 1 declares a stable tool prefix.
        await service.waitForPendingConnections(projectId, 1800, signal);
        const block = await service.resolveResourceMentions(text, projectId, signal);
        if (block === null) return undefined;
        return { additionalContext: block, source: "mcp-resource" };
      });
      inner.on("sessions/created", (sessionId: SessionId) => {
        const pid = inner.sessions.getSummary(sessionId)?.projectId ?? null;
        void service.ensureConnectedForScope(pid);
      });
    },
  });

  ctx.plugin({
    name: "mcp",
    inject: ["references"],
    apply(inner: Context) {
      inner.references.registerExternalProvider(({ projectId }) => service.listExternalReferences(projectId));
    },
  });

  ctx.rpc.method("mcp/listServers", {
    params: listServersSchema,
    handler: async ({ projectId }) => {
      await service.ensureConnectedForScope(projectId ?? null);
      return service.listServers(projectId ?? null);
    },
  });
  ctx.rpc.method("mcp/upsertServer", {
    params: upsertServerSchema,
    handler: async ({ config }) => ({ server: await service.upsertGlobalServer(config) }),
  });
  ctx.rpc.method("mcp/removeServer", {
    params: removeServerSchema,
    handler: async ({ name: serverName }) => {
      await service.removeGlobalServer(serverName);
      return {};
    },
  });
  ctx.rpc.method("mcp/setServerEnabled", {
    params: setServerEnabledSchema,
    handler: async ({ key, enabled }) => {
      await service.setServerEnabled(key, enabled);
      return {};
    },
  });
  ctx.rpc.method("mcp/setToolEnabled", {
    params: setToolEnabledSchema,
    handler: ({ key, toolName, enabled }) => {
      service.setToolEnabled(key, toolName, enabled);
      return {};
    },
  });
  ctx.rpc.method("mcp/setToolLoading", {
    params: setToolLoadingSchema,
    handler: ({ key, mode }) => {
      service.setToolLoading(key, mode);
      return {};
    },
  });
  ctx.rpc.method("mcp/trustProjectServer", {
    params: trustProjectSchema,
    handler: async ({ projectId, serverName, digest }) => {
      await service.trustProjectServer(projectId, serverName, digest);
      return {};
    },
  });
  ctx.rpc.method("mcp/revokeProjectTrust", {
    params: revokeTrustSchema,
    handler: async ({ projectId, serverName }) => {
      await service.revokeProjectTrust(projectId, serverName);
      return {};
    },
  });
  ctx.rpc.method("mcp/reconnect", {
    params: keyOnlySchema,
    handler: async ({ key }) => {
      await service.reconnect(key);
      return {};
    },
  });
  ctx.rpc.method("mcp/startOAuth", {
    params: keyOnlySchema,
    handler: ({ key }) => service.startOAuth(key),
  });
  ctx.rpc.method("mcp/revokeOAuth", {
    params: keyOnlySchema,
    handler: async ({ key }) => {
      await service.revokeOAuth(key);
      return {};
    },
  });
  ctx.rpc.method("mcp/listPrompts", {
    params: listPromptsSchema,
    handler: async ({ projectId }) => {
      await service.ensureConnectedForScope(projectId ?? null);
      return { prompts: service.listPrompts(projectId ?? null) };
    },
  });
  ctx.rpc.method("mcp/getPrompt", {
    params: getPromptSchema,
    handler: (params) => service.getPrompt(params),
  });
  ctx.rpc.method("mcp/listResources", {
    params: listResourcesSchema,
    handler: async ({ projectId, serverName }) => {
      await service.ensureConnectedForScope(projectId ?? null);
      return { resources: service.listResources(projectId ?? null, serverName) };
    },
  });
  ctx.rpc.method("mcp/readResource", {
    params: readResourceSchema,
    handler: async (params) => ({ contents: await service.readResource(params) }),
  });
  ctx.rpc.method("mcp/storeSecret", {
    params: storeSecretSchema,
    handler: async ({ serverKey, secret }) => {
      const credentialId = await service.storeServerSecret(serverKey, secret);
      return { credentialId, placeholder: `\${secret:${credentialId}}` };
    },
  });

  ctx.on("sessions/deleted", (sessionId: SessionId) => {
    service.clearSession(sessionId);
  });
  ctx.on("projects/removed", (projectId: ProjectId) => {
    void service.handleProjectRemoved(projectId);
  });
  ctx.on("projects/relocated", (projectId: ProjectId) => {
    void service.handleProjectRelocated(projectId);
  });

  ctx.effect(() => async () => {
    await service.shutdown();
  });
}
