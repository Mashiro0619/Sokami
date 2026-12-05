// Slot prop definitions for `@sokami/desktop-terminal`.

import type { BackgroundJobId } from "@sokami/contracts";
// Type only: brings in `composer.notice`, `workbench.bottom`, and `settings.workbench.section`.
import type {} from "@sokami/desktop-composer";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { PanelScope } from "@sokami/desktop-panel";
import type { TerminalDock } from "@sokami/desktop-shell";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { AvailableTerminalShell, TerminalShellPreference } from "@sokami/host-terminals/protocol";
import type { ShellPreference } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import type { TerminalWorkspaceDeps } from "./components/terminal-workspace.tsx";
import type { TerminalStore, TerminalViewState } from "./store.ts";

export interface BottomTerminalInjected {
  sources: {
    bottomOpen: Source<boolean>;
    state: Source<TerminalViewState>;
    scope: Source<PanelScope>;
    connection: Source<ConnectionState>;
    terminalDock: Source<TerminalDock>;
  };
  deps: TerminalWorkspaceDeps;
}

export type BottomTerminalProps = SlotComponentProps<
  "workbench.bottom",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means no child slots declared.
  {},
  undefined,
  BottomTerminalInjected
>;

export interface TerminalSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    defaultShell: Source<TerminalShellPreference | undefined>;
    availableShells: Source<readonly AvailableTerminalShell[]>;
    agentShell: Source<ShellPreference | undefined>;
    autoBackgroundMs: Source<number | undefined>;
    loadProfile: Source<boolean | undefined>;
    terminalDock: Source<TerminalDock>;
  };
  onSetDefaultShell(shell: TerminalShellPreference): Promise<void>;
  onSetAgentShell(shell: ShellPreference): Promise<void>;
  onSetAutoBackgroundMs(ms: number): Promise<void>;
  onSetLoadProfile(load: boolean): Promise<void>;
  onSetTerminalDock(dock: TerminalDock): void;
}

export type TerminalSettingsProps = SlotComponentProps<
  "settings.workbench.section",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means no child slots declared.
  {},
  undefined,
  TerminalSettingsInjected
>;

export interface BackgroundJobsBarInjected {
  sources: {
    connection: Source<ConnectionState>;
    scope: Source<PanelScope>;
  };
  formatDuration(ms: number): string;
  onInspectJob(jobId: BackgroundJobId): void;
  onKillJob(jobId: BackgroundJobId): Promise<void>;
}

export type BackgroundJobsBarProps = SlotComponentProps<
  "composer.notice",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means no child slots declared.
  {},
  TerminalStore,
  BackgroundJobsBarInjected
>;
