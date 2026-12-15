// Host plugin `sandbox`: Tier 1 zero-UAC OS write sandbox + Tier 2 instantiable egress proxy & credential sentinel.

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import { z } from "zod";
import { SandboxSettingsKey } from "./protocol.ts";
import { SandboxService } from "./service.ts";

export {
  CredentialSentinelRegistry,
  canonicalizeProxyHost,
  classifyDeniedResolvedIp,
  createPinnedLookup,
  type EgressPolicy,
  isHostAllowedByPolicy,
  matchesDomainRule,
  type SessionEgressProxy,
  startSessionEgressProxy,
} from "./network-guard.ts";
export { buildLinuxBwrapArgs, buildMacOsSbplProfile, wrapInvocationMacOs } from "./posix-sandbox.ts";
export type { SandboxBackendKind, SandboxMode, SandboxStatus } from "./protocol.ts";
export { SandboxSettingsKey } from "./protocol.ts";
export type { PreparedShellExecution } from "./service.ts";
export { SandboxService } from "./service.ts";
export {
  assertDisjointSandboxPaths,
  buildWindowsCommandLine,
  computeCapabilitySid,
  ensurePrivateSessionTempDir,
  grantWindowsReadExecuteAcl,
  grantWindowsWriteAcl,
  probeWindowsAclSandbox,
  quoteWindowsArg,
  resolveWinAclRunner,
  resolveWinAclRunnerPath,
  revokeWindowsReadExecuteAcl,
  revokeWindowsWriteAcl,
  runWindowsRestrictedChild,
  WIN32_GRANT_READ_EXECUTE_MASK,
  type WinAclRunnerTarget,
} from "./windows-acl.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    sandbox: SandboxService;
  }
}

export const name = "sandbox";
export const inject = ["platform", "rpc", "settings"];
export const Config = z.strictObject({});

const emptySchema = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(SandboxSettingsKey.mode, {
    schema: z.enum(["off", "workspace-write", "read-only"]),
    default: "workspace-write",
  });
  ctx.settings.declare(SandboxSettingsKey.networkProxyEnabled, {
    schema: z.boolean(),
    default: false,
  });
  ctx.settings.declare(SandboxSettingsKey.allowedDomains, {
    schema: z.array(z.string().min(1).max(255)).max(128),
    default: [],
  });
  ctx.settings.declare(SandboxSettingsKey.deniedDomains, {
    schema: z.array(z.string().min(1).max(255)).max(128),
    default: [],
  });

  const service = new SandboxService(ctx, {
    getTempBaseDir: () => ctx.platform.paths().data,
    getSettings: () => ctx.settings,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  // Invalidate cached session/process egress proxies immediately whenever network policy changes.
  for (const key of [
    SandboxSettingsKey.networkProxyEnabled,
    SandboxSettingsKey.allowedDomains,
    SandboxSettingsKey.deniedDomains,
  ] as const) {
    ctx.settings.watch(key, () => {
      void service.invalidateProxies();
    });
  }

  ctx.plugin({
    name: "sandbox-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      inner.on("sessions/deleted", (sessionId) => {
        void service.cleanupSession(sessionId);
      });
    },
  });

  ctx.plugin({
    name: "sandbox-projects",
    inject: ["projects"],
    apply(inner: Context) {
      inner.on("projects/relocated", (_projectId, previousPath) => {
        void service.cleanupWorkspace(previousPath);
      });
      inner.on("projects/removed", () => {
        void service.reconcileActiveWorkspaces(inner.projects.list().map((p) => p.path));
      });
    },
  });

  ctx.rpc.method("sandbox/status", {
    params: emptySchema,
    handler: () => service.status(),
  });

  ctx.effect(() => () => {
    void service.dispose();
  });
}
