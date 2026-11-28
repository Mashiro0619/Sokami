// The chat settings page: renders contributed input & automation sections, plus thinking and trace display preferences.

import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { ChatSettingsPageProps } from "../entries.ts";
import type { EditMessageMode, PerformanceUsageMode, ThinkingDisplayMode } from "../settings.ts";

const EDIT_MODES: readonly EditMessageMode[] = ["in_place", "fork"];
const MODES: readonly ThinkingDisplayMode[] = ["preview", "collapsed", "expanded"];
const PERFORMANCE_MODES: readonly PerformanceUsageMode[] = ["detailed", "compact", "hidden"];

/** Chat & thinking preferences in the settings modal. */
export function ChatSettingsPage({
  t,
  useConnection,
  useEditMessageMode,
  useThinkingDisplay,
  useShowTraceIcons,
  usePerformanceUsage,
  onSelectEditMessageMode,
  onSelectThinkingDisplay,
  onToggleTraceIcons,
  onSelectPerformanceUsage,
  renderSlot,
}: ChatSettingsPageProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const editMode = useEditMessageMode() ?? "in_place";
  const mode = useThinkingDisplay() ?? "preview";
  const showTraceIcons = useShowTraceIcons() ?? false;
  const performanceUsage = usePerformanceUsage() ?? "detailed";
  const [editFailed, setEditFailed] = useState(false);
  const [displayFailed, setDisplayFailed] = useState(false);
  const [iconsFailed, setIconsFailed] = useState(false);
  const [performanceFailed, setPerformanceFailed] = useState(false);

  const selectEditMode = (next: EditMessageMode): void => {
    if (next === editMode) return;
    onSelectEditMessageMode(next).then(
      () => setEditFailed(false),
      () => setEditFailed(true),
    );
  };

  const select = (next: ThinkingDisplayMode): void => {
    if (next === mode) return;
    onSelectThinkingDisplay(next).then(
      () => setDisplayFailed(false),
      () => setDisplayFailed(true),
    );
  };

  const toggleIcons = (next: boolean): void => {
    if (next === showTraceIcons) return;
    onToggleTraceIcons(next).then(
      () => setIconsFailed(false),
      () => setIconsFailed(true),
    );
  };

  const selectPerformance = (next: PerformanceUsageMode): void => {
    if (next === performanceUsage) return;
    onSelectPerformanceUsage(next).then(
      () => setPerformanceFailed(false),
      () => setPerformanceFailed(true),
    );
  };

  return (
    <div className="flex flex-col gap-6">
      {renderSlot("settings.chat.section", {})}
      <SettingGroup title={t("conversation.settings.messageGroup")}>
        <SettingRow
          title={t("conversation.settings.editMessageMode")}
          description={t(
            editMode === "in_place"
              ? "conversation.settings.editMessageModeHint.in_place"
              : "conversation.settings.editMessageModeHint.fork",
          )}
          below={editFailed ? <RowError>{t("conversation.settings.saveFailed")}</RowError> : undefined}
        >
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("conversation.settings.editMessageMode")}
            disabled={!connected}
            value={[editMode]}
            onValueChange={(value) => {
              const next = EDIT_MODES.find((item) => item === value[0]);
              if (next !== undefined) selectEditMode(next);
            }}
          >
            {EDIT_MODES.map((item) => (
              <ToggleGroupItem key={item} value={item}>
                {t(`conversation.settings.editMessageMode.${item}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title={t("conversation.settings.thinkingGroup")}>
        <SettingRow
          title={t("conversation.settings.thinkingDisplay")}
          description={t("conversation.settings.thinkingDisplayHint")}
          below={displayFailed ? <RowError>{t("conversation.settings.saveFailed")}</RowError> : undefined}
        >
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("conversation.settings.thinkingDisplay")}
            disabled={!connected}
            value={[mode]}
            onValueChange={(value) => {
              const next = MODES.find((item) => item === value[0]);
              if (next !== undefined) select(next);
            }}
          >
            {MODES.map((item) => (
              <ToggleGroupItem key={item} value={item}>
                {t(`conversation.settings.thinkingDisplay.${item}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>
        <SettingRow
          title={t("conversation.settings.showTraceIcons")}
          description={t("conversation.settings.showTraceIconsHint")}
          below={iconsFailed ? <RowError>{t("conversation.settings.saveFailed")}</RowError> : undefined}
        >
          <Switch
            aria-label={t("conversation.settings.showTraceIcons")}
            disabled={!connected}
            checked={showTraceIcons}
            onCheckedChange={toggleIcons}
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title={t("conversation.settings.performanceGroup")}>
        <SettingRow
          title={t("conversation.settings.performanceUsage")}
          description={t("conversation.settings.performanceUsageHint")}
          below={performanceFailed ? <RowError>{t("conversation.settings.saveFailed")}</RowError> : undefined}
        >
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("conversation.settings.performanceUsage")}
            disabled={!connected}
            value={[performanceUsage]}
            onValueChange={(value) => {
              const next = PERFORMANCE_MODES.find((item) => item === value[0]);
              if (next !== undefined) selectPerformance(next);
            }}
          >
            {PERFORMANCE_MODES.map((item) => (
              <ToggleGroupItem key={item} value={item}>
                {t(`conversation.settings.performanceUsage.${item}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>
      </SettingGroup>
    </div>
  );
}
