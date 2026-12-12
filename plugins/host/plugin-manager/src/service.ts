// PluginManagerService: orchestrates phase-2 external plugin boot, zero-build TS/TSX compilation,
// transactional dual-side HMR, compatibility exemptions, backups/revert, and full data wipe on uninstall.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError, KeyedMutex, SokamiError } from "@sokami/contracts";
import type { SafeModeReason } from "@sokami/host-platform/protocol";
import { isWithinPath } from "@sokami/text-io";
import * as semver from "semver";
import { extractPluginArchive } from "./archive.ts";
import {
  compileDesktopPlugin,
  compileHostPlugin,
  nextCompiledRevision,
  type PrecheckResult,
  precheckPlugin,
  pruneCompiledRevisions,
} from "./compiler.ts";
import { importAndMountHostPlugin, type MountedExternalHost } from "./host-loader.ts";
import { MAX_INSTALLED_PLUGIN_BYTES, MAX_INSTALLED_PLUGIN_FILES } from "./installer.ts";
import {
  checkPluginCompatibility,
  diffPermissions,
  type ParsedPluginManifest,
  PLUGIN_ID_RE,
  readPluginManifest,
  scanPluginBinaries,
} from "./manifest.ts";
import {
  type BundledPluginInfo,
  type PluginChangedPayload,
  type PluginDesktopBundle,
  type PluginDesktopSyncPayload,
  PluginErrorCode,
  type PluginInspectResult,
  type PluginInstallPhase,
  type PluginInstallProgress,
  type PluginInstallSource,
  type PluginLifecycleState,
  type PluginPermission,
  type PluginScaffoldTarget,
  type PluginSource,
  type PluginSummary,
} from "./protocol.ts";
import {
  backupDirFor,
  type CompatibilityExemption,
  copyPluginTreeSafe,
  type DesktopAssetRouteEntry,
  installedDirFor,
  isCompatibilityExempt,
  type PluginDataPurgeDeps,
  purgeExternalPluginData,
  readCompatibilityExemptions,
  readRegistry,
  removeOrTrashDir,
  type StoredPluginRecord,
  stagingRoot,
  sweepTransientPluginDirs,
  writeCompatibilityExemptions,
  writeDesktopAssetRoutes,
  writeRegistry,
} from "./registry.ts";
import { type PluginScaffoldTemplate, scaffoldPlugin } from "./scaffold.ts";
import { syncPluginTypes } from "./types-export.ts";
import { LinkPluginWatcher } from "./watcher.ts";

/** Progress reporter handed to optional Git / dependency installation drivers. */
export type ProgressEmitter = (update: {
  readonly phase: PluginInstallPhase;
  readonly message: string;
  readonly percent?: number;
  readonly logLine?: string;
  readonly pluginId?: string;
  readonly pendingBuilds?: readonly string[];
}) => void;

/** Result of installing npm/pnpm dependencies inside a staged plugin directory. */
export interface DependencyInstallResult {
  readonly pendingBuilds: readonly string[];
  readonly approvedBuilds: readonly string[];
  readonly hasNativeAddon: boolean;
}

/** Result of fetching a Git plugin repository into a staging directory. */
export interface GitFetchResult {
  readonly pluginRootDir: string;
  readonly commit: string;
  readonly ref?: string;
}

/** Optional driver plugged in by `installer.ts` (M1-2) for Git cloning and on-demand `pnpm`/`npm` dep install. */
export interface ExternalInstallDriver {
  fetchGit(options: {
    readonly url: string;
    readonly ref?: string;
    readonly subdir?: string;
    readonly stagingDir: string;
    readonly signal: AbortSignal;
    readonly emit: ProgressEmitter;
  }): Promise<GitFetchResult>;
  checkGitUpdate(options: {
    readonly url: string;
    readonly ref?: string;
    readonly currentCommit: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly hasUpdate: boolean; readonly latestCommit?: string }>;
  installDependencies(options: {
    readonly pluginDir: string;
    readonly allowBuilds: readonly string[];
    readonly blockedBuilds?: readonly string[];
    readonly frozenLockfile?: boolean;
    readonly signal: AbortSignal;
    readonly emit: ProgressEmitter;
  }): Promise<DependencyInstallResult>;
  validateBuildApprovals(options: {
    readonly pluginDir: string;
    readonly pendingBuilds: readonly string[];
    readonly approvedBuilds: readonly string[];
    readonly requestedPackages: readonly string[];
  }): string[];
}

export interface PluginManagerDeps {
  readonly rootCtx: Context;
  readonly logger: Pick<Context["logger"], "debug" | "info" | "warn" | "error">;
  readonly pluginsDir: string;
  readonly bundledExtensionsDir?: string;
  readonly appVersion: string;
  readonly safeMode: boolean;
  readonly safeModeReason?: SafeModeReason;
  readonly notifyChanged: (payload: PluginChangedPayload) => void;
  readonly notifyProgress: (payload: PluginInstallProgress) => void;
  readonly notifyDesktopSync: (payload: PluginDesktopSyncPayload) => void;
  readonly notifyBootStable: () => void;
  readonly purgeData: PluginDataPurgeDeps;
  readonly now?: () => string;
  readonly installDriver?: ExternalInstallDriver;
}

interface DesktopReport {
  readonly rev: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly details?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorDetails(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const parts: string[] = [];
  if (error.stack !== undefined) parts.push(error.stack);
  if (error.cause instanceof Error && error.cause.stack !== undefined) {
    parts.push(`Caused by: ${error.cause.stack}`);
  } else if (error.cause !== undefined) {
    parts.push(`Caused by: ${String(error.cause)}`);
  }
  return parts.length > 0 ? parts.join("\n") : error.message;
}

const JOB_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

async function renameDirWithRetry(src: string, dst: string, maxAttempts = 4): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(src, dst);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= maxAttempts || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
        throw error;
      }
      await new Promise((r) => setTimeout(r, 40 * attempt));
    }
  }
}

function buildRecordFromManifest(
  base: StoredPluginRecord,
  manifest: ParsedPluginManifest,
  overrides: {
    readonly hasNativeAddon: boolean;
    readonly updatedAt: string;
    readonly clearPrevious?: boolean;
    readonly pendingBuilds?: readonly string[];
  },
): StoredPluginRecord {
  return {
    id: base.id,
    displayName: manifest.displayName,
    version: manifest.version,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    ...(manifest.author !== undefined ? { author: manifest.author } : {}),
    ...(manifest.homepage !== undefined ? { homepage: manifest.homepage } : {}),
    permissions: manifest.permissions,
    ...(manifest.platforms !== undefined ? { platforms: manifest.platforms } : {}),
    ...(manifest.enginesSokami !== undefined ? { enginesSokami: manifest.enginesSokami } : {}),
    source: base.source,
    installDir: base.installDir,
    enabled: base.enabled,
    hasHost: manifest.hostEntry !== undefined,
    hasDesktop: manifest.desktopEntry !== undefined,
    hasNativeAddon: overrides.hasNativeAddon,
    pendingBuilds: overrides.pendingBuilds ?? base.pendingBuilds,
    approvedBuilds: base.approvedBuilds,
    ...(!overrides.clearPrevious && base.previousVersion !== undefined
      ? { previousVersion: base.previousVersion }
      : {}),
    ...(!overrides.clearPrevious && base.previousDir !== undefined ? { previousDir: base.previousDir } : {}),
    ...(base.pendingUninstall !== undefined ? { pendingUninstall: base.pendingUninstall } : {}),
    ...(base.pendingDeleteData !== undefined ? { pendingDeleteData: base.pendingDeleteData } : {}),
    installedAt: base.installedAt,
    updatedAt: overrides.updatedAt,
  };
}

/** `ctx.pluginManager`. */
export class PluginManagerService extends Service {
  private readonly deps: PluginManagerDeps;
  private readonly now: () => string;
  private readonly mutex = new KeyedMutex();
  private readonly inFlightTasks = new Set<Promise<unknown>>();
  private readonly records = new Map<string, StoredPluginRecord>();
  private exemptions: Record<string, CompatibilityExemption> = {};
  private readonly mountedHosts = new Map<string, MountedExternalHost>();
  private readonly mountOrder: string[] = [];
  private readonly desktopBundles = new Map<string, PluginDesktopBundle>();
  private readonly desktopReports = new Map<string, DesktopReport>();
  private readonly hostErrors = new Map<string, { readonly message: string; readonly details?: string }>();
  private readonly iconCache = new Map<string, string>();
  private readonly assetsRoots = new Map<string, string>();
  private readonly revCounters = new Map<string, number>();
  private readonly restartRequiredIds = new Set<string>();
  private readonly activeJobs = new Map<string, AbortController>();
  private readonly pendingDesktopRollbacks = new Map<
    string,
    {
      readonly rev: number;
      readonly prevRecord: StoredPluginRecord;
      readonly prevIconDataUrl?: string;
      readonly prevAssetsRoot?: string;
      readonly prevDesktopBundle?: PluginDesktopBundle;
      readonly hostRollback?: {
        readonly rev: number;
        readonly revDir: string;
        readonly entryPath: string;
        readonly pluginRealDir: string;
        readonly hash: string;
      };
    }
  >();
  private readonly linkWatcher: LinkPluginWatcher;
  private installDriver: ExternalInstallDriver | undefined;
  private booted = false;
  private disposing = false;

  constructor(ctx: Context, deps: PluginManagerDeps) {
    super(ctx, "pluginManager");
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.installDriver = deps.installDriver;
    this.linkWatcher = new LinkPluginWatcher({
      onReload: async (pluginId) => {
        if (this.disposing || !this.records.get(pluginId)?.enabled) return;
        await this.reload(pluginId);
      },
      logger: this.deps.logger,
    });
  }

  /** Attaches or replaces the Git / npm dependency installation driver. */
  setInstallDriver(driver: ExternalInstallDriver): void {
    this.installDriver = driver;
  }

  /** True when external plugins are disabled for this run (`--safe-mode` / `--disable-plugins` / crash guard). */
  get safeMode(): boolean {
    return this.deps.safeMode;
  }

  /**
   * Phase-2 boot called by `apps/host` immediately after phase-1 built-in assembly finishes.
   * Never throws: individual external plugin failures are isolated and recorded so Sokami stays usable.
   */
  async bootExternalPlugins(): Promise<void> {
    if (this.booted || this.disposing) return;
    this.booted = true;
    const { pluginsDir, logger, safeMode } = this.deps;

    try {
      sweepTransientPluginDirs(pluginsDir);
    } catch (error) {
      logger.warn("failed to sweep transient plugin directories", { error });
    }

    const loaded = readRegistry(pluginsDir, (msg, fields) => logger.warn(msg, fields));
    this.exemptions = readCompatibilityExemptions(pluginsDir);

    // Finalize any uninstall deferred from a previous run due to Windows file locks.
    const survivors: StoredPluginRecord[] = [];
    let registryDirty = false;
    for (const rec of loaded) {
      if (rec.pendingUninstall === true) {
        let dirRemoved = true;
        if (rec.source.kind !== "link") {
          dirRemoved = this.removeManagedDir(rec.installDir, join(pluginsDir, "installed"), rec.id);
        }
        let prevRemoved = true;
        if (rec.previousDir !== undefined) {
          prevRemoved = this.removeManagedDir(rec.previousDir, join(pluginsDir, ".backups"), `${rec.id}-prev`);
        }
        removeOrTrashDir(pluginsDir, join(pluginsDir, ".compiled", rec.id), `${rec.id}-compiled`);
        let pendingDeleteData = rec.pendingDeleteData === true;
        if (pendingDeleteData && dirRemoved) {
          try {
            await purgeExternalPluginData(rec.id, this.deps.purgeData);
            pendingDeleteData = false;
          } catch (error) {
            logger.warn("deferred plugin data purge failed; will retry on next boot", { id: rec.id, error });
          }
        }
        registryDirty = true;
        if (!dirRemoved || pendingDeleteData) {
          const { previousDir: _pd, previousVersion: _pv, ...rest } = rec;
          survivors.push({
            ...rest,
            enabled: false,
            pendingUninstall: true,
            pendingDeleteData,
            ...(!prevRemoved && rec.previousDir !== undefined ? { previousDir: rec.previousDir } : {}),
            ...(!prevRemoved && rec.previousVersion !== undefined ? { previousVersion: rec.previousVersion } : {}),
          });
          continue;
        }
        delete this.exemptions[rec.id];
        continue;
      }
      survivors.push(rec);
    }

    for (const rec of survivors) {
      if (!this.records.has(rec.id)) {
        this.records.set(rec.id, rec);
      }
    }
    if (registryDirty) {
      this.persistRegistry();
      this.persistExemptions();
    }

    if (safeMode) {
      this.syncRoutesFile();
      this.deps.notifyDesktopSync({ action: "sync_all", safeMode: true, bundles: [] });
      this.deps.notifyChanged({ reason: "boot", pendingRestart: false });
      this.deps.notifyBootStable();
      return;
    }

    // Load enabled plugins under per-plugin `KeyedMutex` so concurrent early RPC mutations never race boot activation.
    const sortedIds = [...this.records.keys()].sort((a, b) => a.localeCompare(b));
    for (const id of sortedIds) {
      if (this.disposing) break;
      await this.runExclusive(id, async () => {
        if (this.disposing) return;
        const current = this.records.get(id);
        if (
          current === undefined ||
          !current.enabled ||
          current.pendingUninstall === true ||
          current.pendingBuilds.length > 0
        ) {
          return;
        }
        if (this.mountedHosts.has(id) || this.desktopBundles.has(id)) return;
        await this.activateRecordSafe(current);
      });
    }

    this.syncRoutesFile();
    this.deps.notifyDesktopSync({
      action: "sync_all",
      safeMode: false,
      bundles: this.getDesktopManifest().bundles,
    });
    this.deps.notifyChanged({ reason: "boot", pendingRestart: this.restartRequiredIds.size > 0 });
    this.deps.notifyBootStable();
  }

  /** Unloads every mounted external Host plugin in reverse mount order during Host shutdown. */
  async disposeExternalPlugins(): Promise<void> {
    this.disposing = true;
    await this.linkWatcher.dispose();
    this.pendingDesktopRollbacks.clear();
    for (const controller of this.activeJobs.values()) {
      controller.abort();
    }
    this.activeJobs.clear();
    if (this.inFlightTasks.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightTasks]),
        new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
      ]);
    }

    const order = [...this.mountOrder].reverse();
    this.mountOrder.length = 0;
    for (const id of order) {
      const mounted = this.mountedHosts.get(id);
      if (mounted === undefined) continue;
      this.mountedHosts.delete(id);
      try {
        await mounted.dispose();
      } catch (error) {
        this.deps.logger.error("failed to dispose external plugin", { id, error });
      }
    }
    for (const [id, mounted] of [...this.mountedHosts.entries()]) {
      this.mountedHosts.delete(id);
      try {
        await mounted.dispose();
      } catch (error) {
        this.deps.logger.error("failed to dispose external plugin", { id, error });
      }
    }
  }

  /** Returns the current desktop plugin bundle manifest for newly connected renderers. */
  getDesktopManifest(): { readonly safeMode: boolean; readonly bundles: readonly PluginDesktopBundle[] } {
    if (this.deps.safeMode) return { safeMode: true, bundles: [] };
    const bundles = [...this.desktopBundles.values()].sort((a, b) => a.id.localeCompare(b.id));
    return { safeMode: false, bundles };
  }

  /** Lists all installed external plugins, official bundled plugins, and safe-mode / restart banners. */
  list() {
    const plugins = [...this.records.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((rec) => this.toSummary(rec));
    const bundled = this.discoverBundledPlugins();
    const pendingRestartIds = [...this.restartRequiredIds].sort();
    return {
      safeMode: this.deps.safeMode,
      ...(this.deps.safeModeReason !== undefined ? { safeModeReason: this.deps.safeModeReason } : {}),
      pluginsDir: this.deps.pluginsDir,
      pendingRestart: pendingRestartIds.length > 0,
      pendingRestartIds,
      plugins,
      bundled,
    };
  }

  /** Returns one plugin summary or `undefined`. */
  getSummary(id: string): PluginSummary | undefined {
    const rec = this.records.get(id);
    return rec === undefined ? undefined : this.toSummary(rec);
  }

  /** Discovers official bundled external plugins inside `extensions/`. */
  discoverBundledPlugins(): BundledPluginInfo[] {
    const base = this.deps.bundledExtensionsDir;
    if (base === undefined || !existsSync(base)) return [];
    const results: BundledPluginInfo[] = [];
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      return [];
    }
    for (const name of names.sort()) {
      const dir = join(base, name);
      try {
        if (!statSync(dir).isDirectory() || !existsSync(join(dir, "package.json"))) continue;
        const manifest = readPluginManifest(dir);
        const existing = this.records.get(manifest.id);
        const updateAvailable =
          existing !== undefined &&
          semver.valid(manifest.version) !== null &&
          semver.valid(existing.version) !== null &&
          semver.gt(manifest.version, existing.version);
        results.push({
          id: manifest.id,
          displayName: manifest.displayName,
          version: manifest.version,
          ...(manifest.description !== undefined ? { description: manifest.description } : {}),
          permissions: manifest.permissions,
          ...(manifest.iconDataUrl !== undefined ? { iconDataUrl: manifest.iconDataUrl } : {}),
          installed: existing !== undefined,
          ...(existing !== undefined ? { installedVersion: existing.version } : {}),
          updateAvailable,
        });
      } catch (error) {
        this.deps.logger.warn("skipping invalid bundled extension", { name, error });
      }
    }
    return results;
  }

  /** Inspects a candidate plugin source (local dir, dev-link, archive, Git URL, or bundled id) without installing. */
  async inspect(source: PluginInstallSource): Promise<PluginInspectResult> {
    const tempDir = this.createTempStagingDir("inspect");
    const controller = new AbortController();
    try {
      const resolved = await this.stageSourceForInspect(source, tempDir, controller.signal);
      const manifest = readPluginManifest(resolved.pluginDir);
      const compat = checkPluginCompatibility(manifest, this.deps.appVersion);
      const existing = this.records.get(manifest.id);
      const addedPermissions =
        existing === undefined ? manifest.permissions : diffPermissions(existing.permissions, manifest.permissions);
      const bundledBinaries = scanPluginBinaries(manifest.realDir, { skipNodeModules: true });
      const warnings: string[] = [];
      if (!compat.compatible && compat.reason !== undefined) warnings.push(compat.reason);
      if (manifest.hasDependencies && source.kind !== "link") {
        warnings.push(`包含 ${manifest.dependencyKeys.length} 个运行时依赖，安装时将按需拉取并默认禁止构建脚本。`);
      }
      if (bundledBinaries.length > 0 && source.kind === "archive") {
        warnings.push(`压缩包内检测到预编译二进制文件（${bundledBinaries.join(", ")}），安装将被拒绝。`);
      }
      if (source.kind === "link") {
        warnings.push("开发链接模式直接从原目录读取代码，支持实时热重载；卸载时不会删除原目录。");
      }
      return {
        id: manifest.id,
        displayName: manifest.displayName,
        version: manifest.version,
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
        ...(manifest.author !== undefined ? { author: manifest.author } : {}),
        ...(manifest.homepage !== undefined ? { homepage: manifest.homepage } : {}),
        ...(manifest.iconDataUrl !== undefined ? { iconDataUrl: manifest.iconDataUrl } : {}),
        permissions: manifest.permissions,
        addedPermissions,
        ...(manifest.platforms !== undefined ? { platforms: manifest.platforms } : {}),
        ...(manifest.enginesSokami !== undefined ? { enginesSokami: manifest.enginesSokami } : {}),
        compatible: compat.compatible,
        ...(compat.reason !== undefined ? { compatibilityReason: compat.reason } : {}),
        hasHost: manifest.hostEntry !== undefined,
        hasDesktop: manifest.desktopEntry !== undefined,
        hasDependencies: manifest.hasDependencies,
        hasBundledBinaries: bundledBinaries.length > 0,
        bundledBinaries,
        alreadyInstalled: existing !== undefined,
        ...(existing !== undefined ? { installedVersion: existing.version } : {}),
        isUpgrade:
          existing !== undefined &&
          semver.valid(manifest.version) !== null &&
          semver.valid(existing.version) !== null &&
          semver.gt(manifest.version, existing.version),
        sourceKind: source.kind,
        ...(resolved.commit !== undefined ? { resolvedCommit: resolved.commit } : {}),
        warnings,
      };
    } finally {
      removeOrTrashDir(this.deps.pluginsDir, tempDir, "inspect");
    }
  }

  /** Installs or links an external plugin, optionally installing npm/pnpm dependencies and hot-loading immediately. */
  async install(params: {
    readonly source: PluginInstallSource;
    readonly enabled?: boolean;
    readonly acceptRisk?: boolean;
    readonly allowBuilds?: readonly string[];
    readonly overwrite?: boolean;
    readonly expectedId?: string;
    readonly jobId?: string;
  }): Promise<{
    readonly jobId: string;
    readonly plugin: PluginSummary;
    readonly restartRequired: boolean;
    readonly pendingBuilds: readonly string[];
  }> {
    const { jobId, controller } = this.claimJob(params.jobId);
    const emit: ProgressEmitter = (update) => {
      this.deps.notifyProgress({ jobId, ...update, done: false });
    };

    const tempDir = this.createTempStagingDir(`install-${jobId}`);
    let pluginId: string | undefined;
    try {
      emit({ phase: "preparing", message: "正在准备安装…", percent: 5 });
      this.throwIfAborted(controller.signal);

      let stagedDir: string;
      let storedSource: PluginSource;
      if (params.source.kind === "link") {
        const real = realpathSync.native(resolve(params.source.path));
        stagedDir = real;
        storedSource = { kind: "link", path: real };
      } else if (params.source.kind === "local") {
        emit({ phase: "extracting", message: "正在复制本地插件文件…", percent: 20 });
        const real = realpathSync.native(resolve(params.source.path));
        const dest = join(tempDir, "pkg");
        copyPluginTreeSafe(real, dest, { skipNodeModules: true, forbidBinaries: true });
        stagedDir = dest;
        storedSource = { kind: "local", path: real };
      } else if (params.source.kind === "bundled") {
        emit({ phase: "extracting", message: "正在复制官方内置扩展…", percent: 20 });
        const bundledDir = this.resolveBundledDir(params.source.bundledId);
        const dest = join(tempDir, "pkg");
        copyPluginTreeSafe(bundledDir, dest, { skipNodeModules: true, forbidBinaries: true });
        stagedDir = dest;
        storedSource = { kind: "bundled", bundledId: params.source.bundledId };
      } else if (params.source.kind === "archive") {
        emit({ phase: "extracting", message: "正在校验并解压压缩包…", percent: 20 });
        const extracted = await extractPluginArchive(params.source.path, join(tempDir, "pkg"), {
          forbidBinaries: true,
        });
        stagedDir = extracted.rootDir;
        storedSource = { kind: "archive", path: resolve(params.source.path) };
      } else {
        if (this.installDriver === undefined) {
          throw new SokamiError(PluginErrorCode.toolUnavailable, "Git installation driver is not registered");
        }
        emit({ phase: "fetching", message: `正在从 Git 拉取 ${params.source.url}…`, percent: 15 });
        const fetched = await this.installDriver.fetchGit({
          url: params.source.url,
          ...(params.source.ref !== undefined ? { ref: params.source.ref } : {}),
          ...(params.source.subdir !== undefined ? { subdir: params.source.subdir } : {}),
          stagingDir: join(tempDir, "git"),
          signal: controller.signal,
          emit,
        });
        const bins = scanPluginBinaries(fetched.pluginRootDir, { skipNodeModules: true });
        if (bins.length > 0) {
          throw new SokamiError(
            PluginErrorCode.unsafeBinary,
            `Git repository contains pre-bundled native binaries: ${bins.join(", ")}`,
          );
        }
        stagedDir = fetched.pluginRootDir;
        storedSource = {
          kind: "git",
          url: params.source.url,
          ...(fetched.ref !== undefined ? { ref: fetched.ref } : {}),
          commit: fetched.commit,
          ...(params.source.subdir !== undefined ? { subdir: params.source.subdir } : {}),
        };
      }

      this.throwIfAborted(controller.signal);
      emit({ phase: "validating", message: "正在校验插件清单…", percent: 35 });
      const manifest = readPluginManifest(stagedDir);
      if (params.expectedId !== undefined && manifest.id !== params.expectedId) {
        throw new SokamiError(
          PluginErrorCode.invalidManifest,
          `plugin manifest id "${manifest.id}" does not match expected id "${params.expectedId}"`,
        );
      }
      pluginId = manifest.id;
      const targetId = manifest.id;

      const result = await this.runExclusive(targetId, async () => {
        if (this.disposing) {
          throw new SokamiError(PluginErrorCode.canceled, "Host 正在关闭，已中止插件安装");
        }
        const existing = this.records.get(targetId);
        if (existing !== undefined && params.overwrite !== true) {
          throw new SokamiError(
            PluginErrorCode.alreadyExists,
            `插件 "${targetId}" 已安装（当前版本 ${existing.version}）`,
          );
        }

        const compat = checkPluginCompatibility(manifest, this.deps.appVersion);
        if (!compat.compatible && params.acceptRisk !== true) {
          throw new SokamiError(
            PluginErrorCode.incompatible,
            compat.reason ?? `插件 "${targetId}" 与当前 Sokami 版本不兼容`,
          );
        }

        let pendingBuilds: readonly string[] = [];
        let approvedBuilds: readonly string[] = [...(params.allowBuilds ?? [])];
        let hasNativeAddon = scanPluginBinaries(stagedDir, { onlyNativeAddons: true }).length > 0;

        if (manifest.hasDependencies && params.source.kind !== "link") {
          if (this.installDriver === undefined) {
            throw new SokamiError(PluginErrorCode.toolUnavailable, "该插件声明了 npm 依赖，但依赖安装器尚未初始化");
          }
          emit({ pluginId: targetId, phase: "installing_deps", message: "正在安装插件依赖…", percent: 50 });
          const depRes = await this.installDriver.installDependencies({
            pluginDir: stagedDir,
            allowBuilds: approvedBuilds,
            signal: controller.signal,
            emit,
          });
          pendingBuilds = depRes.pendingBuilds;
          approvedBuilds = depRes.approvedBuilds;
          hasNativeAddon = depRes.hasNativeAddon;
        }

        this.throwIfAborted(controller.signal);

        // Precheck TS/TSX compilation BEFORE placing over an active version (unless deps await build-script approval).
        if (pendingBuilds.length === 0) {
          emit({ pluginId: targetId, phase: "compiling", message: "正在预编译 TS/TSX 插件源码…", percent: 75 });
          const check = await precheckPlugin(manifest);
          if (!check.ok) {
            throw new SokamiError(PluginErrorCode.compileFailed, check.error ?? "插件编译失败");
          }
        }

        const nowIso = this.now();
        let installDir: string;
        let previousVersion = existing?.previousVersion;
        let previousDir = existing?.previousDir;
        let restartRequired = false;

        if (params.source.kind === "link") {
          installDir = stagedDir;
        } else {
          const finalDir = installedDirFor(this.deps.pluginsDir, targetId);
          mkdirSync(join(this.deps.pluginsDir, "installed"), { recursive: true });
          let finalDirVacated = false;
          if (existing !== undefined && existing.source.kind !== "link" && existsSync(finalDir)) {
            if (existing.hasNativeAddon && this.mountedHosts.has(targetId)) {
              restartRequired = true;
            }
            // Keep one rollback copy in `.backups/<id>`.
            const backupDir = backupDirFor(this.deps.pluginsDir, targetId);
            mkdirSync(join(this.deps.pluginsDir, ".backups"), { recursive: true });
            removeOrTrashDir(this.deps.pluginsDir, backupDir, `${targetId}-oldbak`);
            await this.deactivatePlugin(targetId, { unloadDesktop: false });
            try {
              await renameDirWithRetry(finalDir, backupDir);
              previousVersion = existing.version;
              previousDir = backupDir;
              finalDirVacated = true;
            } catch {
              try {
                // Locked directory on Windows — copy safely (preserving validated in-tree symlinks inside node_modules).
                copyPluginTreeSafe(finalDir, backupDir, {
                  skipNodeModules: false,
                  allowInternalSymlinks: true,
                  maxFiles: MAX_INSTALLED_PLUGIN_FILES,
                  maxBytes: MAX_INSTALLED_PLUGIN_BYTES,
                });
                previousVersion = existing.version;
                previousDir = backupDir;
                if (removeOrTrashDir(this.deps.pluginsDir, finalDir, `${targetId}-prev`)) {
                  finalDirVacated = true;
                } else {
                  restartRequired = true;
                }
              } catch (backupError) {
                // Restore previously active plugin before failing so an update error never leaves it dead.
                if (existing.enabled && !this.deps.safeMode && !this.disposing) {
                  const activated = await this.activateRecordSafe(existing);
                  this.syncRoutesFile();
                  if (activated.desktopBundle !== undefined) {
                    this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
                  }
                }
                throw backupError;
              }
            }
          }
          try {
            if (!existsSync(finalDir)) {
              finalDirVacated = true;
              try {
                await renameDirWithRetry(stagedDir, finalDir);
              } catch {
                copyPluginTreeSafe(stagedDir, finalDir, {
                  skipNodeModules: false,
                  allowInternalSymlinks: true,
                  maxFiles: MAX_INSTALLED_PLUGIN_FILES,
                  maxBytes: MAX_INSTALLED_PLUGIN_BYTES,
                });
              }
            } else {
              // Directory stayed locked — copy files into fresh sibling shouldn't silently mix; fail loudly or mark restart.
              throw new SokamiError(
                PluginErrorCode.busy,
                `插件目录 "${finalDir}" 正被占用，请重启 Sokami 后重试安装或更新`,
              );
            }
          } catch (installMoveError) {
            if (existing !== undefined) {
              try {
                if (finalDirVacated && previousDir !== undefined && existsSync(previousDir)) {
                  const restoreFrom = previousDir;
                  removeOrTrashDir(this.deps.pluginsDir, finalDir, `${targetId}-partial`);
                  if (!existsSync(finalDir)) {
                    await renameDirWithRetry(restoreFrom, finalDir).catch(() => {
                      copyPluginTreeSafe(restoreFrom, finalDir, {
                        skipNodeModules: false,
                        allowInternalSymlinks: true,
                        maxFiles: MAX_INSTALLED_PLUGIN_FILES,
                        maxBytes: MAX_INSTALLED_PLUGIN_BYTES,
                      });
                    });
                  }
                }
                if (existing.enabled && !this.deps.safeMode && !this.disposing) {
                  const activated = await this.activateRecordSafe(existing);
                  this.syncRoutesFile();
                  if (activated.desktopBundle !== undefined) {
                    this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
                  }
                }
              } catch {
                // Best-effort restore; preserve original installMoveError.
              }
            }
            throw installMoveError;
          }
          installDir = finalDir;
        }

        if (!compat.compatible && params.acceptRisk === true) {
          this.exemptions[targetId] = {
            pluginVersion: manifest.version,
            appVersion: this.deps.appVersion,
            platform: process.platform,
            enginesSokami: manifest.enginesSokami ?? "",
            acceptedAt: nowIso,
          };
          this.persistExemptions();
        } else if (compat.compatible && Object.hasOwn(this.exemptions, targetId)) {
          delete this.exemptions[targetId];
          this.persistExemptions();
        }

        const wantEnabled = params.enabled ?? existing?.enabled ?? true;
        const record: StoredPluginRecord = {
          id: targetId,
          displayName: manifest.displayName,
          version: manifest.version,
          ...(manifest.description !== undefined ? { description: manifest.description } : {}),
          ...(manifest.author !== undefined ? { author: manifest.author } : {}),
          ...(manifest.homepage !== undefined ? { homepage: manifest.homepage } : {}),
          permissions: manifest.permissions,
          ...(manifest.platforms !== undefined ? { platforms: manifest.platforms } : {}),
          ...(manifest.enginesSokami !== undefined ? { enginesSokami: manifest.enginesSokami } : {}),
          source: storedSource,
          installDir,
          enabled: wantEnabled,
          hasHost: manifest.hostEntry !== undefined,
          hasDesktop: manifest.desktopEntry !== undefined,
          hasNativeAddon,
          pendingBuilds,
          approvedBuilds,
          ...(previousVersion !== undefined ? { previousVersion } : {}),
          ...(previousDir !== undefined ? { previousDir } : {}),
          installedAt: existing?.installedAt ?? nowIso,
          updatedAt: nowIso,
        };
        if (manifest.iconDataUrl !== undefined) this.iconCache.set(targetId, manifest.iconDataUrl);
        else this.iconCache.delete(targetId);
        this.records.set(targetId, record);
        this.persistRegistry();

        if (pendingBuilds.length > 0) {
          this.deps.notifyProgress({
            jobId,
            pluginId: targetId,
            phase: "pending_builds",
            message: `等待批准 ${pendingBuilds.length} 个依赖的构建脚本`,
            percent: 90,
            done: true,
            pendingBuilds,
          });
          this.deps.notifyChanged({
            reason: existing === undefined ? "installed" : "updated",
            pluginId: targetId,
            pendingRestart: this.restartRequiredIds.size > 0,
          });
          return { plugin: this.toSummary(record), restartRequired, pendingBuilds };
        }

        if (wantEnabled && !this.deps.safeMode) {
          if (restartRequired) {
            this.restartRequiredIds.add(targetId);
          } else {
            emit({ pluginId: targetId, phase: "activating", message: "正在热加载插件…", percent: 90 });
            const activated = await this.activateRecordSafe(record);
            // Always persist `routes.json` BEFORE notifying renderer so `sokami://app/plugins/...` is already authorized.
            this.syncRoutesFile();
            if (activated.desktopBundle !== undefined) {
              this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
            }
          }
        }

        const summary = this.toSummary(record);
        this.deps.notifyProgress({
          jobId,
          pluginId: targetId,
          phase: "completed",
          message: `已安装 ${manifest.displayName} v${manifest.version}`,
          percent: 100,
          done: true,
        });
        this.deps.notifyChanged({
          reason: existing === undefined ? "installed" : "updated",
          pluginId: targetId,
          pendingRestart: this.restartRequiredIds.size > 0,
        });
        return {
          plugin: summary,
          restartRequired: restartRequired || this.restartRequiredIds.has(targetId),
          pendingBuilds,
        };
      });

      return { jobId, ...result };
    } catch (error) {
      const canceled = controller.signal.aborted || (isSokamiError(error) && error.code === PluginErrorCode.canceled);
      this.deps.notifyProgress({
        jobId,
        ...(pluginId !== undefined ? { pluginId } : {}),
        phase: canceled ? "canceled" : "failed",
        message: canceled ? "已取消安装" : errorMessage(error),
        done: true,
        ...(canceled ? { canceled: true } : { error: errorMessage(error) }),
      });
      throw error;
    } finally {
      this.activeJobs.delete(jobId);
      this.notifyJobsChanged();
      removeOrTrashDir(this.deps.pluginsDir, tempDir, `install-${jobId}`);
    }
  }

  /** Cancels an active install/update/build-approval job by `jobId`. */
  cancelInstall(jobId: string): { readonly canceled: boolean } {
    const controller = this.activeJobs.get(jobId);
    if (controller === undefined) return { canceled: false };
    controller.abort();
    return { canceled: true };
  }

  /** Convenience helper to install or upgrade an official bundled plugin from `extensions/`. */
  async installBundled(params: {
    readonly bundledId: string;
    readonly enabled?: boolean;
    readonly acceptRisk?: boolean;
  }): Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }> {
    const res = await this.install({
      source: { kind: "bundled", bundledId: params.bundledId },
      expectedId: params.bundledId,
      overwrite: true,
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      ...(params.acceptRisk !== undefined ? { acceptRisk: params.acceptRisk } : {}),
    });
    return { plugin: res.plugin, restartRequired: res.restartRequired };
  }

  /** Dry-run compile & manifest validation for an installed plugin without touching its live fiber. */
  async precheck(id: string): Promise<PrecheckResult> {
    const rec = this.requireRecord(id);
    const manifest = readPluginManifest(rec.installDir);
    if (manifest.id !== id) {
      throw new SokamiError(
        PluginErrorCode.invalidManifest,
        `plugin manifest id changed from "${id}" to "${manifest.id}"`,
      );
    }
    const compat = checkPluginCompatibility(manifest, this.deps.appVersion);
    const exempt = isCompatibilityExempt(this.exemptions, id, manifest.version, this.deps.appVersion, {
      platform: process.platform,
      enginesSokami: manifest.enginesSokami ?? "",
    });
    if (!compat.compatible && !exempt) {
      throw new SokamiError(PluginErrorCode.incompatible, compat.reason ?? `插件 "${id}" 不兼容当前版本`);
    }
    return await precheckPlugin(manifest);
  }

  /**
   * Transactional dual-side HMR reload (or `precheckOnly: true` dry compile check).
   * Compiles the new source BEFORE touching the live Host fiber; if mounting the new revision throws,
   * automatically restores the previous compiled revision so a broken edit never leaves the plugin dead!
   */
  async reload(
    id: string,
    options?: { readonly precheckOnly?: boolean },
  ): Promise<{
    readonly plugin: PluginSummary;
    readonly restartRequired: boolean;
    readonly hostReloaded: boolean;
    readonly desktopRev?: number;
  }> {
    return this.runExclusive(id, async () => {
      if (this.disposing) {
        throw new SokamiError(PluginErrorCode.canceled, "Host 正在关闭，无法重载插件");
      }
      const rec = this.requireRecord(id);
      const manifest = readPluginManifest(rec.installDir);
      if (manifest.id !== id) {
        throw new SokamiError(
          PluginErrorCode.invalidManifest,
          `plugin manifest id changed from "${id}" to "${manifest.id}"`,
        );
      }
      const compat = checkPluginCompatibility(manifest, this.deps.appVersion);
      const exempt = isCompatibilityExempt(this.exemptions, id, manifest.version, this.deps.appVersion, {
        platform: process.platform,
        enginesSokami: manifest.enginesSokami ?? "",
      });
      if (!compat.compatible && !exempt) {
        throw new SokamiError(PluginErrorCode.incompatible, compat.reason ?? `插件 "${id}" 不兼容当前版本`);
      }

      if (options?.precheckOnly === true) {
        const check = await precheckPlugin(manifest);
        if (!check.ok) {
          throw new SokamiError(PluginErrorCode.compileFailed, check.error ?? "插件预编译检查失败");
        }
        return { plugin: this.toSummary(rec), restartRequired: false, hostReloaded: false };
      }
      if (this.deps.safeMode) {
        throw new SokamiError(PluginErrorCode.safeMode, "当前处于安全模式，无法热加载外部插件");
      }
      if (rec.pendingBuilds.length > 0) {
        throw new SokamiError(
          PluginErrorCode.invalidBuildApproval,
          `插件 "${id}" 仍有待批准的构建脚本：${rec.pendingBuilds.join(", ")}`,
        );
      }

      const hasNativeAddon = scanPluginBinaries(manifest.realDir, { onlyNativeAddons: true }).length > 0;
      const updatedRecord = buildRecordFromManifest(rec, manifest, {
        hasNativeAddon,
        updatedAt: this.now(),
      });

      if (!updatedRecord.enabled) {
        const check = await precheckPlugin(manifest);
        if (!check.ok) {
          throw new SokamiError(PluginErrorCode.compileFailed, check.error ?? "插件预编译检查失败");
        }
        if (manifest.iconDataUrl !== undefined) this.iconCache.set(id, manifest.iconDataUrl);
        else this.iconCache.delete(id);
        this.records.set(id, updatedRecord);
        this.persistRegistry();
        this.deps.notifyChanged({ reason: "reloaded", pluginId: id, pendingRestart: this.restartRequiredIds.size > 0 });
        return { plugin: this.toSummary(updatedRecord), restartRequired: false, hostReloaded: false };
      }

      const prevMounted = this.mountedHosts.get(id);
      if (hasNativeAddon && prevMounted !== undefined) {
        // Loaded Win32 `.node` DLLs stay mapped in the utilityProcess; never risk partial reload.
        if (manifest.iconDataUrl !== undefined) this.iconCache.set(id, manifest.iconDataUrl);
        else this.iconCache.delete(id);
        this.records.set(id, updatedRecord);
        this.persistRegistry();
        this.restartRequiredIds.add(id);
        this.deps.notifyChanged({ reason: "reloaded", pluginId: id, pendingRestart: true });
        return { plugin: this.toSummary(updatedRecord), restartRequired: true, hostReloaded: false };
      }

      // Compile BOTH Host and Desktop ONCE upfront before touching live fibers or persisting updated metadata.
      const rev = this.allocateRevision(id);
      const revDir = resolve(this.deps.pluginsDir, ".compiled", id, `rev-${rev}`);
      let compiledHost: Awaited<ReturnType<typeof compileHostPlugin>> | undefined;
      let compiledDesktop: Awaited<ReturnType<typeof compileDesktopPlugin>> | undefined;
      try {
        if (manifest.hostEntry !== undefined) {
          compiledHost = await compileHostPlugin(this.deps.pluginsDir, manifest, rev);
        }
        if (manifest.desktopEntry !== undefined) {
          compiledDesktop = await compileDesktopPlugin(this.deps.pluginsDir, manifest, rev);
        }
      } catch (compileError) {
        removeOrTrashDir(this.deps.pluginsDir, revDir, `${id}-failed-rev-${rev}`);
        throw compileError;
      }

      const prevDesktopBundle = this.desktopBundles.get(id);
      const hostRollbackInfo =
        prevMounted === undefined
          ? undefined
          : {
              rev: prevMounted.rev,
              revDir: resolve(this.deps.pluginsDir, ".compiled", id, `rev-${prevMounted.rev}`),
              entryPath: prevMounted.entryPath,
              pluginRealDir: prevMounted.pluginRealDir,
              hash: prevMounted.hash,
            };

      let hostReloaded = false;
      if (compiledHost !== undefined) {
        const rollbackInfo = hostRollbackInfo;
        if (prevMounted !== undefined) {
          this.mountedHosts.delete(id);
          this.removeFromMountOrder(id);
          await prevMounted.dispose();
        }
        try {
          const nextMounted = await importAndMountHostPlugin(this.deps.rootCtx, {
            id,
            rev: compiledHost.rev,
            revDir: compiledHost.revDir,
            entryPath: compiledHost.entryPath,
            pluginRealDir: manifest.realDir,
            hash: compiledHost.hash,
          });
          this.mountedHosts.set(id, nextMounted);
          this.mountOrder.push(id);
          this.hostErrors.delete(id);
          hostReloaded = true;
        } catch (mountError) {
          const msg = errorMessage(mountError);
          const details = errorDetails(mountError);
          let rolledBack = false;
          // Roll back to the previous known-good Host revision if it is still on disk.
          if (rollbackInfo !== undefined && existsSync(rollbackInfo.entryPath)) {
            try {
              const restored = await importAndMountHostPlugin(this.deps.rootCtx, { id, ...rollbackInfo });
              this.mountedHosts.set(id, restored);
              this.mountOrder.push(id);
              this.hostErrors.delete(id);
              rolledBack = true;
              this.deps.logger.warn("rolled back external host plugin after reload failure", {
                id,
                failedRev: rev,
                restoredRev: rollbackInfo.rev,
              });
            } catch (rollbackError) {
              this.deps.logger.error("rollback of external host plugin also failed", { id, rollbackError });
            }
          }
          if (!rolledBack) {
            this.hostErrors.set(id, { message: msg, ...(details !== undefined ? { details } : {}) });
          }
          removeOrTrashDir(this.deps.pluginsDir, revDir, `${id}-failed-rev-${rev}`);
          this.deps.notifyChanged({
            reason: "reloaded",
            pluginId: id,
            pendingRestart: this.restartRequiredIds.size > 0,
          });
          throw mountError;
        }
      } else if (prevMounted !== undefined) {
        this.mountedHosts.delete(id);
        this.removeFromMountOrder(id);
        await prevMounted.dispose();
        this.hostErrors.delete(id);
        hostReloaded = true;
      }

      // Host activation succeeded — snapshot previous metadata for cross-side rollback, then commit new record & icon.
      const prevIconDataUrl = this.iconCache.get(id);
      const prevAssetsRoot = this.assetsRoots.get(id);
      if (manifest.iconDataUrl !== undefined) this.iconCache.set(id, manifest.iconDataUrl);
      else this.iconCache.delete(id);
      this.records.set(id, updatedRecord);
      this.persistRegistry();

      let desktopRev: number | undefined;
      if (compiledDesktop !== undefined) {
        const bundle: PluginDesktopBundle = {
          id,
          displayName: manifest.displayName,
          rev: compiledDesktop.rev,
          entryUrl: compiledDesktop.entryUrl,
          ...(compiledDesktop.cssUrl !== undefined ? { cssUrl: compiledDesktop.cssUrl } : {}),
          hash: compiledDesktop.hash,
        };
        this.desktopBundles.set(id, bundle);
        desktopRev = bundle.rev;
        if (manifest.desktopAssetsDir !== undefined) {
          this.assetsRoots.set(id, manifest.desktopAssetsDir);
        } else {
          this.assetsRoots.delete(id);
        }
        this.syncRoutesFile();
        this.pendingDesktopRollbacks.set(id, {
          rev: bundle.rev,
          prevRecord: rec,
          ...(prevIconDataUrl !== undefined ? { prevIconDataUrl } : {}),
          ...(prevAssetsRoot !== undefined ? { prevAssetsRoot } : {}),
          ...(prevDesktopBundle !== undefined ? { prevDesktopBundle } : {}),
          ...(hostRollbackInfo !== undefined ? { hostRollback: hostRollbackInfo } : {}),
        });
        this.deps.notifyDesktopSync({ action: "load", bundle });
      } else if (this.desktopBundles.delete(id)) {
        this.desktopReports.delete(id);
        this.assetsRoots.delete(id);
        this.syncRoutesFile();
        this.deps.notifyDesktopSync({ action: "unload", pluginId: id });
      }

      const pinnedRevs = new Set<number>();
      const activeHostRev = this.mountedHosts.get(id)?.rev;
      if (activeHostRev !== undefined) pinnedRevs.add(activeHostRev);
      if (desktopRev !== undefined) pinnedRevs.add(desktopRev);
      const pendingRb = this.pendingDesktopRollbacks.get(id);
      if (pendingRb !== undefined) {
        pinnedRevs.add(pendingRb.rev);
        if (pendingRb.prevDesktopBundle !== undefined) pinnedRevs.add(pendingRb.prevDesktopBundle.rev);
        if (pendingRb.hostRollback !== undefined) pinnedRevs.add(pendingRb.hostRollback.rev);
      }
      pruneCompiledRevisions(this.deps.pluginsDir, id, 2, pinnedRevs);
      this.restartRequiredIds.delete(id);
      this.deps.notifyChanged({ reason: "reloaded", pluginId: id, pendingRestart: this.restartRequiredIds.size > 0 });
      return {
        plugin: this.toSummary(updatedRecord),
        restartRequired: false,
        hostReloaded,
        ...(desktopRev !== undefined ? { desktopRev } : {}),
      };
    });
  }

  /** Enables or disables an installed plugin immediately (via live mount/dispose when safe). */
  async setEnabled(
    id: string,
    enabled: boolean,
  ): Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }> {
    return this.runExclusive(id, async () => {
      const rec = this.requireRecord(id);
      if (rec.enabled === enabled) {
        return { plugin: this.toSummary(rec), restartRequired: this.restartRequiredIds.has(id) };
      }
      const next: StoredPluginRecord = { ...rec, enabled, updatedAt: this.now() };
      this.records.set(id, next);
      this.persistRegistry();

      let restartRequired = false;
      if (!this.deps.safeMode) {
        if (enabled && next.pendingBuilds.length === 0) {
          const activated = await this.activateRecordSafe(next);
          this.syncRoutesFile();
          if (activated.desktopBundle !== undefined) {
            this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
          }
        } else if (!enabled) {
          const hadNative = next.hasNativeAddon && this.mountedHosts.has(id);
          await this.deactivatePlugin(id, { unloadDesktop: true });
          this.syncRoutesFile();
          if (hadNative) {
            this.restartRequiredIds.add(id);
            restartRequired = true;
          }
        }
      }

      this.deps.notifyChanged({
        reason: enabled ? "enabled" : "disabled",
        pluginId: id,
        pendingRestart: this.restartRequiredIds.size > 0,
      });
      return { plugin: this.toSummary(next), restartRequired };
    });
  }

  /** Checks whether an installed plugin has an update available from its recorded source. */
  async checkUpdate(id: string): Promise<{
    readonly pluginId: string;
    readonly hasUpdate: boolean;
    readonly currentVersion: string;
    readonly latestVersion?: string;
    readonly latestCommit?: string;
    readonly addedPermissions: readonly PluginPermission[];
    readonly notes?: string;
  }> {
    const rec = this.requireRecord(id);
    if (rec.source.kind === "link") {
      return {
        pluginId: id,
        hasUpdate: false,
        currentVersion: rec.version,
        addedPermissions: [],
        notes: "开发链接模式直接读取原目录，请使用“热重载”。",
      };
    }
    if (rec.source.kind === "bundled") {
      const dir = this.resolveBundledDir(rec.source.bundledId);
      const manifest = readPluginManifest(dir);
      const hasUpdate = semver.gt(manifest.version, rec.version);
      return {
        pluginId: id,
        hasUpdate,
        currentVersion: rec.version,
        latestVersion: manifest.version,
        addedPermissions: diffPermissions(rec.permissions, manifest.permissions),
      };
    }
    if (rec.source.kind === "local" || rec.source.kind === "archive") {
      if (!existsSync(rec.source.path)) {
        return {
          pluginId: id,
          hasUpdate: false,
          currentVersion: rec.version,
          addedPermissions: [],
          notes: "原始安装路径已不存在。",
        };
      }
      const inspected = await this.inspect(rec.source);
      const hasUpdate = semver.valid(inspected.version) !== null && semver.gt(inspected.version, rec.version);
      return {
        pluginId: id,
        hasUpdate,
        currentVersion: rec.version,
        latestVersion: inspected.version,
        addedPermissions: diffPermissions(rec.permissions, inspected.permissions),
      };
    }
    // Git source
    if (this.installDriver === undefined) {
      throw new SokamiError(PluginErrorCode.toolUnavailable, "Git driver is not registered");
    }
    const controller = new AbortController();
    const checked = await this.installDriver.checkGitUpdate({
      url: rec.source.url,
      ...(rec.source.ref !== undefined ? { ref: rec.source.ref } : {}),
      currentCommit: rec.source.commit,
      signal: controller.signal,
    });
    return {
      pluginId: id,
      hasUpdate: checked.hasUpdate,
      currentVersion: rec.version,
      ...(checked.latestCommit !== undefined ? { latestCommit: checked.latestCommit } : {}),
      addedPermissions: [],
    };
  }

  /** Re-installs an update from the plugin's recorded source, keeping the previous version for `revert()`. */
  async update(params: {
    readonly id: string;
    readonly acceptRisk?: boolean;
    readonly allowBuilds?: readonly string[];
    readonly jobId?: string;
  }) {
    const rec = this.requireRecord(params.id);
    if (rec.source.kind === "link") {
      const reloaded = await this.reload(params.id);
      return {
        jobId: params.jobId ?? `job_${randomUUID().slice(0, 12)}`,
        plugin: reloaded.plugin,
        restartRequired: reloaded.restartRequired,
        pendingBuilds: rec.pendingBuilds,
      };
    }
    const source: PluginInstallSource =
      rec.source.kind === "git"
        ? {
            kind: "git",
            url: rec.source.url,
            ...(rec.source.ref !== undefined ? { ref: rec.source.ref } : {}),
            ...(rec.source.subdir !== undefined ? { subdir: rec.source.subdir } : {}),
          }
        : rec.source;
    return this.install({
      source,
      expectedId: params.id,
      enabled: rec.enabled,
      overwrite: true,
      ...(params.acceptRisk !== undefined ? { acceptRisk: params.acceptRisk } : {}),
      // Require explicit re-approval of lifecycle scripts across plugin updates unless caller passed `allowBuilds`.
      allowBuilds: params.allowBuilds ?? [],
      ...(params.jobId !== undefined ? { jobId: params.jobId } : {}),
    });
  }

  /** Restores the previous backed-up version of a managed plugin after an update. */
  async revert(id: string): Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }> {
    return this.runExclusive(id, async () => {
      const rec = this.requireRecord(id);
      if (rec.source.kind === "link" || rec.previousDir === undefined || !existsSync(rec.previousDir)) {
        throw new SokamiError(PluginErrorCode.noPreviousVersion, `插件 "${id}" 没有可回退的上一版本`);
      }
      if (!isWithinPath(resolve(rec.installDir), resolve(join(this.deps.pluginsDir, "installed")), { strict: true })) {
        throw new SokamiError(PluginErrorCode.invalidSource, `refusing to revert non-managed path "${rec.installDir}"`);
      }
      if (!isWithinPath(resolve(rec.previousDir), resolve(join(this.deps.pluginsDir, ".backups")), { strict: true })) {
        throw new SokamiError(PluginErrorCode.invalidSource, `refusing to revert from path outside .backups`);
      }
      const hadNative = rec.hasNativeAddon && this.mountedHosts.has(id);
      await this.deactivatePlugin(id, { unloadDesktop: true });

      const currentDir = rec.installDir;
      const swapDir = this.createTempStagingDir(`revert-${id}`);
      try {
        if (existsSync(currentDir)) await renameDirWithRetry(currentDir, join(swapDir, "curr"));
        await renameDirWithRetry(rec.previousDir, currentDir);
      } catch (error) {
        if (existsSync(join(swapDir, "curr")) && !existsSync(currentDir)) {
          try {
            renameSync(join(swapDir, "curr"), currentDir);
          } catch {
            // Keep original error.
          }
        }
        throw new SokamiError(PluginErrorCode.busy, `回退插件 "${id}" 失败，文件可能正被占用：${errorMessage(error)}`, {
          cause: error,
        });
      } finally {
        removeOrTrashDir(this.deps.pluginsDir, swapDir, `revert-${id}`);
      }

      const manifest = readPluginManifest(currentDir);
      if (manifest.id !== id) {
        throw new SokamiError(
          PluginErrorCode.invalidManifest,
          `backed-up plugin manifest id "${manifest.id}" does not match "${id}"`,
        );
      }
      const hasNativeAddon = scanPluginBinaries(manifest.realDir, { onlyNativeAddons: true }).length > 0;
      const reverted = buildRecordFromManifest(rec, manifest, {
        hasNativeAddon,
        updatedAt: this.now(),
        clearPrevious: true,
        pendingBuilds: [],
      });
      if (manifest.iconDataUrl !== undefined) this.iconCache.set(id, manifest.iconDataUrl);
      else this.iconCache.delete(id);
      this.records.set(id, reverted);
      this.persistRegistry();

      let restartRequired = hadNative;
      if (reverted.enabled && !this.deps.safeMode) {
        if (hadNative) {
          this.restartRequiredIds.add(id);
        } else {
          const activated = await this.activateRecordSafe(reverted);
          this.syncRoutesFile();
          if (activated.desktopBundle !== undefined) {
            this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
          }
          restartRequired = false;
        }
      }

      this.deps.notifyChanged({ reason: "reverted", pluginId: id, pendingRestart: this.restartRequiredIds.size > 0 });
      return { plugin: this.toSummary(reverted), restartRequired };
    });
  }

  /**
   * Uninstalls a plugin. For dev-links (`kind: "link"`), removes only the registration and compiled cache,
   * never touching the source folder. When `deleteData: true`, wipes `ext_<safeId>__*` tables, `storage_migration`,
   * `ext.<id>.*` & `view.ext.<id>.*` settings, and `credentials/ext.<id>/`.
   */
  async uninstall(
    id: string,
    options?: { readonly deleteData?: boolean },
  ): Promise<{
    readonly pluginId: string;
    readonly deletedData: boolean;
    readonly deferred: boolean;
    readonly restartRequired: boolean;
  }> {
    return this.runExclusive(id, async () => {
      const rec = this.requireRecord(id);
      const deleteData = options?.deleteData === true;
      const hadNative = rec.hasNativeAddon && this.mountedHosts.has(id);

      await this.deactivatePlugin(id, { unloadDesktop: true });

      let deferred = false;
      if (rec.source.kind !== "link") {
        const removed = this.removeManagedDir(rec.installDir, join(this.deps.pluginsDir, "installed"), id);
        if (!removed) deferred = true;
      }
      let prevRemoved = true;
      if (rec.previousDir !== undefined) {
        prevRemoved = this.removeManagedDir(rec.previousDir, join(this.deps.pluginsDir, ".backups"), `${id}-prev`);
      }
      removeOrTrashDir(this.deps.pluginsDir, join(this.deps.pluginsDir, ".compiled", id), `${id}-compiled`);

      if (deferred) {
        const { previousDir: _pd, previousVersion: _pv, ...base } = rec;
        const marked: StoredPluginRecord = {
          ...base,
          ...(!prevRemoved && rec.previousDir !== undefined ? { previousDir: rec.previousDir } : {}),
          ...(!prevRemoved && rec.previousVersion !== undefined ? { previousVersion: rec.previousVersion } : {}),
          enabled: false,
          pendingUninstall: true,
          pendingDeleteData: deleteData,
          updatedAt: this.now(),
        };
        this.records.set(id, marked);
        this.persistRegistry();
        this.restartRequiredIds.add(id);
        this.syncRoutesFile();
        this.deps.notifyChanged({ reason: "uninstalled", pluginId: id, pendingRestart: true });
        return { pluginId: id, deletedData: false, deferred: true, restartRequired: true };
      }

      if (deleteData) {
        try {
          await purgeExternalPluginData(id, this.deps.purgeData);
        } catch (purgeError) {
          // Directory is already gone; keep record marked `pendingUninstall + pendingDeleteData` so next boot retries purge.
          const { previousDir: _pd, previousVersion: _pv, ...base } = rec;
          this.records.set(id, {
            ...base,
            enabled: false,
            pendingUninstall: true,
            pendingDeleteData: true,
            updatedAt: this.now(),
          });
          this.persistRegistry();
          this.syncRoutesFile();
          this.deps.notifyChanged({
            reason: "uninstalled",
            pluginId: id,
            pendingRestart: this.restartRequiredIds.size > 0,
          });
          throw purgeError;
        }
      }

      this.records.delete(id);
      this.hostErrors.delete(id);
      this.desktopReports.delete(id);
      this.iconCache.delete(id);
      this.assetsRoots.delete(id);
      delete this.exemptions[id];
      this.persistRegistry();
      this.persistExemptions();
      this.syncRoutesFile();

      if (hadNative) {
        this.restartRequiredIds.add(id);
      } else {
        this.restartRequiredIds.delete(id);
      }
      this.deps.notifyChanged({
        reason: "uninstalled",
        pluginId: id,
        pendingRestart: this.restartRequiredIds.size > 0,
      });
      return { pluginId: id, deletedData: deleteData, deferred: false, restartRequired: hadNative };
    });
  }

  /** Cancels a deferred uninstall (`pendingUninstall === true`). */
  async cancelUninstall(id: string): Promise<{ readonly plugin: PluginSummary }> {
    return this.runExclusive(id, async () => {
      const rec = this.requireRecord(id);
      const hasPrevDir = rec.previousDir !== undefined && existsSync(rec.previousDir);
      const {
        pendingUninstall: _pu,
        pendingDeleteData: _pd,
        previousDir: _prevDir,
        previousVersion: _prevVer,
        ...rest
      } = rec;
      const next: StoredPluginRecord = {
        ...rest,
        ...(hasPrevDir && rec.previousDir !== undefined ? { previousDir: rec.previousDir } : {}),
        ...(hasPrevDir && rec.previousVersion !== undefined ? { previousVersion: rec.previousVersion } : {}),
        updatedAt: this.now(),
      };
      this.records.set(id, next);
      this.persistRegistry();
      if (!rec.hasNativeAddon) {
        this.restartRequiredIds.delete(id);
      }
      this.deps.notifyChanged({
        reason: "uninstall_canceled",
        pluginId: id,
        pendingRestart: this.restartRequiredIds.size > 0,
      });
      return { plugin: this.toSummary(next) };
    });
  }

  /** Grants or revokes an exact `(pluginVersion, appVersion, platform, engines.sokami)` compatibility exemption. */
  async setCompatibilityExemption(params: {
    readonly id: string;
    readonly exempt: boolean;
    readonly acceptRisk?: boolean;
  }): Promise<{ readonly plugin: PluginSummary }> {
    return this.runExclusive(params.id, async () => {
      let rec = this.requireRecord(params.id);
      let liveManifest: ParsedPluginManifest | undefined;
      try {
        const read = readPluginManifest(rec.installDir);
        if (read.id === params.id) {
          liveManifest = read;
          rec = buildRecordFromManifest(rec, read, {
            hasNativeAddon: rec.hasNativeAddon,
            updatedAt: this.now(),
          });
          this.records.set(params.id, rec);
          this.persistRegistry();
        }
      } catch {
        // Keep stored record metadata when linked dir is temporarily unavailable.
      }
      if (params.exempt) {
        if (params.acceptRisk !== true) {
          throw new SokamiError(PluginErrorCode.incompatible, "设置兼容性豁免必须显式确认 acceptRisk: true");
        }
        this.exemptions[params.id] = {
          pluginVersion: liveManifest?.version ?? rec.version,
          appVersion: this.deps.appVersion,
          platform: process.platform,
          enginesSokami: liveManifest?.enginesSokami ?? rec.enginesSokami ?? "",
          acceptedAt: this.now(),
        };
      } else {
        delete this.exemptions[params.id];
      }
      this.persistExemptions();

      if (!this.deps.safeMode && rec.enabled) {
        if (params.exempt && rec.pendingBuilds.length === 0) {
          const activated = await this.activateRecordSafe(rec);
          this.syncRoutesFile();
          if (activated.desktopBundle !== undefined) {
            this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
          }
        } else if (!params.exempt) {
          const compat = checkPluginCompatibility(liveManifest ?? rec, this.deps.appVersion);
          if (!compat.compatible) {
            const hadNative = rec.hasNativeAddon && this.mountedHosts.has(params.id);
            await this.deactivatePlugin(params.id, { unloadDesktop: true });
            if (hadNative) this.restartRequiredIds.add(params.id);
            this.syncRoutesFile();
          }
        }
      }

      this.deps.notifyChanged({
        reason: "compatibility",
        pluginId: params.id,
        pendingRestart: this.restartRequiredIds.size > 0,
      });
      return { plugin: this.toSummary(rec) };
    });
  }

  /** Approves specific pending dependency build scripts and re-runs dependency installation + activation. */
  async approveBuilds(params: {
    readonly id: string;
    readonly packages: readonly string[];
    readonly jobId?: string;
  }): Promise<{
    readonly jobId: string;
    readonly plugin: PluginSummary;
    readonly restartRequired: boolean;
    readonly pendingBuilds: readonly string[];
  }> {
    if (this.installDriver === undefined) {
      throw new SokamiError(PluginErrorCode.toolUnavailable, "依赖安装器尚未初始化");
    }
    const driver = this.installDriver;
    const { jobId, controller } = this.claimJob(params.jobId);
    const emit: ProgressEmitter = (update) => {
      this.deps.notifyProgress({ jobId, pluginId: params.id, ...update, done: false });
    };

    try {
      const result = await this.runExclusive(params.id, async () => {
        const rec = this.requireRecord(params.id);
        const mergedApproved = driver.validateBuildApprovals({
          pluginDir: rec.installDir,
          pendingBuilds: rec.pendingBuilds,
          approvedBuilds: rec.approvedBuilds,
          requestedPackages: params.packages,
        });
        const remainingBlocked = rec.pendingBuilds.filter((pkg) => !mergedApproved.includes(pkg));

        emit({ phase: "installing_deps", message: "正在使用已批准的构建脚本重新安装依赖…", percent: 35 });
        const depRes = await driver.installDependencies({
          pluginDir: rec.installDir,
          allowBuilds: mergedApproved,
          blockedBuilds: remainingBlocked,
          frozenLockfile: true,
          signal: controller.signal,
          emit,
        });

        const next: StoredPluginRecord = {
          ...rec,
          pendingBuilds: depRes.pendingBuilds,
          approvedBuilds: depRes.approvedBuilds,
          hasNativeAddon: depRes.hasNativeAddon,
          updatedAt: this.now(),
        };
        this.records.set(params.id, next);
        this.persistRegistry();

        let restartRequired = false;
        if (depRes.pendingBuilds.length === 0 && next.enabled && !this.deps.safeMode) {
          if (depRes.hasNativeAddon && this.mountedHosts.has(params.id)) {
            this.restartRequiredIds.add(params.id);
            restartRequired = true;
          } else {
            emit({ phase: "activating", message: "正在编译并热加载插件…", percent: 85 });
            const activated = await this.activateRecordSafe(next);
            this.syncRoutesFile();
            if (activated.desktopBundle !== undefined) {
              this.deps.notifyDesktopSync({ action: "load", bundle: activated.desktopBundle });
            }
          }
        }

        this.deps.notifyProgress({
          jobId,
          pluginId: params.id,
          phase: depRes.pendingBuilds.length > 0 ? "pending_builds" : "completed",
          message:
            depRes.pendingBuilds.length > 0
              ? `仍有 ${depRes.pendingBuilds.length} 个待批准的构建脚本`
              : "构建脚本已批准并完成安装",
          percent: 100,
          done: true,
          ...(depRes.pendingBuilds.length > 0 ? { pendingBuilds: depRes.pendingBuilds } : {}),
        });
        this.deps.notifyChanged({
          reason: "builds",
          pluginId: params.id,
          pendingRestart: this.restartRequiredIds.size > 0,
        });
        return { plugin: this.toSummary(next), restartRequired, pendingBuilds: depRes.pendingBuilds };
      });
      return { jobId, ...result };
    } catch (error) {
      const canceled = controller.signal.aborted || (isSokamiError(error) && error.code === PluginErrorCode.canceled);
      this.deps.notifyProgress({
        jobId,
        pluginId: params.id,
        phase: canceled ? "canceled" : "failed",
        message: canceled ? "已取消" : errorMessage(error),
        done: true,
        ...(canceled ? { canceled: true } : { error: errorMessage(error) }),
      });
      throw error;
    } finally {
      this.activeJobs.delete(jobId);
      this.notifyJobsChanged();
    }
  }

  /** Scaffolds a starter TS/TSX plugin and optionally links + hot-loads it immediately. */
  async scaffold(params: {
    readonly id: string;
    readonly displayName: string;
    readonly description?: string;
    readonly target?: PluginScaffoldTarget;
    readonly template?: PluginScaffoldTemplate;
    readonly directory?: string;
    readonly linkAndLoad?: boolean;
  }): Promise<{
    readonly id: string;
    readonly dir: string;
    readonly files: readonly string[];
    readonly plugin?: PluginSummary;
  }> {
    const out = scaffoldPlugin({
      pluginsDir: this.deps.pluginsDir,
      id: params.id,
      displayName: params.displayName,
      ...(params.description !== undefined ? { description: params.description } : {}),
      target: params.target ?? "both",
      ...(params.template !== undefined ? { template: params.template } : {}),
      ...(params.directory !== undefined ? { directory: params.directory } : {}),
    });
    if (params.linkAndLoad === true) {
      const installed = await this.install({
        source: { kind: "link", path: out.dir },
        enabled: true,
      });
      return { ...out, plugin: installed.plugin };
    }
    this.deps.notifyChanged({
      reason: "scaffolded",
      pluginId: out.id,
      pendingRestart: this.restartRequiredIds.size > 0,
    });
    return out;
  }

  /** Refreshes `<pluginsDir>/.sokami-types/{index.d.ts,tsconfig.base.json}`. */
  syncTypes(): { readonly dir: string; readonly files: readonly string[] } {
    return syncPluginTypes(this.deps.pluginsDir);
  }

  /** Records the renderer's mount outcome for a desktop bundle revision. */
  reportDesktop(params: {
    readonly id: string;
    readonly rev: number;
    readonly ok: boolean;
    readonly error?: string;
    readonly details?: string;
  }): { readonly ok: true } {
    if (!this.records.has(params.id)) return { ok: true };
    const existing = this.desktopReports.get(params.id);
    if (existing !== undefined && params.rev < existing.rev) return { ok: true };
    this.desktopReports.set(params.id, {
      rev: params.rev,
      ok: params.ok,
      ...(params.error !== undefined ? { error: params.error } : {}),
      ...(params.details !== undefined ? { details: params.details } : {}),
    });
    if (!params.ok) {
      this.deps.logger.error("external desktop plugin failed to mount", {
        id: params.id,
        rev: params.rev,
        error: params.error,
      });
      // Prevent cross-side HMR rollback skew: serialize the entire rollback inside `runExclusive(id)` and re-verify
      // live plugin state so concurrent uninstall/disable/newer-reload cannot be resurrected or overwritten.
      const pending = this.pendingDesktopRollbacks.get(params.id);
      if (pending !== undefined && pending.rev === params.rev) {
        void this.runExclusive(params.id, async () => {
          if (this.disposing) return;
          const liveRollback = this.pendingDesktopRollbacks.get(params.id);
          if (liveRollback === undefined || liveRollback.rev !== params.rev) return;
          const liveRec = this.records.get(params.id);
          if (liveRec === undefined || !liveRec.enabled) {
            this.pendingDesktopRollbacks.delete(params.id);
            return;
          }
          this.pendingDesktopRollbacks.delete(params.id);
          // Clear the failed higher-rev report so the renderer's subsequent ok report for the lower restored rev is accepted!
          this.desktopReports.delete(params.id);
          this.records.set(params.id, liveRollback.prevRecord);
          if (liveRollback.prevIconDataUrl !== undefined) this.iconCache.set(params.id, liveRollback.prevIconDataUrl);
          else this.iconCache.delete(params.id);
          if (liveRollback.prevAssetsRoot !== undefined) this.assetsRoots.set(params.id, liveRollback.prevAssetsRoot);
          else this.assetsRoots.delete(params.id);
          this.persistRegistry();

          if (liveRollback.prevDesktopBundle !== undefined) {
            this.desktopBundles.set(params.id, liveRollback.prevDesktopBundle);
            this.syncRoutesFile();
            this.deps.notifyDesktopSync({ action: "load", bundle: liveRollback.prevDesktopBundle });
          } else {
            this.desktopBundles.delete(params.id);
            this.syncRoutesFile();
            this.deps.notifyDesktopSync({ action: "unload", pluginId: params.id });
          }

          const current = this.mountedHosts.get(params.id);
          if (liveRollback.hostRollback !== undefined && existsSync(liveRollback.hostRollback.entryPath)) {
            const hostInfo = liveRollback.hostRollback;
            if (current !== undefined) {
              this.mountedHosts.delete(params.id);
              this.removeFromMountOrder(params.id);
              await current.dispose();
            }
            if (this.disposing || this.records.get(params.id)?.enabled !== true) return;
            const restored = await importAndMountHostPlugin(this.deps.rootCtx, { id: params.id, ...hostInfo });
            this.mountedHosts.set(params.id, restored);
            this.mountOrder.push(params.id);
            this.hostErrors.delete(params.id);
            this.deps.logger.warn("rolled back host side after desktop HMR mount failure", {
              id: params.id,
              failedRev: params.rev,
              restoredRev: hostInfo.rev,
            });
          } else if (liveRollback.hostRollback === undefined && current !== undefined && current.rev === params.rev) {
            // Unload a newly-added Host entry introduced by the failed revision so Host matches rolled-back prevRecord.
            this.mountedHosts.delete(params.id);
            this.removeFromMountOrder(params.id);
            await current.dispose();
            this.hostErrors.delete(params.id);
            this.deps.logger.warn("unloaded newly-added host entry after desktop HMR mount failure", {
              id: params.id,
              failedRev: params.rev,
            });
          } else if (liveRollback.hostRollback !== undefined && current !== undefined && current.rev === params.rev) {
            // Rollback bundle file is missing on disk; still dispose the failed revision's Host fiber so it never stays live.
            this.mountedHosts.delete(params.id);
            this.removeFromMountOrder(params.id);
            await current.dispose();
            this.hostErrors.set(params.id, {
              message: `Cross-side HMR rollback target rev-${liveRollback.hostRollback.rev} is missing on disk; unloaded failed host rev-${params.rev}`,
            });
            this.deps.logger.warn("unloaded failed host entry because rollback artifact was missing", {
              id: params.id,
              failedRev: params.rev,
              expectedRollbackRev: liveRollback.hostRollback.rev,
            });
          }
          // Best-effort cleanup of failed revision artifacts so repeated failures never crowd out the healthy rev.
          try {
            rmSync(resolve(this.deps.pluginsDir, ".compiled", params.id, `rev-${params.rev}`), {
              recursive: true,
              force: true,
            });
          } catch {
            // Transient Windows file lock — ignore.
          }
          this.deps.notifyChanged({
            reason: "reloaded",
            pluginId: params.id,
            pendingRestart: this.restartRequiredIds.size > 0,
          });
        }).catch((err: unknown) => {
          const details = errorDetails(err);
          this.hostErrors.set(params.id, {
            message: `Cross-side HMR host rollback failed: ${errorMessage(err)}`,
            ...(details !== undefined ? { details } : {}),
          });
          this.deps.logger.error("cross-side HMR host rollback failed", { id: params.id, error: err });
          this.deps.notifyChanged({
            reason: "desktop_reported",
            pluginId: params.id,
            pendingRestart: this.restartRequiredIds.size > 0,
          });
        });
      }
    } else {
      const rollback = this.pendingDesktopRollbacks.get(params.id);
      if (rollback !== undefined && rollback.rev <= params.rev) {
        this.pendingDesktopRollbacks.delete(params.id);
      }
    }
    this.deps.notifyChanged({
      reason: "desktop_reported",
      pluginId: params.id,
      pendingRestart: this.restartRequiredIds.size > 0,
    });
    return { ok: true };
  }

  // ---------- Internals ----------

  private async stageSourceForInspect(
    source: PluginInstallSource,
    tempDir: string,
    signal: AbortSignal,
  ): Promise<{ readonly pluginDir: string; readonly commit?: string }> {
    if (source.kind === "local" || source.kind === "link") {
      return { pluginDir: realpathSync.native(resolve(source.path)) };
    }
    if (source.kind === "bundled") {
      return { pluginDir: this.resolveBundledDir(source.bundledId) };
    }
    if (source.kind === "archive") {
      // Allow inspection to report bundled binaries cleanly instead of aborting early with an opaque error.
      const extracted = await extractPluginArchive(source.path, join(tempDir, "pkg"), { forbidBinaries: false });
      return { pluginDir: extracted.rootDir };
    }
    if (this.installDriver === undefined) {
      throw new SokamiError(PluginErrorCode.toolUnavailable, "Git driver is not registered");
    }
    const fetched = await this.installDriver.fetchGit({
      url: source.url,
      ...(source.ref !== undefined ? { ref: source.ref } : {}),
      ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
      stagingDir: join(tempDir, "git"),
      signal,
      emit: () => {},
    });
    return { pluginDir: fetched.pluginRootDir, commit: fetched.commit };
  }

  private resolveBundledDir(bundledId: string): string {
    if (!PLUGIN_ID_RE.test(bundledId)) {
      throw new SokamiError(PluginErrorCode.invalidSource, `invalid bundled plugin id "${bundledId}"`);
    }
    const base = this.deps.bundledExtensionsDir;
    if (base === undefined || !existsSync(base)) {
      throw new SokamiError(PluginErrorCode.notFound, `bundled extensions directory is not available`);
    }
    const candidate = join(base, bundledId);
    if (existsSync(join(candidate, "package.json"))) {
      try {
        if (readPluginManifest(candidate).id === bundledId) return candidate;
      } catch {
        // Fall through to full scan.
      }
    }
    // Fallback scan by manifest id when folder name differs.
    for (const name of readdirSync(base)) {
      const dir = join(base, name);
      try {
        if (!statSync(dir).isDirectory() || !existsSync(join(dir, "package.json"))) continue;
        const manifest = readPluginManifest(dir);
        if (manifest.id === bundledId) return dir;
      } catch {
        // Ignore broken neighbor folders.
      }
    }
    throw new SokamiError(PluginErrorCode.notFound, `bundled plugin "${bundledId}" not found`);
  }

  private async activateRecordSafe(
    rec: StoredPluginRecord,
  ): Promise<{ readonly ok: boolean; readonly desktopBundle?: PluginDesktopBundle }> {
    if (this.disposing) return { ok: false };
    const id = rec.id;
    // Always watch enabled `kind: "link"` directories even if initial activation fails so fixing the file recovers via auto-HMR!
    if (rec.source.kind === "link" && rec.enabled && existsSync(rec.installDir)) {
      this.linkWatcher.watch(id, rec.installDir);
    }
    let manifest: ParsedPluginManifest;
    try {
      manifest = readPluginManifest(rec.installDir);
      if (manifest.id !== id) {
        throw new SokamiError(
          PluginErrorCode.invalidManifest,
          `plugin manifest id "${manifest.id}" does not match registered id "${id}"`,
        );
      }
    } catch (error) {
      const details = errorDetails(error);
      this.hostErrors.set(id, { message: errorMessage(error), ...(details !== undefined ? { details } : {}) });
      this.deps.logger.error("failed to read external plugin manifest", { id, error });
      return { ok: false };
    }

    if (manifest.iconDataUrl !== undefined) this.iconCache.set(id, manifest.iconDataUrl);
    else this.iconCache.delete(id);
    const compat = checkPluginCompatibility(manifest, this.deps.appVersion);
    const exempt = isCompatibilityExempt(this.exemptions, id, manifest.version, this.deps.appVersion, {
      platform: process.platform,
      enginesSokami: manifest.enginesSokami ?? "",
    });
    if (!compat.compatible && !exempt) {
      this.hostErrors.delete(id);
      return { ok: false };
    }

    const rev = this.allocateRevision(id);
    if (manifest.hostEntry !== undefined) {
      try {
        const prev = this.mountedHosts.get(id);
        if (prev !== undefined) {
          this.mountedHosts.delete(id);
          this.removeFromMountOrder(id);
          await prev.dispose();
        }
        const compiled = await compileHostPlugin(this.deps.pluginsDir, manifest, rev);
        const mounted = await importAndMountHostPlugin(this.deps.rootCtx, {
          id,
          rev: compiled.rev,
          revDir: compiled.revDir,
          entryPath: compiled.entryPath,
          pluginRealDir: manifest.realDir,
          hash: compiled.hash,
        });
        this.mountedHosts.set(id, mounted);
        this.mountOrder.push(id);
        this.hostErrors.delete(id);
      } catch (error) {
        const details = errorDetails(error);
        this.hostErrors.set(id, { message: errorMessage(error), ...(details !== undefined ? { details } : {}) });
        this.deps.logger.error("failed to load external host plugin", { id, error });
        return { ok: false };
      }
    } else {
      this.hostErrors.delete(id);
    }

    let desktopBundle: PluginDesktopBundle | undefined;
    if (manifest.desktopEntry !== undefined) {
      try {
        const compiled = await compileDesktopPlugin(this.deps.pluginsDir, manifest, rev);
        desktopBundle = {
          id,
          displayName: manifest.displayName,
          rev: compiled.rev,
          entryUrl: compiled.entryUrl,
          ...(compiled.cssUrl !== undefined ? { cssUrl: compiled.cssUrl } : {}),
          hash: compiled.hash,
        };
        this.desktopBundles.set(id, desktopBundle);
        if (manifest.desktopAssetsDir !== undefined) {
          this.assetsRoots.set(id, manifest.desktopAssetsDir);
        } else {
          this.assetsRoots.delete(id);
        }
      } catch (error) {
        const details = errorDetails(error);
        this.hostErrors.set(id, { message: errorMessage(error), ...(details !== undefined ? { details } : {}) });
        this.deps.logger.error("failed to compile external desktop plugin", { id, error });
        return { ok: false };
      }
    }

    const pinnedRevs = new Set<number>();
    const activeHostRev = this.mountedHosts.get(id)?.rev;
    if (activeHostRev !== undefined) pinnedRevs.add(activeHostRev);
    if (desktopBundle !== undefined) pinnedRevs.add(desktopBundle.rev);
    const pendingRb = this.pendingDesktopRollbacks.get(id);
    if (pendingRb !== undefined) {
      pinnedRevs.add(pendingRb.rev);
      if (pendingRb.prevDesktopBundle !== undefined) pinnedRevs.add(pendingRb.prevDesktopBundle.rev);
      if (pendingRb.hostRollback !== undefined) pinnedRevs.add(pendingRb.hostRollback.rev);
    }
    pruneCompiledRevisions(this.deps.pluginsDir, id, 2, pinnedRevs);
    if (rec.source.kind === "link") {
      this.linkWatcher.watch(id, rec.installDir);
    }
    return { ok: true, ...(desktopBundle !== undefined ? { desktopBundle } : {}) };
  }

  private async deactivatePlugin(id: string, options: { readonly unloadDesktop: boolean }): Promise<void> {
    await this.linkWatcher.unwatch(id);
    this.pendingDesktopRollbacks.delete(id);
    const mounted = this.mountedHosts.get(id);
    if (mounted !== undefined) {
      this.mountedHosts.delete(id);
      this.removeFromMountOrder(id);
      try {
        await mounted.dispose();
      } catch (error) {
        this.deps.logger.error("error disposing external host plugin", { id, error });
      }
    }
    if (options.unloadDesktop && this.desktopBundles.delete(id)) {
      this.desktopReports.delete(id);
      this.assetsRoots.delete(id);
      this.deps.notifyDesktopSync({ action: "unload", pluginId: id });
    }
  }

  private allocateRevision(id: string): number {
    const prev = this.revCounters.get(id) ?? 0;
    const next = nextCompiledRevision(this.deps.pluginsDir, id, prev);
    this.revCounters.set(id, next);
    return next;
  }

  private removeFromMountOrder(id: string): void {
    const idx = this.mountOrder.indexOf(id);
    if (idx !== -1) this.mountOrder.splice(idx, 1);
  }

  /** Snapshot of active plugin install/update/build-approval job IDs (for Host background activity reporting). */
  listActiveJobIds(): readonly string[] {
    return [...this.activeJobs.keys()];
  }

  private notifyJobsChanged(): void {
    this.ctx.get("platform")?.notifyActivityChanged();
  }

  private claimJob(rawJobId: string | undefined): { readonly jobId: string; readonly controller: AbortController } {
    const jobId = rawJobId ?? `job_${randomUUID().slice(0, 12)}`;
    if (!JOB_ID_RE.test(jobId)) {
      throw new SokamiError(PluginErrorCode.invalidSource, `invalid jobId "${jobId}"`);
    }
    if (this.activeJobs.has(jobId)) {
      throw new SokamiError(PluginErrorCode.busy, `jobId "${jobId}" is already active`);
    }
    const controller = new AbortController();
    this.activeJobs.set(jobId, controller);
    this.notifyJobsChanged();
    return { jobId, controller };
  }

  private runExclusive<T>(id: string, task: () => Promise<T>): Promise<T> {
    const run = this.mutex.run(id, task);
    const cleanup = (): void => {
      this.inFlightTasks.delete(tracked);
    };
    const tracked = run.then(cleanup, cleanup);
    this.inFlightTasks.add(tracked);
    return run;
  }

  private removeManagedDir(dir: string, allowedRoot: string, label: string): boolean {
    const resolvedDir = resolve(dir);
    const resolvedRoot = resolve(allowedRoot);
    if (!isWithinPath(resolvedDir, resolvedRoot, { strict: true })) {
      this.deps.logger.warn("refusing to remove directory outside managed plugin root", { dir, allowedRoot, label });
      return false;
    }
    return removeOrTrashDir(this.deps.pluginsDir, resolvedDir, label);
  }

  private createTempStagingDir(prefix: string): string {
    const root = resolve(stagingRoot(this.deps.pluginsDir));
    const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    const dir = resolve(root, `${safePrefix}-${Date.now()}-${randomUUID().slice(0, 6)}`);
    if (!isWithinPath(dir, root, { strict: true })) {
      throw new SokamiError(PluginErrorCode.invalidSource, `staging directory escaped root: "${prefix}"`);
    }
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private requireRecord(id: string): StoredPluginRecord {
    const rec = this.records.get(id);
    if (rec === undefined) {
      throw new SokamiError(PluginErrorCode.notFound, `未找到外部插件 "${id}"`);
    }
    return rec;
  }

  private persistRegistry(): void {
    writeRegistry(
      this.deps.pluginsDir,
      [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  private persistExemptions(): void {
    writeCompatibilityExemptions(this.deps.pluginsDir, this.exemptions);
  }

  private syncRoutesFile(): void {
    const routes: Record<string, DesktopAssetRouteEntry> = {};
    if (!this.deps.safeMode) {
      for (const [id, bundle] of this.desktopBundles) {
        const assetsRoot = this.assetsRoots.get(id);
        routes[id] = {
          activeRev: bundle.rev,
          ...(assetsRoot !== undefined ? { assetsRoot } : {}),
        };
      }
    }
    try {
      writeDesktopAssetRoutes(this.deps.pluginsDir, routes);
    } catch (error) {
      this.deps.logger.warn("failed to write compiled plugin asset routes", { error });
    }
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new SokamiError(PluginErrorCode.canceled, "操作已取消");
    }
  }

  private toSummary(rec: StoredPluginRecord): PluginSummary {
    const compat = checkPluginCompatibility(rec, this.deps.appVersion);
    const exempt = isCompatibilityExempt(this.exemptions, rec.id, rec.version, this.deps.appVersion, {
      platform: process.platform,
      enginesSokami: rec.enginesSokami ?? "",
    });
    const mounted = this.mountedHosts.get(rec.id);
    const bundle = this.desktopBundles.get(rec.id);
    const desktopReport = this.desktopReports.get(rec.id);
    const hostError = this.hostErrors.get(rec.id);
    const restartRequired = this.restartRequiredIds.has(rec.id);

    const desktopLoaded = bundle !== undefined && desktopReport?.rev === bundle.rev && desktopReport.ok;
    const desktopError =
      bundle !== undefined && desktopReport?.rev === bundle.rev && !desktopReport.ok ? desktopReport.error : undefined;

    let state: PluginLifecycleState;
    if (rec.pendingUninstall === true) state = "pending_uninstall";
    else if (!rec.enabled) state = "disabled";
    else if (this.deps.safeMode) state = "safe_mode";
    else if (rec.pendingBuilds.length > 0) state = "pending_builds";
    else if (!compat.compatible && !exempt) state = "incompatible";
    else if (restartRequired) state = "pending_restart";
    else if (hostError !== undefined || desktopError !== undefined) state = "failed";
    else state = "active";

    let realDir = rec.installDir;
    try {
      realDir = realpathSync.native(rec.installDir);
    } catch {
      // Keep stored path if linked folder moved or vanished.
    }

    const iconDataUrl = this.iconCache.get(rec.id);
    const details = hostError?.details ?? (desktopReport?.ok === false ? desktopReport.details : undefined);

    return {
      id: rec.id,
      displayName: rec.displayName,
      version: rec.version,
      ...(rec.description !== undefined ? { description: rec.description } : {}),
      ...(rec.author !== undefined ? { author: rec.author } : {}),
      ...(rec.homepage !== undefined ? { homepage: rec.homepage } : {}),
      ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
      permissions: rec.permissions,
      ...(rec.platforms !== undefined ? { platforms: rec.platforms } : {}),
      ...(rec.enginesSokami !== undefined ? { enginesSokami: rec.enginesSokami } : {}),
      source: rec.source,
      installDir: rec.installDir,
      realDir,
      enabled: rec.enabled,
      state,
      hasHost: rec.hasHost,
      hasDesktop: rec.hasDesktop,
      hostLoaded: mounted !== undefined,
      desktopLoaded,
      ...(mounted !== undefined ? { hostRev: mounted.rev } : {}),
      ...(bundle !== undefined ? { desktopRev: bundle.rev } : {}),
      hasNativeAddon: rec.hasNativeAddon,
      restartRequired,
      compatible: compat.compatible,
      compatibilityExempt: exempt,
      ...(compat.reason !== undefined ? { compatibilityReason: compat.reason } : {}),
      pendingBuilds: rec.pendingBuilds,
      approvedBuilds: rec.approvedBuilds,
      ...(rec.previousVersion !== undefined ? { previousVersion: rec.previousVersion } : {}),
      ...(hostError !== undefined ? { error: hostError.message } : {}),
      ...(details !== undefined ? { errorDetails: details } : {}),
      ...(desktopError !== undefined ? { desktopError } : {}),
      installedAt: rec.installedAt,
      updatedAt: rec.updatedAt,
      isBundledOfficial: rec.source.kind === "bundled",
    };
  }
}

/** Removes a directory tree quietly inside tests/cleanups. */
export function safeRmSync(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}
