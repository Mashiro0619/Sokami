// Settings section contributed to `settings.workbench.section` for code diagnostics and optional Tier 2 LSP.

import { Button } from "@sokami/ui-desktop/components/button";
import { Input } from "@sokami/ui-desktop/components/input";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useEffect, useState } from "react";
import type { DiagnosticsSettingsProps } from "../entries.ts";

export function DiagnosticsSettingsSection({
  t,
  useConnection,
  useEnabled,
  useAutoAfterEdit,
  useCustomCommand,
  useLspEnabled,
  onSetEnabled,
  onSetAutoAfterEdit,
  onSetCustomCommand,
  onSetLspEnabled,
}: DiagnosticsSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const enabled = useEnabled() ?? true;
  const autoAfterEdit = useAutoAfterEdit() ?? true;
  const customCommand = useCustomCommand() ?? "";
  const lspEnabled = useLspEnabled() ?? false;

  const [cmdDraft, setCmdDraft] = useState(customCommand);
  const [saving, setSaving] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [savedCmd, setSavedCmd] = useState(false);

  useEffect(() => {
    setCmdDraft(customCommand);
  }, [customCommand]);

  const runSave = (key: string, promise: Promise<void>, onSuccess?: () => void): void => {
    setSaving(key);
    promise
      .then(
        () => {
          setErrorKey(null);
          onSuccess?.();
        },
        () => setErrorKey(key),
      )
      .finally(() => setSaving(null));
  };

  return (
    <SettingGroup title={t("diagnostics.settings.group")}>
      <SettingRow
        title={t("diagnostics.settings.enabled")}
        description={t("diagnostics.settings.enabledDesc")}
        below={errorKey === "enabled" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={enabled}
          disabled={!connected || saving === "enabled"}
          aria-label={t("diagnostics.settings.enabled")}
          onCheckedChange={(checked) => runSave("enabled", onSetEnabled(checked === true))}
        />
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.autoAfterEdit")}
        description={t("diagnostics.settings.autoAfterEditDesc")}
        below={errorKey === "auto" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={autoAfterEdit}
          disabled={!connected || !enabled || saving === "auto"}
          aria-label={t("diagnostics.settings.autoAfterEdit")}
          onCheckedChange={(checked) => runSave("auto", onSetAutoAfterEdit(checked === true))}
        />
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.customCommand")}
        description={t("diagnostics.settings.customCommandDesc")}
        below={errorKey === "custom" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <div className="flex w-72 items-center gap-1.5">
          <Input
            value={cmdDraft}
            disabled={!connected || saving === "custom"}
            placeholder={t("diagnostics.settings.customPlaceholder")}
            aria-label={t("diagnostics.settings.customCommand")}
            className="h-8 font-mono text-xs"
            onChange={(event) => {
              setCmdDraft(event.target.value);
              setSavedCmd(false);
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || saving === "custom" || cmdDraft.trim() === customCommand.trim()}
            onClick={() =>
              runSave("custom", onSetCustomCommand(cmdDraft.trim()), () => {
                setSavedCmd(true);
              })
            }
          >
            {savedCmd ? t("diagnostics.settings.saved") : t("diagnostics.settings.save")}
          </Button>
        </div>
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.lspEnabled")}
        description={t("diagnostics.settings.lspEnabledDesc")}
        below={errorKey === "lsp" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={lspEnabled}
          disabled={!connected || !enabled || saving === "lsp"}
          aria-label={t("diagnostics.settings.lspEnabled")}
          onCheckedChange={(checked) => runSave("lsp", onSetLspEnabled(checked === true))}
        />
      </SettingRow>
    </SettingGroup>
  );
}
