// Protocol types and RPC/notification declarations for `@sokami/host-plugin-manager`.
// Types and constants only so desktop plugins may `import type` this module directly.

import type { SafeModeReason } from "@sokami/host-platform/protocol";

/** Controlled capability tags optionally declared in `package.json` `sokami.permissions` for UI display & review. */
export const PLUGIN_PERMISSIONS = [
  "filesystem",
  "shell",
  "network",
  "credentials",
  "sessions",
  "tools",
  "storage",
  "ui",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

/** How an external plugin was added to `<root>/plugins/`. */
export type PluginSourceKind = "local" | "link" | "archive" | "git" | "bundled";

/** Exact provenance recorded in `registry.json`. */
export type PluginSource =
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "link"; readonly path: string }
  | { readonly kind: "archive"; readonly path: string; readonly sha256?: string }
  | {
      readonly kind: "git";
      readonly url: string;
      readonly ref?: string;
      readonly commit: string;
      readonly subdir?: string;
    }
  | { readonly kind: "bundled"; readonly bundledId: string };

/** Input specifier accepted by `plugin/inspect` and `plugin/install`. */
export type PluginInstallSource =
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "link"; readonly path: string }
  | { readonly kind: "archive"; readonly path: string; readonly expectedSha256?: string }
  | { readonly kind: "git"; readonly url: string; readonly ref?: string; readonly subdir?: string }
  | { readonly kind: "bundled"; readonly bundledId: string };

/** Effective lifecycle state of an installed external plugin. */
export type PluginLifecycleState =
  | "active"
  | "deploying"
  | "disabled"
  | "safe_mode"
  | "failed"
  | "incompatible"
  | "pending_builds"
  | "pending_restart"
  | "pending_uninstall";

/** Compiled desktop bundle served over `sokami://app/plugins/<id>/rev-<N>/...`. */
export interface PluginDesktopBundle {
  readonly deployment: number;
  readonly id: string;
  readonly displayName: string;
  readonly rev: number;
  readonly entryUrl: string;
  readonly cssUrl?: string;
  readonly hash: string;
}

/** One entry returned by `plugin/list` and mutation RPCs. */
export interface PluginSummary {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly iconDataUrl?: string;
  readonly permissions: readonly PluginPermission[];
  readonly platforms?: readonly string[];
  readonly enginesSokami?: string;
  readonly source: PluginSource;
  readonly installDir: string;
  readonly realDir: string;
  readonly enabled: boolean;
  readonly state: PluginLifecycleState;
  readonly hasHost: boolean;
  readonly hasDesktop: boolean;
  readonly hostLoaded: boolean;
  readonly desktopLoaded: boolean;
  readonly desktopDeployment?: number;
  readonly desktopConfirmed: number;
  readonly desktopWindows: number;
  readonly pendingDeployment?: { readonly deployment: number; readonly confirmed: number; readonly windows: number };
  readonly hostRev?: number;
  readonly desktopRev?: number;
  readonly hasNativeAddon: boolean;
  readonly restartRequired: boolean;
  readonly compatible: boolean;
  readonly compatibilityExempt: boolean;
  readonly compatibilityReason?: string;
  readonly pendingBuilds: readonly string[];
  readonly approvedBuilds: readonly string[];
  readonly previousVersion?: string;
  readonly error?: string;
  readonly errorDetails?: string;
  readonly desktopError?: string;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly isBundledOfficial: boolean;
}

/** One official bundled external plugin discovered under `extensions/`. */
export interface BundledPluginInfo {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly permissions: readonly PluginPermission[];
  readonly iconDataUrl?: string;
  readonly installed: boolean;
  readonly installedVersion?: string;
  readonly updateAvailable: boolean;
}

/** Pre-install inspection report shown in the confirmation dialog before installing or updating. */
export interface PluginInspectResult {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly iconDataUrl?: string;
  readonly permissions: readonly PluginPermission[];
  readonly addedPermissions: readonly PluginPermission[];
  readonly platforms?: readonly string[];
  readonly enginesSokami?: string;
  readonly compatible: boolean;
  readonly compatibilityReason?: string;
  readonly hasHost: boolean;
  readonly hasDesktop: boolean;
  readonly hasDependencies: boolean;
  readonly hasBundledBinaries: boolean;
  readonly bundledBinaries: readonly string[];
  readonly alreadyInstalled: boolean;
  readonly installedVersion?: string;
  readonly isUpgrade: boolean;
  readonly sourceKind: PluginSourceKind;
  readonly resolvedCommit?: string;
  readonly warnings: readonly string[];
}

export type PluginInstallPhase =
  | "preparing"
  | "fetching"
  | "extracting"
  | "validating"
  | "installing_deps"
  | "compiling"
  | "activating"
  | "pending_builds"
  | "completed"
  | "failed"
  | "canceled";

/** Streamed progress notification during install, update, or `approveBuilds`. */
export interface PluginInstallProgress {
  readonly jobId: string;
  readonly pluginId?: string;
  readonly phase: PluginInstallPhase;
  readonly message: string;
  readonly percent?: number;
  readonly logLine?: string;
  readonly done: boolean;
  readonly canceled?: boolean;
  readonly error?: string;
  readonly pendingBuilds?: readonly string[];
}

/** Notification emitted whenever plugin registry or runtime state changes. */
export interface PluginChangedPayload {
  readonly reason:
    | "boot"
    | "installed"
    | "updated"
    | "reverted"
    | "reloaded"
    | "enabled"
    | "disabled"
    | "uninstalled"
    | "uninstall_canceled"
    | "compatibility"
    | "builds"
    | "desktop_reported"
    | "scaffolded";
  readonly pluginId?: string;
  readonly pendingRestart: boolean;
}

export interface DesktopMountReport {
  readonly id: string;
  readonly rev: number;
  readonly deployment: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly details?: string;
}

/** Instruction telling desktop renderers to hot-load, hot-swap, or unload external desktop plugin bundles. */
export type PluginDesktopSyncPayload =
  | { readonly action: "sync_all"; readonly safeMode: boolean; readonly bundles: readonly PluginDesktopBundle[] }
  | { readonly action: "load"; readonly bundle: PluginDesktopBundle }
  | { readonly action: "unload"; readonly pluginId: string; readonly deployment: number; readonly rev: number };

/** Error codes thrown by `@sokami/host-plugin-manager`. */
export const PluginErrorCode = {
  notFound: "plugin.not_found",
  alreadyExists: "plugin.already_exists",
  invalidManifest: "plugin.invalid_manifest",
  invalidSource: "plugin.invalid_source",
  invalidArchive: "plugin.invalid_archive",
  unsafeBinary: "plugin.unsafe_binary",
  reservedId: "plugin.reserved_id",
  incompatible: "plugin.incompatible",
  compileFailed: "plugin.compile_failed",
  loadFailed: "plugin.load_failed",
  busy: "plugin.busy",
  canceled: "plugin.canceled",
  depInstallFailed: "plugin.dep_install_failed",
  gitFailed: "plugin.git_failed",
  staleApproval: "plugin.stale_approval",
  invalidBuildApproval: "plugin.invalid_build_approval",
  noPreviousVersion: "plugin.no_previous_version",
  safeMode: "plugin.safe_mode",
  toolUnavailable: "plugin.tool_unavailable",
} as const;

export type PluginErrorCode = (typeof PluginErrorCode)[keyof typeof PluginErrorCode];

export type PluginScaffoldTarget = "host" | "desktop" | "both";
export type PluginScaffoldTemplate = "basic" | "tool" | "panel";

declare module "@sokami/contracts" {
  interface Methods {
    "plugin/list": {
      params: Record<string, never>;
      result: {
        readonly safeMode: boolean;
        readonly safeModeReason?: SafeModeReason;
        readonly pluginsDir: string;
        readonly pendingRestart: boolean;
        readonly pendingRestartIds: readonly string[];
        readonly plugins: readonly PluginSummary[];
        readonly bundled: readonly BundledPluginInfo[];
      };
    };
    "plugin/desktopManifest": {
      params: Record<string, never>;
      result: {
        readonly safeMode: boolean;
        readonly bundles: readonly PluginDesktopBundle[];
      };
    };
    "plugin/inspect": {
      params: { readonly source: PluginInstallSource };
      result: PluginInspectResult;
    };
    "plugin/install": {
      params: {
        readonly source: PluginInstallSource;
        readonly enabled?: boolean;
        readonly acceptRisk?: boolean;
        readonly allowBuilds?: readonly string[];
        readonly overwrite?: boolean;
        readonly jobId?: string;
      };
      result: {
        readonly jobId: string;
        readonly plugin: PluginSummary;
        readonly restartRequired: boolean;
        readonly pendingBuilds: readonly string[];
      };
    };
    "plugin/cancelInstall": {
      params: { readonly jobId: string };
      result: { readonly canceled: boolean };
    };
    "plugin/reload": {
      params: { readonly id: string; readonly precheckOnly?: boolean };
      result: {
        readonly plugin: PluginSummary;
        readonly restartRequired: boolean;
        readonly hostReloaded: boolean;
        readonly desktopRev?: number;
      };
    };
    "plugin/setEnabled": {
      params: { readonly id: string; readonly enabled: boolean };
      result: { readonly plugin: PluginSummary; readonly restartRequired: boolean };
    };
    "plugin/checkUpdate": {
      params: { readonly id: string };
      result: {
        readonly pluginId: string;
        readonly hasUpdate: boolean;
        readonly currentVersion: string;
        readonly latestVersion?: string;
        readonly latestCommit?: string;
        readonly addedPermissions: readonly PluginPermission[];
        readonly notes?: string;
      };
    };
    "plugin/update": {
      params: {
        readonly id: string;
        readonly acceptRisk?: boolean;
        readonly allowBuilds?: readonly string[];
        readonly jobId?: string;
      };
      result: {
        readonly jobId: string;
        readonly plugin: PluginSummary;
        readonly restartRequired: boolean;
        readonly pendingBuilds: readonly string[];
      };
    };
    "plugin/revert": {
      params: { readonly id: string };
      result: { readonly plugin: PluginSummary; readonly restartRequired: boolean };
    };
    "plugin/uninstall": {
      params: { readonly id: string; readonly deleteData?: boolean };
      result: {
        readonly pluginId: string;
        readonly deletedData: boolean;
        readonly deferred: boolean;
        readonly restartRequired: boolean;
      };
    };
    "plugin/cancelUninstall": {
      params: { readonly id: string };
      result: { readonly plugin: PluginSummary };
    };
    "plugin/setCompatibilityExemption": {
      params: { readonly id: string; readonly exempt: boolean; readonly acceptRisk?: boolean };
      result: { readonly plugin: PluginSummary };
    };
    "plugin/approveBuilds": {
      params: {
        readonly id: string;
        readonly packages: readonly string[];
        readonly jobId?: string;
      };
      result: {
        readonly jobId: string;
        readonly plugin: PluginSummary;
        readonly restartRequired: boolean;
        readonly pendingBuilds: readonly string[];
      };
    };
    "plugin/scaffold": {
      params: {
        readonly id: string;
        readonly displayName: string;
        readonly description?: string;
        readonly target?: PluginScaffoldTarget;
        readonly template?: PluginScaffoldTemplate;
        readonly directory?: string;
        readonly linkAndLoad?: boolean;
      };
      result: {
        readonly id: string;
        readonly dir: string;
        readonly files: readonly string[];
        readonly plugin?: PluginSummary;
      };
    };
    "plugin/installBundled": {
      params: { readonly bundledId: string; readonly enabled?: boolean; readonly acceptRisk?: boolean };
      result: { readonly plugin: PluginSummary; readonly restartRequired: boolean };
    };
    "plugin/syncTypes": {
      params: Record<string, never>;
      result: { readonly dir: string; readonly files: readonly string[] };
    };
    "plugin/reportDesktop": {
      params: DesktopMountReport;
      result: { readonly ok: true };
    };
  }

  interface Notifications {
    "plugin/changed": PluginChangedPayload;
    "plugin/installProgress": PluginInstallProgress;
    "plugin/desktopSync": PluginDesktopSyncPayload;
  }
}
