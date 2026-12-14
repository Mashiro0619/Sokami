// Host plugin `plugin-manager`: manages zero-build TS/TSX external plugins, dual-side HMR, and safe-mode recovery.

import { isAbsolute } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/host-credentials";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { registerPluginAgentTools } from "./agent-tools.ts";
import { createExternalInstallDriver, type ProxyConfig } from "./installer.ts";
import { PLUGIN_ID_RE } from "./manifest.ts";
import type { PluginInstallSource } from "./protocol.ts";
import {
  type DependencyInstallResult,
  type ExternalInstallDriver,
  type GitFetchResult,
  PluginManagerService,
  type ProgressEmitter,
} from "./service.ts";

export { buildPluginAgentTools, registerPluginAgentTools } from "./agent-tools.ts";
export {
  extractPluginArchive,
  MAX_PLUGIN_ARCHIVE_BYTES,
  MAX_PLUGIN_ARCHIVE_FILES,
  MAX_PLUGIN_EXTRACTED_BYTES,
  parseTarEntries,
  parseZipEntries,
} from "./archive.ts";
export {
  parsePnpmIgnoredBuildScripts,
  readSafeAllowBuilds,
  scanNpmLifecycleScripts,
  validateBuildPackageKey,
  validatePendingBuildApprovals,
  writePnpmAllowBuilds,
} from "./build-approval.ts";
export {
  buildPluginSources,
  compileDesktopPlugin,
  compileHostPlugin,
  DESKTOP_SHARED_PREFIXES,
  DESKTOP_SHARED_SPECIFIERS,
  HOST_SINGLETON_SPECIFIERS,
  isDesktopSharedSpecifier,
  precheckPlugin,
  pruneCompiledRevisions,
  stripAnsi,
} from "./compiler.ts";
export { ensureHostPluginHooks, importAndMountHostPlugin } from "./host-loader.ts";
export {
  buildGitEnv,
  checkInstalledSizeCaps,
  createExternalInstallDriver,
  GIT_CONNECTIVITY_TIMEOUT_MS,
  gitHardeningArgs,
  INSTALL_IDLE_TIMEOUT_MS,
  MAX_INSTALLED_PLUGIN_BYTES,
  MAX_INSTALLED_PLUGIN_FILES,
  type ProxyConfig,
  SCRUBBED_GIT_ENV_KEYS,
  validateGitRef,
  validateGitUrl,
} from "./installer.ts";
export {
  checkPluginCompatibility,
  diffPermissions,
  isSafeSvg,
  MAX_PLUGIN_ICON_BYTES,
  PLUGIN_ID_RE,
  RESERVED_PLUGIN_IDS,
  readPluginManifest,
  scanPluginBinaries,
} from "./manifest.ts";
export {
  isCompatibilityExempt,
  purgeExternalPluginData,
  readCompatibilityExemptions,
  readRegistry,
  writeCompatibilityExemptions,
  writeDesktopAssetRoutes,
  writeRegistry,
} from "./registry.ts";
export { scaffoldPlugin } from "./scaffold.ts";
export { syncPluginTypes } from "./types-export.ts";
export { LinkPluginWatcher, shouldIgnorePluginWatchPath } from "./watcher.ts";
export type { DependencyInstallResult, ExternalInstallDriver, GitFetchResult, ProgressEmitter };
export { PluginManagerService };

declare module "@deepseek-ai/cordis" {
  interface Context {
    pluginManager: PluginManagerService;
  }
}

export const name = "plugin-manager";
export const inject = ["platform", "rpc", "storage", "settings", "credentials", "tools"] as const;
export const Config = z.strictObject({});

const pluginIdSchema = z.string().regex(PLUGIN_ID_RE, "invalid plugin id");
const absPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !v.includes("\0") && isAbsolute(v), "must be an absolute path");

const installSourceSchema: z.ZodType<PluginInstallSource> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), path: absPathSchema }),
  z.strictObject({ kind: z.literal("link"), path: absPathSchema }),
  z.strictObject({ kind: z.literal("archive"), path: absPathSchema }),
  z.strictObject({
    kind: z.literal("git"),
    url: z.string().trim().min(1).max(2048),
    ref: z.string().trim().min(1).max(256).exactOptional(),
    subdir: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((v) => !v.includes("\0") && !v.includes("\\") && !v.startsWith("/") && !v.split("/").includes(".."))
      .exactOptional(),
  }),
  z.strictObject({ kind: z.literal("bundled"), bundledId: pluginIdSchema }),
]);

const buildPackageListSchema = z.array(z.string().min(1).max(256)).max(128);

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const paths = ctx.platform.paths();
  const readProxy = (): ProxyConfig => {
    try {
      const mode = (ctx.settings as unknown as { get(k: string): unknown }).get("models.proxyMode");
      const url = (ctx.settings as unknown as { get(k: string): unknown }).get("models.proxyUrl");
      if (mode === "direct") return { mode: "direct" };
      if (mode === "custom" && typeof url === "string" && url.trim() !== "") {
        return { mode: "custom", url: url.trim() };
      }
    } catch {
      // `models` plugin may be disabled in a custom profile patch; fall back to system env.
    }
    return { mode: "system" };
  };
  const installDriver = createExternalInstallDriver({
    pluginsDir: paths.plugins,
    getProxy: readProxy,
    logger: ctx.logger,
  });
  const service = new PluginManagerService(ctx, {
    rootCtx: ctx.root,
    compile: (input) => ctx.platform.compilePlugin(input),
    logger: ctx.logger,
    pluginsDir: paths.plugins,
    ...(paths.bundledExtensions !== undefined ? { bundledExtensionsDir: paths.bundledExtensions } : {}),
    appVersion: ctx.platform.appVersion,
    safeMode: ctx.platform.disablePlugins,
    ...(ctx.platform.safeModeReason !== undefined ? { safeModeReason: ctx.platform.safeModeReason } : {}),
    notifyChanged: (payload) => ctx.rpc.notifyOrigin("local", "plugin/changed", payload),
    notifyProgress: (payload) => ctx.rpc.notifyOrigin("local", "plugin/installProgress", payload),
    notifyDesktopSync: (payload, connections) => {
      if (!connections) ctx.rpc.notifyOrigin("local", "plugin/desktopSync", payload);
      else for (const id of connections) ctx.rpc.notifyTopic(`plugin-desktop:${id}`, "plugin/desktopSync", payload);
    },
    notifyBootStable: () => ctx.platform.notifyBootStable(),
    purgeData: {
      purgeStorage: (pluginId) => ctx.storage.purgeExternalPlugin(pluginId),
      deleteSettingsByPrefix: (prefix) => ctx.settings.deleteByPrefix(prefix),
      purgeCredentialsOwner: (owner) => ctx.credentials.purgeOwner(owner),
    },
    installDriver,
  });

  registerPluginAgentTools(ctx.tools, service);

  ctx.rpc.method("plugin/list", {
    params: z.strictObject({}),
    handler: () => service.list(),
  });

  ctx.on("rpc/disconnected", (connection) => service.detachDesktop(connection));
  ctx.rpc.method("plugin/desktopManifest", {
    params: z.strictObject({}),
    handler: (_, call) => {
      ctx.rpc.subscribe(call.connection, `plugin-desktop:${call.connection}`);
      return service.getDesktopManifest(call.connection);
    },
  });

  ctx.rpc.method("plugin/inspect", {
    params: z.strictObject({ source: installSourceSchema }),
    handler: ({ source }) => service.inspect(source),
  });

  const jobIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, "jobId must match ^[a-zA-Z0-9_-]{1,64}$");

  ctx.rpc.method("plugin/install", {
    params: z.strictObject({
      source: installSourceSchema,
      enabled: z.boolean().exactOptional(),
      acceptRisk: z.boolean().exactOptional(),
      allowBuilds: buildPackageListSchema.exactOptional(),
      overwrite: z.boolean().exactOptional(),
      jobId: jobIdSchema.exactOptional(),
    }),
    handler: (params) => service.install(params),
  });

  ctx.rpc.method("plugin/cancelInstall", {
    params: z.strictObject({ jobId: jobIdSchema }),
    handler: ({ jobId }) => service.cancelInstall(jobId),
  });

  ctx.rpc.method("plugin/reload", {
    params: z.strictObject({
      id: pluginIdSchema,
      precheckOnly: z.boolean().exactOptional(),
    }),
    handler: ({ id, precheckOnly }) => service.reload(id, precheckOnly === undefined ? undefined : { precheckOnly }),
  });

  ctx.rpc.method("plugin/setEnabled", {
    params: z.strictObject({ id: pluginIdSchema, enabled: z.boolean() }),
    handler: ({ id, enabled }) => service.setEnabled(id, enabled),
  });

  ctx.rpc.method("plugin/checkUpdate", {
    params: z.strictObject({ id: pluginIdSchema }),
    handler: ({ id }) => service.checkUpdate(id),
  });

  ctx.rpc.method("plugin/update", {
    params: z.strictObject({
      id: pluginIdSchema,
      acceptRisk: z.boolean().exactOptional(),
      allowBuilds: buildPackageListSchema.exactOptional(),
      jobId: jobIdSchema.exactOptional(),
    }),
    handler: (params) => service.update(params),
  });

  ctx.rpc.method("plugin/revert", {
    params: z.strictObject({ id: pluginIdSchema }),
    handler: ({ id }) => service.revert(id),
  });

  ctx.rpc.method("plugin/uninstall", {
    params: z.strictObject({
      id: pluginIdSchema,
      deleteData: z.boolean().exactOptional(),
    }),
    handler: ({ id, deleteData }) => service.uninstall(id, deleteData === undefined ? undefined : { deleteData }),
  });

  ctx.rpc.method("plugin/cancelUninstall", {
    params: z.strictObject({ id: pluginIdSchema }),
    handler: ({ id }) => service.cancelUninstall(id),
  });

  ctx.rpc.method("plugin/setCompatibilityExemption", {
    params: z.strictObject({
      id: pluginIdSchema,
      exempt: z.boolean(),
      acceptRisk: z.boolean().exactOptional(),
    }),
    handler: (params) => service.setCompatibilityExemption(params),
  });

  ctx.rpc.method("plugin/approveBuilds", {
    params: z.strictObject({
      id: pluginIdSchema,
      packages: buildPackageListSchema.min(1),
      jobId: jobIdSchema.exactOptional(),
    }),
    handler: (params) => service.approveBuilds(params),
  });

  ctx.rpc.method("plugin/scaffold", {
    params: z.strictObject({
      id: pluginIdSchema,
      displayName: z.string().trim().min(1).max(80),
      description: z.string().trim().max(400).exactOptional(),
      target: z.enum(["host", "desktop", "both"]).exactOptional(),
      template: z.enum(["basic", "tool", "panel"]).exactOptional(),
      directory: absPathSchema.exactOptional(),
      linkAndLoad: z.boolean().exactOptional(),
    }),
    handler: (params) => service.scaffold(params),
  });

  ctx.rpc.method("plugin/installBundled", {
    params: z.strictObject({
      bundledId: pluginIdSchema,
      enabled: z.boolean().exactOptional(),
      acceptRisk: z.boolean().exactOptional(),
    }),
    handler: (params) => service.installBundled(params),
  });

  ctx.rpc.method("plugin/syncTypes", {
    params: z.strictObject({}),
    handler: () => service.syncTypes(),
  });

  ctx.rpc.method("plugin/reportDesktop", {
    params: z.strictObject({
      id: pluginIdSchema,
      rev: z.number().int().min(1),
      deployment: z.number().int().min(1),
      ok: z.boolean(),
      error: z.string().max(4096).exactOptional(),
      details: z.string().max(65536).exactOptional(),
    }),
    handler: (params, call) => service.reportDesktop(call.connection, params),
  });

  ctx.platform.registerActivityProvider("installs", () => {
    const jobs = service.listActiveJobIds();
    return {
      pluginInstalls: jobs.length,
      items: jobs.slice(0, 6).map((jobId) => ({ kind: "plugin_install" as const, label: jobId })),
    };
  });

  ctx.effect(() => async () => {
    await service.disposeExternalPlugins();
  });
}
