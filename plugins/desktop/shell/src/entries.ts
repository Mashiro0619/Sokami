// The props of the components `shell` registers, derived from the slot map and what each registration injects.

import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Locale } from "@sokami/desktop-i18n";
import type {
  ChangeHomeOptions,
  HomeTargetInspection,
  NativeActivityCounts,
  StageArtifactRequest,
  TrayPrefs,
  UpdateState,
} from "@sokami/desktop-native";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { ShellView } from "./types.ts";
import type { ShellViewStore } from "./view-store.ts";

/** The `id` of the sidebar container; the toggle points at it with `aria-controls`. */
export const SIDEBAR_ID = "sokami-sidebar";
/** The `id` of the sidebar toggle; focus goes there when the sidebar it was in is hidden. */
export const SIDEBAR_TOGGLE_ID = "sokami-sidebar-toggle";
/** The `id` of the right workbench panel container. */
export const ASIDE_ID = "sokami-workbench-aside";
/** The `id` of the right workbench toggle button. */
export const ASIDE_TOGGLE_ID = "sokami-aside-toggle";
/** The `id` of the bottom workbench drawer container. */
export const BOTTOM_ID = "sokami-workbench-bottom";
/** The `id` of the bottom drawer toggle button. */
export const BOTTOM_TOGGLE_ID = "sokami-bottom-toggle";

/** The slots the root component renders. */
export const ROOT_CHILDREN = {
  "shell.view": "keyed",
  "shell.overlay": "list",
  "shell.titlebar.start": "list",
  "shell.titlebar.end": "list",
} as const;

/** The slots the workbench view renders. */
export const WORKBENCH_CHILDREN = {
  "workbench.sidebar.top": "list",
  "workbench.sidebar.section": "list",
  "workbench.sidebar.bottom": "list",
  "workbench.main": "single",
  "workbench.aside": "single",
  "workbench.bottom": "single",
} as const;

export interface RootInjected {
  sources: {
    view: Source<ShellView>;
    narrow: Source<boolean>;
    connection: Source<ConnectionState>;
  };
  onRestart(): void;
  onReload(): void;
  /** Called once the workbench is on display again: gives the focus back to where it was. */
  onWorkbenchShown(): void;
  /** Stages an HTML/SVG artifact behind `sokami-artifact://` with authoritative HTTP CSP headers. */
  stageArtifact(request: StageArtifactRequest): Promise<string | null>;
  /** Releases a staged `sokami-artifact://` URL when an artifact preview unmounts or reloads. */
  releaseArtifact(url: string): Promise<boolean>;
}

export interface WorkbenchInjected {
  sources: {
    hasAside: Source<boolean>;
    hasBottom: Source<boolean>;
    bottomCommand: Source<CommandState>;
  };
  keyFromEvent(event: KeyboardEvent): string | null;
  /** Called once when a change of the sidebar width ends. */
  onSidebarResize(width: number): void;
  /** Called once when a change of the aside width ends. */
  onAsideResize(width: number): void;
  /** Called once when a change of the bottom drawer height ends. */
  onBottomResize(height: number): void;
  /** Syncs whether the right aside lacks horizontal room to dock side-by-side. */
  onAsideOverlayChange(overlay: boolean): void;
  onBottomOverlayChange(overlay: boolean): void;
  dismissSidebar(): void;
  closeAside(): void;
  closeBottom(): void;
  focusChat(): void;
}

export interface SidebarToggleInjected {
  sources: { toggle: Source<CommandState> };
  onToggle(): void;
}

export interface WorkbenchTogglesInjected {
  sources: {
    asideCommand: Source<CommandState>;
    bottomCommand: Source<CommandState>;
    asideOpen: Source<boolean>;
    bottomOpen: Source<boolean>;
    hasAside: Source<boolean>;
    hasBottom: Source<boolean>;
    asideTerminalActive: Source<boolean>;
  };
  onToggleAside(): void;
  onToggleBottom(): void;
}

/** The slots the about page renders. */
export const ABOUT_CHILDREN = {
  "about.section": "list",
} as const;

export interface AboutInjected {
  sources: {
    locale: Source<Locale>;
    trayPrefs: Source<TrayPrefs>;
    updateState: Source<UpdateState>;
  };
  appVersion: string;
  license: string;
  /** `null` while the project has no public address. */
  projectUrl: string | null;
  onSetLocale(locale: Locale): void;
  onSetTrayPrefs(patch: Partial<TrayPrefs>): Promise<TrayPrefs>;
  onNewWindow(): Promise<void>;
  onCheckUpdate(): Promise<void>;
  onDownloadUpdate(revision: number): Promise<void>;
  onCancelDownload(): Promise<void>;
  onInstallUpdate(revision: number): Promise<void>;
  onGetActivity(): Promise<NativeActivityCounts>;
  onOpenExternal(url: string): Promise<void>;
  onOpenChromiumLicenses(): Promise<void>;
  onOpenFolder(which: "root" | "data" | "logs"): void;
  onPickHomeFolder(): Promise<string | null>;
  onInspectHomeTarget(target: string): Promise<HomeTargetInspection>;
  onChangeHome(options: ChangeHomeOptions): Promise<boolean>;
  /** Rejects when the link could not be opened. */
  onOpenProject(): Promise<void>;
}

export interface UpdateBannerInjected {
  sources: {
    updateState: Source<UpdateState>;
  };
  onOpenAbout(): void;
}

export type RootProps = SlotComponentProps<"root", typeof ROOT_CHILDREN, ShellViewStore, RootInjected>;
export type WorkbenchProps = SlotComponentProps<
  "shell.view",
  typeof WORKBENCH_CHILDREN,
  ShellViewStore,
  WorkbenchInjected
>;
export type SidebarToggleProps = SlotComponentProps<
  "shell.titlebar.start",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  ShellViewStore,
  SidebarToggleInjected
>;
export type WorkbenchTogglesProps = SlotComponentProps<
  "workbench.main.actions",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  ShellViewStore,
  WorkbenchTogglesInjected
>;
export type AboutPageProps = SlotComponentProps<"settings.page", typeof ABOUT_CHILDREN, ShellViewStore, AboutInjected>;
export type UpdateBannerProps = SlotComponentProps<
  "workbench.sidebar.bottom",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  ShellViewStore,
  UpdateBannerInjected
>;
