// Public types of the desktop plugin `panel`: scopes, tabs, kinds, close guards, and `ctx.panel`.

import type { JsonObject, ProjectId, SessionId, WorktreeId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import type { ComponentType } from "react";
import type { PanelUseSource } from "./source-hook.ts";

export type { PanelUseSource };

/** Shared project, managed worktree, standalone session, or the no-project new-session surface. */
export type PanelScopeId = ProjectId | SessionId | `${ProjectId}:${WorktreeId}` | "global";

/** Resolved context of the currently active workspace scope. */
export interface PanelScope {
  readonly scopeId: PanelScopeId;
  readonly projectId: ProjectId | null;
  readonly projectPath: string | null;
  readonly projectName: string | null;
  /** Effective working directory (`session.worktree.path` -> `project.path` -> standalone scratch workspace). */
  readonly workspacePath: string | null;
  /** Currently focused session ID when viewing a session, or `null` on a new-session draft. */
  readonly sessionId: SessionId | null;
}

/** Allowed Lucide icon names for panel tabs and launchers. */
export type PanelIconName =
  | "AlertTriangle"
  | "AppWindow"
  | "Bot"
  | "FileCode2"
  | "FileText"
  | "FolderTree"
  | "GitBranch"
  | "GitCompareArrows"
  | "Globe"
  | "Layers"
  | "PanelRight"
  | "SquareTerminal"
  | "Users";

/** One tab inside a project scope group. */
export interface PanelTab {
  readonly kind: string;
  readonly key: string;
  readonly params: JsonObject;
  /** Optional runtime title override (takes precedence over `kind.title(params)`). */
  readonly title?: string;
  /** True when the tab has unsaved edits. */
  readonly dirty?: boolean;
  /** Optional numeric badge (e.g. changed file count or problem count). */
  readonly badge?: number;
}

/** Mutable runtime display metadata for an open tab. */
export interface PanelTabPatch {
  readonly title?: string;
  readonly dirty?: boolean;
  readonly badge?: number;
  readonly params?: JsonObject;
}

/** Props passed by `PanelShell` to every registered tab component. */
export interface PanelTabComponentProps {
  readonly tab: PanelTab;
  readonly scope: PanelScope;
  readonly active: boolean;
  /** Reactive per-locale translator from `slots` (updates reference on locale switches so `React.memo` children re-render). */
  readonly t: Translate;
  readonly close: () => void;
  readonly updateTab: (patch: PanelTabPatch) => void;
  readonly useSource: PanelUseSource;
}

/** Optional quick-launch button registered on the panel header and empty state. */
export interface PanelLauncherDefinition {
  readonly id: string;
  readonly order: number;
  /** Returns localized label for the launcher button. */
  label(): string;
  /** Stable tab key used when clicking the launcher. */
  readonly defaultKey: string;
  /** Builds initial params for the active scope. */
  defaultParams(scope: PanelScope): JsonObject;
  /** When false, the launcher is disabled in the current scope (e.g. no active project). */
  enabled?(scope: PanelScope): boolean;
}

/** Definition of one registered tab kind (optionally carrying typed per-instance `deps` injected into `component`). */
export type PanelKindDefinition<TDeps = undefined> = {
  readonly kind: string;
  readonly icon: PanelIconName;
  title(params: JsonObject): string;
  readonly component: ComponentType<PanelTabComponentProps & { readonly deps: TDeps }>;
  readonly launcher?: PanelLauncherDefinition;
} & ([TDeps] extends [undefined] ? { readonly deps?: undefined } : { readonly deps: TDeps });

/** Type-erased kind entry stored in `kindsSource` and rendered by `PanelShell`. */
export type StoredPanelKindDefinition = {
  readonly kind: string;
  readonly icon: PanelIconName;
  title(params: JsonObject): string;
  readonly component: ComponentType<PanelTabComponentProps & { readonly deps: unknown }>;
  readonly deps?: unknown;
  readonly launcher?: PanelLauncherDefinition;
};

/** Return `false` to prevent closing a tab (e.g. unsaved file or active terminal confirmation). */
export type PanelBeforeCloseGuard = (tab: PanelTab, scopeId: PanelScopeId) => boolean | Promise<boolean>;

/** Options for opening or focusing a tab. */
export interface OpenPanelTabOptions {
  readonly kind: string;
  readonly key: string;
  readonly params?: JsonObject;
  readonly title?: string;
  readonly scopeId?: PanelScopeId;
  /** Opens the right workbench aside automatically (default `true`). */
  readonly reveal?: boolean;
}

/** `ctx.panel`: per-project workbench tab manager. */
export interface PanelService {
  scopeIdFor(projectId: ProjectId | null, sessionId?: SessionId | null): PanelScopeId;
  registerKind<TDeps = undefined>(definition: PanelKindDefinition<TDeps>): () => void;
  registerBeforeClose(kind: string, guard: PanelBeforeCloseGuard): () => void;
  open(options: OpenPanelTabOptions): void;
  close(kind: string, key: string, scopeId?: PanelScopeId): Promise<boolean>;
  activate(kind: string, key: string, scopeId?: PanelScopeId): void;
  updateTab(kind: string, key: string, patch: PanelTabPatch, scopeId?: PanelScopeId): void;
  /** Opens a project folder or file (optionally at `line`/`col`) using the user's preferred external IDE. */
  openInPreferredIde(path: string, line?: number, col?: number): void;
  readonly scopeSource: Source<PanelScope>;
  readonly activeTabSource: Source<PanelTab | null>;
}
