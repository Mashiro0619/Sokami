// Slot props for the components registered by `@sokami/desktop-panel`.

import type { SessionId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { ExternalIde } from "@sokami/desktop-native";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { OverviewSnapshot } from "./overview-data.ts";
import type { WORKBENCH_SETTINGS_CHILDREN } from "./slots.ts";
import type { PanelScope, PanelTab, PanelTabPatch, StoredPanelKindDefinition } from "./types.ts";

// biome-ignore lint/complexity/noBannedTypes: `{}` means the component declares no child slots.
type NoChildren = {};

export interface PanelShellInjected {
  sources: {
    asideOpen: Source<boolean>;
    addProject: Source<CommandState>;
    scope: Source<PanelScope>;
    tabs: Source<readonly PanelTab[]>;
    activeTab: Source<PanelTab | null>;
    kinds: Source<readonly StoredPanelKindDefinition[]>;
  };
  onActivate(kind: string, key: string): void;
  onFocusTab(kind: string, key: string): void;
  onNewTab(): void;
  onCloseTab(kind: string, key: string): void;
  onUpdateTab(kind: string, key: string, patch: PanelTabPatch): void;
  onLaunch(kind: StoredPanelKindDefinition, scope: PanelScope): void;
  onOpenPreferredIde(projectPath: string): void;
  onChooseProject(scope: PanelScope): void;
}

export interface OpenInIdeInjected {
  sources: {
    scope: Source<PanelScope>;
    ides: Source<readonly ExternalIde[]>;
    detecting: Source<boolean>;
    preferredIde: Source<string | undefined>;
    customCommand: Source<string | undefined>;
  };
  onOpenProject(projectPath: string, ideId?: string): void;
  onRevealFolder(projectPath: string): void;
  onSaveAsProject(workspacePath: string): void;
  onRefreshIdes(): void;
  onOpenWorkbenchSettings(): void;
}

export interface WorkbenchSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    ides: Source<readonly ExternalIde[]>;
    detecting: Source<boolean>;
    preferredIde: Source<string | undefined>;
    customCommand: Source<string | undefined>;
  };
  onSelectPreferredIde(ideId: string): Promise<void>;
  onSaveCustomCommand(command: string): Promise<void>;
  onRefreshIdes(): void;
}

export interface OverviewCardInjected {
  sources: {
    scope: Source<PanelScope>;
    kinds: Source<readonly StoredPanelKindDefinition[]>;
    overview: Source<OverviewSnapshot>;
  };
  onOpenChange(open: boolean): void;
  onLaunch(kind: StoredPanelKindDefinition, scope: PanelScope): void;
  onOpenSession(sessionId: SessionId): void;
  onOpenSettingsPage(page: string): void;
}

export type PanelShellProps = SlotComponentProps<"workbench.aside", NoChildren, undefined, PanelShellInjected>;

export type OpenInIdeButtonProps = SlotComponentProps<
  "workbench.main.actions",
  NoChildren,
  undefined,
  OpenInIdeInjected
>;

export type OverviewCardProps = SlotComponentProps<
  "workbench.main.actions",
  NoChildren,
  undefined,
  OverviewCardInjected
>;

export type WorkbenchSettingsPageProps = SlotComponentProps<
  "settings.page",
  typeof WORKBENCH_SETTINGS_CHILDREN,
  undefined,
  WorkbenchSettingsInjected
>;
