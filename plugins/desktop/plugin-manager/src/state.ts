// Pure view state, badge styling, and filtering helpers for `@sokami/desktop-plugin-manager`.

import type { SafeModeReason } from "@sokami/host-platform/protocol";
import type {
  BundledPluginInfo,
  PluginInstallProgress,
  PluginLifecycleState,
  PluginPermission,
  PluginSourceKind,
  PluginSummary,
} from "@sokami/host-plugin-manager/protocol";
import type { PluginManagerMessageKey } from "./locales/zh-CN.ts";

export interface InstallLogEntry {
  readonly id: number;
  readonly text: string;
}

export interface ActiveInstallJob {
  readonly jobId: string;
  readonly pluginId?: string;
  readonly phase: PluginInstallProgress["phase"];
  readonly message: string;
  readonly percent?: number;
  readonly logs: readonly InstallLogEntry[];
  readonly nextLogId: number;
  readonly done: boolean;
  readonly canceled?: boolean;
  readonly error?: string;
  readonly pendingBuilds?: readonly string[];
}

export interface PluginManagerViewState {
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly safeMode: boolean;
  readonly safeModeReason?: SafeModeReason;
  readonly pluginsDir: string;
  readonly pendingRestart: boolean;
  readonly pendingRestartIds: readonly string[];
  readonly plugins: readonly PluginSummary[];
  readonly bundled: readonly BundledPluginInfo[];
  readonly jobs: Readonly<Record<string, ActiveInstallJob>>;
}

export const INITIAL_PLUGIN_VIEW_STATE: PluginManagerViewState = {
  loading: true,
  loadError: null,
  safeMode: false,
  pluginsDir: "",
  pendingRestart: false,
  pendingRestartIds: [],
  plugins: [],
  bundled: [],
  jobs: {},
};

const MAX_JOB_LOGS = 200;
const MAX_TRACKED_JOBS = 16;

/** Folds an incoming `plugin/installProgress` notification into the active job snapshot. */
export function applyInstallProgress(prev: ActiveInstallJob | null, event: PluginInstallProgress): ActiveInstallJob {
  const sameJob = prev !== null && prev.jobId === event.jobId;
  const prevLogs = sameJob ? prev.logs : [];
  let nextLogId = sameJob ? prev.nextLogId : 1;
  const nextLogs =
    event.logLine !== undefined && event.logLine !== ""
      ? [...prevLogs.slice(-(MAX_JOB_LOGS - 1)), { id: nextLogId++, text: event.logLine }]
      : prevLogs;
  return {
    jobId: event.jobId,
    ...(event.pluginId !== undefined
      ? { pluginId: event.pluginId }
      : prev?.pluginId !== undefined && sameJob
        ? { pluginId: prev.pluginId }
        : {}),
    phase: event.phase,
    message: event.message,
    ...(event.percent !== undefined
      ? { percent: event.percent }
      : prev?.percent !== undefined && sameJob
        ? { percent: prev.percent }
        : {}),
    logs: nextLogs,
    nextLogId,
    done: event.done,
    ...(event.canceled === true ? { canceled: true } : {}),
    ...(event.error !== undefined ? { error: event.error } : {}),
    ...(event.pendingBuilds !== undefined ? { pendingBuilds: event.pendingBuilds } : {}),
  };
}

/** Upserts a `plugin/installProgress` event into a bounded per-`jobId` dictionary so concurrent jobs never clobber one another. */
export function recordInstallJobProgress(
  prevJobs: Readonly<Record<string, ActiveInstallJob>>,
  event: PluginInstallProgress,
): Readonly<Record<string, ActiveInstallJob>> {
  const existing = Object.hasOwn(prevJobs, event.jobId) ? (prevJobs[event.jobId] ?? null) : null;
  const updated = applyInstallProgress(existing, event);
  const next: Record<string, ActiveInstallJob> = { ...prevJobs, [event.jobId]: updated };
  const keys = Object.keys(next);
  if (keys.length > MAX_TRACKED_JOBS) {
    const excess = keys.length - MAX_TRACKED_JOBS;
    let removed = 0;
    for (const key of keys) {
      if (removed >= excess) break;
      if (key === event.jobId) continue;
      if (next[key]?.done === true) {
        delete next[key];
        removed += 1;
      }
    }
    for (const key of keys) {
      if (removed >= excess) break;
      if (key === event.jobId || !Object.hasOwn(next, key)) continue;
      delete next[key];
      removed += 1;
    }
  }
  return next;
}

/** Filters installed plugins by multi-term case-insensitive substring matching on displayName, id, and description. */
export function filterInstalledPlugins(plugins: readonly PluginSummary[], query: string): readonly PluginSummary[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed === "") return plugins;
  const terms = trimmed.split(/\s+/);
  return plugins.filter((plugin) => {
    const haystack = [plugin.displayName, plugin.id, plugin.description ?? "", plugin.source.kind]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export type BadgeTone = "default" | "secondary" | "destructive" | "outline";

export function stateBadgeTone(state: PluginLifecycleState): BadgeTone {
  switch (state) {
    case "active":
      return "secondary";
    case "failed":
    case "incompatible":
      return "destructive";
    case "deploying":
    case "pending_builds":
    case "pending_restart":
    case "pending_uninstall":
    case "safe_mode":
    case "disabled":
      return "outline";
  }
}

export function stateLabelKey(state: PluginLifecycleState): PluginManagerMessageKey {
  return `plugin-manager.state.${state}`;
}

export function sourceLabelKey(kind: PluginSourceKind): PluginManagerMessageKey {
  return `plugin-manager.source.${kind}`;
}

export function permissionLabelKey(permission: PluginPermission): PluginManagerMessageKey {
  return `plugin-manager.perm.${permission}`;
}

export function safeModeReasonKey(reason: SafeModeReason | undefined): PluginManagerMessageKey {
  if (reason === "manual") return "plugin-manager.banner.safeMode.manual";
  if (reason === "crash_guard") return "plugin-manager.banner.safeMode.crash_guard";
  return "plugin-manager.banner.safeMode.cli";
}
