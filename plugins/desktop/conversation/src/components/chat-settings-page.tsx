// The chat settings page: renders contributed input sections first, then thinking block display preferences.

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
  onSelectThinkingDisplay,
  renderSlot,
}: ChatSettingsPageProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const mode = useThinkingDisplay() ?? "preview";
  const [failed, setFailed] = useState(false);

  const select = (next: ThinkingDisplayMode): void => {
    if (next === mode) return;
    onSelectThinkingDisplay(next).then(
      () => setFailed(false),
      () => setFailed(true),
    );
  };

  return (
    <div className="flex flex-col gap-6">
      {renderSlot("settings.chat.section", {})}
      <SettingGroup title={t("conversation.settings.thinkingGroup")}>
        <SettingRow
          title={t("conversation.settings.thinkingDisplay")}
          below={failed ? <RowError>{t("conversation.settings.saveFailed")}</RowError> : undefined}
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
      </SettingGroup>
    </div>
  );
}
