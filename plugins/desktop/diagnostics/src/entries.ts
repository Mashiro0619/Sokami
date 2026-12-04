// Slot injected prop types for `@sokami/desktop-diagnostics`.

import type { ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { PanelScope } from "@sokami/desktop-panel";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { LspServerConfig, LspServerStatus } from "@sokami/host-lsp/protocol";
import type { Source } from "@sokami/store";

export interface DiagnosticsSettingsInjected {
  readonly sources: {
    readonly connection: Source<ConnectionState>;
    readonly scope: Source<PanelScope>;
    readonly enabled: Source<boolean | undefined>;
    readonly autoAfterEdit: Source<boolean | undefined>;
    readonly customCommand: Source<string | undefined>;
    readonly lspEnabled: Source<boolean | undefined>;
    readonly lspServers: Source<Record<string, LspServerConfig> | undefined>;
  };
  onSetEnabled(value: boolean): Promise<void>;
  onSetAutoAfterEdit(value: boolean): Promise<void>;
  onSetCustomCommand(value: string): Promise<void>;
  onSetLspEnabled(value: boolean): Promise<void>;
  onSetLspServers(value: Record<string, LspServerConfig>): Promise<void>;
  onFetchLspStatus(projectId: ProjectId): Promise<{ enabled: boolean; servers: readonly LspServerStatus[] }>;
  onRestartLsp(projectId: ProjectId): Promise<{ stopped: number }>;
}

export type DiagnosticsSettingsProps = SlotComponentProps<
  "settings.workbench.section",
  // biome-ignore lint/complexity/noBannedTypes: declares no child slots
  {},
  undefined,
  DiagnosticsSettingsInjected
>;
