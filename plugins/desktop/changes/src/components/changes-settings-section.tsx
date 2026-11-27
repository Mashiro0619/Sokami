// Settings section contributed to `settings.workbench.section` for default diff layout and auto-open preference.

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { ChangesSettingsProps } from "../entries.ts";
import type { DiffModeSetting } from "../settings.ts";

export function ChangesSettingsSection({
  t,
  useConnection,
  useDiffMode,
  useAutoOpen,
  onSetDiffMode,
  onSetAutoOpen,
}: ChangesSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const diffMode = useDiffMode() ?? "unified";
  const autoOpen = useAutoOpen() ?? false;
  const [savingMode, setSavingMode] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [modeError, setModeError] = useState(false);
  const [autoError, setAutoError] = useState(false);

  const modeLabel = diffMode === "split" ? t("changes.settings.diffModeSplit") : t("changes.settings.diffModeUnified");

  const handleModeChange = (next: string | null): void => {
    if (next !== "unified" && next !== "split") return;
    if (next === diffMode || savingMode) return;
    setSavingMode(true);
    onSetDiffMode(next as DiffModeSetting)
      .then(
        () => setModeError(false),
        () => setModeError(true),
      )
      .finally(() => setSavingMode(false));
  };

  const handleAutoOpenChange = (checked: boolean): void => {
    if (savingAuto) return;
    setSavingAuto(true);
    onSetAutoOpen(checked)
      .then(
        () => setAutoError(false),
        () => setAutoError(true),
      )
      .finally(() => setSavingAuto(false));
  };

  return (
    <SettingGroup title={t("changes.settings.group")}>
      <SettingRow
        title={t("changes.settings.diffMode")}
        description={t("changes.settings.diffModeDesc")}
        below={modeError ? <RowError>{t("changes.settings.saveFailed")}</RowError> : undefined}
      >
        <Select value={diffMode} disabled={!connected || savingMode} onValueChange={handleModeChange}>
          <SelectTrigger className="w-40" aria-label={t("changes.settings.diffMode")}>
            <SelectValue>{modeLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="unified">{t("changes.settings.diffModeUnified")}</SelectItem>
            <SelectItem value="split">{t("changes.settings.diffModeSplit")}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow
        title={t("changes.settings.autoOpen")}
        description={t("changes.settings.autoOpenDesc")}
        below={autoError ? <RowError>{t("changes.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          aria-label={t("changes.settings.autoOpen")}
          checked={autoOpen}
          disabled={!connected || savingAuto}
          onCheckedChange={handleAutoOpenChange}
        />
      </SettingRow>
    </SettingGroup>
  );
}
