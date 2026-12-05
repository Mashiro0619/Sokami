// Settings page "工作台": external IDE preferences plus contributed `settings.workbench.section` groups.

import { Button } from "@sokami/ui-desktop/components/button";
import { Input } from "@sokami/ui-desktop/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { WorkbenchSettingsPageProps } from "../entries.ts";

const AUTO_VALUE = "__auto__";

/** Workbench settings page rendered inside the Settings modal. */
export function WorkbenchSettingsPage({
  t,
  useConnection,
  useIdes,
  useDetecting,
  usePreferredIde,
  useCustomCommand,
  onSelectPreferredIde,
  onSaveCustomCommand,
  onRefreshIdes,
  renderSlot,
}: WorkbenchSettingsPageProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const ides = useIdes();
  const detecting = useDetecting();
  const preferredIde = usePreferredIde() ?? "";
  const savedCustom = useCustomCommand() ?? "";

  const [draftCustom, setDraftCustom] = useState(savedCustom);
  const [savingIde, setSavingIde] = useState(false);
  const [savingCustom, setSavingCustom] = useState(false);
  const detectingSlow = useLasting(detecting);
  const savingCustomSlow = useLasting(savingCustom);
  const [ideError, setIdeError] = useState(false);
  const [customError, setCustomError] = useState(false);
  const [savedIndicator, setSavedIndicator] = useState(false);

  useEffect(() => {
    setDraftCustom(savedCustom);
  }, [savedCustom]);

  const selectValue = preferredIde === "" ? AUTO_VALUE : preferredIde;
  const firstIde = ides[0];
  const autoLabel =
    firstIde !== undefined ? t("panel.settings.ideAuto", { name: firstIde.name }) : t("panel.settings.ideAutoEmpty");

  const currentDisplayLabel =
    selectValue === AUTO_VALUE
      ? autoLabel
      : selectValue === "custom"
        ? t("panel.settings.ideCustom")
        : (ides.find((ide) => ide.id === selectValue)?.name ?? selectValue);

  const handleSelectIde = (next: string | null): void => {
    if (next === null || savingIde) return;
    const resolved = next === AUTO_VALUE ? "" : next;
    if (resolved === preferredIde) return;
    setSavingIde(true);
    onSelectPreferredIde(resolved)
      .then(
        () => setIdeError(false),
        () => setIdeError(true),
      )
      .finally(() => setSavingIde(false));
  };

  const handleSaveCustom = (): void => {
    if (savingCustom) return;
    setSavingCustom(true);
    setSavedIndicator(false);
    onSaveCustomCommand(draftCustom.trim())
      .then(
        () => {
          setCustomError(false);
          setSavedIndicator(true);
        },
        () => setCustomError(true),
      )
      .finally(() => setSavingCustom(false));
  };

  const customDirty = draftCustom.trim() !== savedCustom;

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup title={t("panel.settings.ideGroup")}>
        <SettingRow
          title={t("panel.settings.preferredIde")}
          description={connected ? t("panel.settings.preferredIdeDesc") : t("panel.settings.disconnected")}
          below={ideError ? <RowError>{t("panel.settings.saveFailed")}</RowError> : undefined}
        >
          <div className="flex items-center gap-2">
            <Select value={selectValue} disabled={!connected || savingIde} onValueChange={handleSelectIde}>
              <SelectTrigger className="w-52" aria-label={t("panel.settings.preferredIde")}>
                <SelectValue>{currentDisplayLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value={AUTO_VALUE}>{autoLabel}</SelectItem>
                {ides.map((ide) => (
                  <SelectItem key={ide.id} value={ide.id}>
                    {ide.name}
                  </SelectItem>
                ))}
                <SelectItem value="custom">{t("panel.settings.ideCustom")}</SelectItem>
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" disabled={detecting} onClick={onRefreshIdes}>
              {detectingSlow ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
              <span>{t("panel.settings.redetect")}</span>
            </Button>
          </div>
        </SettingRow>

        <SettingRow
          title={t("panel.settings.customCommand")}
          description={t("panel.settings.customCommandDesc", {
            dir: "{dir}",
            file: "{file}",
            line: "{line}",
            col: "{col}",
          })}
          below={customError ? <RowError>{t("panel.settings.saveFailed")}</RowError> : undefined}
        >
          <div className="flex w-72 items-center gap-2">
            <Input
              aria-label={t("panel.settings.customCommand")}
              value={draftCustom}
              placeholder={t("panel.settings.customCommandPlaceholder", { dir: "{dir}" })}
              disabled={!connected || savingCustom}
              className="h-8 font-mono text-xs"
              onChange={(event) => {
                setDraftCustom(event.target.value);
                setSavedIndicator(false);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" && customDirty) {
                  event.preventDefault();
                  handleSaveCustom();
                }
              }}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={!connected || savingCustom || !customDirty}
              onClick={handleSaveCustom}
            >
              {savingCustomSlow ? <Spinner className="size-3.5" /> : null}
              <span>{savedIndicator && !customDirty ? t("panel.settings.saved") : t("panel.settings.save")}</span>
            </Button>
          </div>
        </SettingRow>
      </SettingGroup>

      {renderSlot("settings.workbench.section", {})}
    </div>
  );
}
