// Host plugin `computer-use`: first-party Computer Use backed by `vercel-labs/agent-desktop` (Apache-2.0).

import type { Context } from "@deepseek-ai/cordis";
import { isId, type SessionId } from "@sokami/contracts";
import type { PermissionService } from "@sokami/host-permissions";
import type {} from "@sokami/host-platform";
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { createSafeProxyFetch, resolveGlobalProxyFromSettings } from "@sokami/safe-net";
import { z } from "zod";
import {
  AgentDesktopCliBackend,
  buildAgentDesktopArgv,
  type ComputerUseBackend,
  parseAgentDesktopEnvelope,
} from "./backend.ts";
import {
  defaultReleaseAssetName,
  installAgentDesktopBinary,
  RECOMMENDED_AGENT_DESKTOP_VERSION,
  resolveAgentDesktopBinary,
} from "./binary-manager.ts";
import { evaluateTargetPolicy, extractSnapshotIdFromRef, normalizeWindowHandle } from "./policy.ts";
import { ComputerUseErrorCode, ComputerUseSettingsKey } from "./protocol.ts";
import { ComputerUseService } from "./service.ts";

export {
  AgentDesktopCliBackend,
  buildAgentDesktopArgv,
  type ComputerUseBackend,
  ComputerUseErrorCode,
  ComputerUseService,
  ComputerUseSettingsKey,
  defaultReleaseAssetName,
  evaluateTargetPolicy,
  extractSnapshotIdFromRef,
  installAgentDesktopBinary,
  normalizeWindowHandle,
  parseAgentDesktopEnvelope,
  RECOMMENDED_AGENT_DESKTOP_VERSION,
  resolveAgentDesktopBinary,
};

declare module "@deepseek-ai/cordis" {
  interface Context {
    computerUse: ComputerUseService;
  }
}

export const name = "computer-use";
export const inject = ["platform", "settings", "tools", "rpc"] as const;
export const Config = z.strictObject({});

const sessionIdSchema = z.custom<SessionId>((v) => isId("ses", v));
const emptyParams = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(ComputerUseSettingsKey.binaryPath, { schema: z.string().max(512), default: "" });
  ctx.settings.declare(ComputerUseSettingsKey.defaultTimeoutMs, {
    schema: z.number().int().min(1_000).max(120_000),
    default: 30_000,
  });

  let sessions: Pick<SessionService, "getSummary"> | undefined;
  let permissions: Pick<PermissionService, "askExternal"> | undefined;
  let resources: Pick<ResourceService, "createFromBuffer" | "ensureImageVariant" | "delete"> | undefined;

  ctx.plugin({
    name: "computer-use-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.on("sessions/deleted", (sessionId) => {
        service.handleSessionDeleted(sessionId);
      });
      inner.effect(() => () => {
        sessions = undefined;
      });
    },
  });
  ctx.plugin({
    name: "computer-use-permissions",
    inject: ["permissions"],
    apply(inner: Context) {
      permissions = inner.permissions;
      inner.effect(() => () => {
        permissions = undefined;
      });
    },
  });
  ctx.plugin({
    name: "computer-use-resources",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });

  const service = new ComputerUseService(ctx, {
    dataDir: ctx.platform.paths().data,
    getSelfIdentity: () => ctx.platform.getSelfWindowIdentity(),
    getSessions: () => sessions,
    getPermissions: () => permissions,
    getResources: () => resources,
    getSettings: () => ctx.settings,
    getRpc: () => ctx.rpc,
    fetchFn: createSafeProxyFetch(() => resolveGlobalProxyFromSettings(ctx.settings), {
      allowProxyDnsFallback: true,
    }),
  });

  ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

  // Local-only RPC methods (`allowRemote` intentionally false: desktop UI control stays strictly local!).
  ctx.rpc.method("computerUse/doctor", {
    params: emptyParams,
    handler: () => service.doctor(),
  });
  ctx.rpc.method("computerUse/installBinary", {
    params: z.strictObject({
      version: z.string().min(1).max(32).exactOptional(),
      downloadUrl: z.string().url().max(512).exactOptional(),
      expectedSha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/i)
        .exactOptional(),
    }),
    handler: (params, call) =>
      service.installBinary({
        ...(params.version !== undefined ? { version: params.version } : {}),
        ...(params.downloadUrl !== undefined ? { downloadUrl: params.downloadUrl } : {}),
        ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
        signal: call.signal,
      }),
  });
  ctx.rpc.method("computerUse/getSessionGrant", {
    params: z.strictObject({ sessionId: sessionIdSchema }),
    handler: ({ sessionId }) => service.getSessionGrant(sessionId),
  });
  ctx.rpc.method("computerUse/setSessionGrant", {
    params: z.strictObject({ sessionId: sessionIdSchema, granted: z.boolean() }),
    handler: ({ sessionId, granted }) => service.setSessionGrant(sessionId, granted),
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
