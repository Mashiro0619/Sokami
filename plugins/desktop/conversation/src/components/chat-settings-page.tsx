// The chat settings page: renders contributed input & automation sections, plus thinking and trace display preferences.

import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { ChatSettingsPageProps } from "../entries.ts";
import type { ThinkingDisplayMode } from "../settings.ts";

const MODES: readonly ThinkingDisplayMode[] = ["preview", "collapsed", "expanded"];

/** Chat & thinking preferences in the settings modal. */
export function ChatSettingsPage({
  t,
  useConnection,
  useThinkingDisplay,
  useShowTraceIcons,
  onSelectThinkingDisplay,
  onToggleTraceIcons,
  renderSlot,
}: ChatSettingsPageProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const mode = useThinkingDisplay() ?? "preview";
  const showTraceIcons = useShowTraceIcons() ?? false;
  const [displayFailed, setDisplayFailed] = useState(false);
  const [iconsFailed, setIconsFailed] = useState(false);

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

  return (
    <div className="flex flex-col gap-6">
      {renderSlot("settings.chat.section", {})}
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
    </div>
  );
}
