// Slot injected prop types for `@sokami/desktop-diagnostics`.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";

export interface DiagnosticsSettingsInjected {
  readonly sources: {
    readonly connection: Source<ConnectionState>;
    readonly enabled: Source<boolean | undefined>;
    readonly autoAfterEdit: Source<boolean | undefined>;
    readonly customCommand: Source<string | undefined>;
    readonly lspEnabled: Source<boolean | undefined>;
  };
  onSetEnabled(value: boolean): Promise<void>;
  onSetAutoAfterEdit(value: boolean): Promise<void>;
  onSetCustomCommand(value: string): Promise<void>;
  onSetLspEnabled(value: boolean): Promise<void>;
}

export type DiagnosticsSettingsProps = SlotComponentProps<
  "settings.workbench.section",
  // biome-ignore lint/complexity/noBannedTypes: declares no child slots
  {},
  undefined,
  DiagnosticsSettingsInjected
>;
