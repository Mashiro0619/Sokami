// Settings section contributed to `settings.workbench.section` for default shell and dock position.

import type { TerminalDock } from "@sokami/desktop-shell";
import type { TerminalShellPreference } from "@sokami/host-terminals/protocol";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { TerminalSettingsProps } from "../entries.ts";

const SHELL_OPTIONS: readonly TerminalShellPreference[] = ["auto", "pwsh", "powershell", "cmd", "git-bash", "wsl"];

export function TerminalSettingsSection({
  t,
  useConnection,
  useDefaultShell,
  useTerminalDock,
  onSetDefaultShell,
  onSetTerminalDock,
}: TerminalSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const defaultShell = useDefaultShell() ?? "auto";
  const dock = useTerminalDock();
  const [savingShell, setSavingShell] = useState(false);
  const [shellError, setShellError] = useState(false);

  const shellLabel = (pref: TerminalShellPreference): string => {
    switch (pref) {
      case "auto":
        return t("terminal.settings.shellAuto");
      case "pwsh":
        return t("terminal.settings.shellPwsh");
      case "powershell":
        return t("terminal.settings.shellPowershell");
      case "cmd":
        return t("terminal.settings.shellCmd");
      case "git-bash":
        return t("terminal.settings.shellGitBash");
      case "wsl":
        return t("terminal.settings.shellWsl");
    }
  };

  const dockLabel = dock === "aside" ? t("terminal.settings.dockAside") : t("terminal.settings.dockBottom");

  const handleShellChange = (next: string | null): void => {
    if (next === null || !SHELL_OPTIONS.includes(next as TerminalShellPreference)) return;
    if (next === defaultShell || savingShell) return;
    setSavingShell(true);
    onSetDefaultShell(next as TerminalShellPreference)
      .then(
        () => setShellError(false),
        () => setShellError(true),
      )
      .finally(() => setSavingShell(false));
  };

  const handleDockChange = (next: string | null): void => {
    if (next !== "bottom" && next !== "aside") return;
    onSetTerminalDock(next as TerminalDock);
  };

  return (
    <SettingGroup title={t("terminal.settings.group")}>
      <SettingRow
        title={t("terminal.settings.defaultShell")}
        description={t("terminal.settings.defaultShellDesc")}
        below={shellError ? <RowError>{t("terminal.settings.saveFailed")}</RowError> : undefined}
      >
        <Select value={defaultShell} disabled={!connected || savingShell} onValueChange={handleShellChange}>
          <SelectTrigger className="w-56" aria-label={t("terminal.settings.defaultShell")}>
            <SelectValue>{shellLabel(defaultShell)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {SHELL_OPTIONS.map((pref) => (
              <SelectItem key={pref} value={pref}>
                {shellLabel(pref)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow title={t("terminal.settings.dockPosition")} description={t("terminal.settings.dockPositionDesc")}>
        <Select value={dock} onValueChange={handleDockChange}>
          <SelectTrigger className="w-40" aria-label={t("terminal.settings.dockPosition")}>
            <SelectValue>{dockLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="bottom">{t("terminal.settings.dockBottom")}</SelectItem>
            <SelectItem value="aside">{t("terminal.settings.dockAside")}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
    </SettingGroup>
  );
}
