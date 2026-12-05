// Settings section contributed to `settings.workbench.section` for default shell and dock position.

import type { TerminalDock } from "@sokami/desktop-shell";
import type { TerminalShellPreference } from "@sokami/host-terminals/protocol";
import type { ShellPreference } from "@sokami/host-tool-shell/protocol";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { TerminalSettingsProps } from "../entries.ts";

const SHELL_OPTIONS: readonly TerminalShellPreference[] = ["auto", "pwsh", "powershell", "cmd", "git-bash", "wsl"];
const AGENT_SHELL_OPTIONS: readonly ShellPreference[] = ["auto", "pwsh", "powershell", "git-bash", "wsl"];
const AUTO_BG_MS_OPTIONS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

export function TerminalSettingsSection({
  t,
  useConnection,
  useDefaultShell,
  useAvailableShells,
  useAgentShell,
  useAutoBackgroundMs,
  useLoadProfile,
  useTerminalDock,
  onSetDefaultShell,
  onSetAgentShell,
  onSetAutoBackgroundMs,
  onSetLoadProfile,
  onSetTerminalDock,
}: TerminalSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const defaultShell = useDefaultShell() ?? "auto";
  const availableShells = useAvailableShells();
  const installedKinds = new Set<string>(availableShells.map((s) => s.kind));
  const agentShell = useAgentShell() ?? "auto";
  const autoBackgroundMs = useAutoBackgroundMs() ?? 30_000;
  const loadProfile = useLoadProfile() ?? false;
  const dock = useTerminalDock();
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const isShellInstalled = (pref: TerminalShellPreference | ShellPreference): boolean => {
    if (pref === "auto" || availableShells.length === 0) return true;
    return installedKinds.has(pref);
  };

  const shellLabel = (pref: TerminalShellPreference | ShellPreference): string => {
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

  const save = (key: string, work: Promise<void>): void => {
    setSavingKey(key);
    work
      .then(
        () => setErrorKey((prev) => (prev === key ? null : prev)),
        () => setErrorKey(key),
      )
      .finally(() => setSavingKey((prev) => (prev === key ? null : prev)));
  };

  const handleShellChange = (next: string | null): void => {
    if (next === null || !SHELL_OPTIONS.includes(next as TerminalShellPreference)) return;
    if (next === defaultShell || savingKey === "term") return;
    save("term", onSetDefaultShell(next as TerminalShellPreference));
  };

  const handleAgentShellChange = (next: string | null): void => {
    if (next === null || !AGENT_SHELL_OPTIONS.includes(next as ShellPreference)) return;
    if (next === agentShell || savingKey === "agent") return;
    save("agent", onSetAgentShell(next as ShellPreference));
  };

  const handleAutoBgChange = (next: string | null): void => {
    if (next === null || savingKey === "autobg") return;
    const ms = Number(next);
    if (!Number.isFinite(ms) || ms === autoBackgroundMs) return;
    save("autobg", onSetAutoBackgroundMs(ms));
  };

  const handleDockChange = (next: string | null): void => {
    if (next !== "bottom" && next !== "aside") return;
    onSetTerminalDock(next as TerminalDock);
  };

  const timeoutOptions = AUTO_BG_MS_OPTIONS.includes(autoBackgroundMs)
    ? AUTO_BG_MS_OPTIONS
    : [...AUTO_BG_MS_OPTIONS, autoBackgroundMs].sort((a, b) => a - b);

  return (
    <SettingGroup title={t("terminal.settings.group")}>
      <SettingRow
        title={t("terminal.settings.defaultShell")}
        description={t("terminal.settings.defaultShellDesc")}
        below={errorKey === "term" ? <RowError>{t("terminal.settings.saveFailed")}</RowError> : undefined}
      >
        <Select value={defaultShell} disabled={!connected || savingKey === "term"} onValueChange={handleShellChange}>
          <SelectTrigger className="w-64 max-w-full" aria-label={t("terminal.settings.defaultShell")}>
            <SelectValue className="truncate">{shellLabel(defaultShell)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {SHELL_OPTIONS.map((pref) => {
              const available = isShellInstalled(pref);
              return (
                <SelectItem key={pref} value={pref} disabled={!available && pref !== defaultShell}>
                  {available ? shellLabel(pref) : `${shellLabel(pref)}${t("terminal.settings.shellUnavailableSuffix")}`}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow
        title={t("terminal.settings.agentShell")}
        description={t("terminal.settings.agentShellDesc")}
        below={errorKey === "agent" ? <RowError>{t("terminal.settings.saveFailed")}</RowError> : undefined}
      >
        <Select
          value={agentShell}
          disabled={!connected || savingKey === "agent"}
          onValueChange={handleAgentShellChange}
        >
          <SelectTrigger className="w-64 max-w-full" aria-label={t("terminal.settings.agentShell")}>
            <SelectValue className="truncate">{shellLabel(agentShell)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {AGENT_SHELL_OPTIONS.map((pref) => {
              const available = isShellInstalled(pref);
              return (
                <SelectItem key={pref} value={pref} disabled={!available && pref !== agentShell}>
                  {available ? shellLabel(pref) : `${shellLabel(pref)}${t("terminal.settings.shellUnavailableSuffix")}`}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow
        title={t("terminal.settings.autoBgTimeout")}
        description={t("terminal.settings.autoBgTimeoutDesc")}
        below={errorKey === "autobg" ? <RowError>{t("terminal.settings.saveFailed")}</RowError> : undefined}
      >
        <Select
          value={String(autoBackgroundMs)}
          disabled={!connected || savingKey === "autobg"}
          onValueChange={handleAutoBgChange}
        >
          <SelectTrigger className="w-40" aria-label={t("terminal.settings.autoBgTimeout")}>
            <SelectValue>
              {t("terminal.settings.autoBgSeconds", { seconds: Math.round(autoBackgroundMs / 1000) })}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {timeoutOptions.map((ms) => (
              <SelectItem key={ms} value={String(ms)}>
                {t("terminal.settings.autoBgSeconds", { seconds: Math.round(ms / 1000) })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow
        title={t("terminal.settings.loadProfile")}
        description={t("terminal.settings.loadProfileDesc")}
        below={errorKey === "profile" ? <RowError>{t("terminal.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          aria-label={t("terminal.settings.loadProfile")}
          checked={loadProfile}
          disabled={!connected || savingKey === "profile"}
          onCheckedChange={(checked) => save("profile", onSetLoadProfile(checked === true))}
        />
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
