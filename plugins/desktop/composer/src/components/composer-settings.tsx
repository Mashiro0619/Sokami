// Input settings section contributed into the chat settings page (`settings.chat.section`).

import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { ComposerSettingsProps } from "../entries.ts";
import type { SendKeyMode } from "../settings.ts";

const MODES = [
  { mode: "enter", label: "composer.settings.sendKey.enter" },
  { mode: "ctrl+enter", label: "composer.settings.sendKey.ctrlEnter" },
] as const satisfies readonly { mode: SendKeyMode; label: string }[];

/** Renders the send-shortcut setting inside the Chat settings page. */
export function ComposerSettingsSection({ t, useConnection, useSendKey, onSelectSendKey }: ComposerSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const mode = useSendKey() ?? "enter";
  const [failed, setFailed] = useState(false);

  const select = (next: SendKeyMode): void => {
    if (next === mode) return;
    onSelectSendKey(next).then(
      () => setFailed(false),
      () => setFailed(true),
    );
  };

  return (
    <SettingGroup title={t("composer.settings.inputGroup")}>
      <SettingRow
        title={t("composer.settings.sendKey")}
        description={t(
          mode === "enter" ? "composer.settings.sendKeyHint.enter" : "composer.settings.sendKeyHint.ctrlEnter",
        )}
        below={failed ? <RowError>{t("composer.settings.saveFailed")}</RowError> : undefined}
      >
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("composer.settings.sendKey")}
          disabled={!connected}
          value={[mode]}
          onValueChange={(value) => {
            const next = MODES.find((item) => item.mode === value[0]);
            if (next !== undefined) select(next.mode);
          }}
        >
          {MODES.map((item) => (
            <ToggleGroupItem key={item.mode} value={item.mode}>
              {t(item.label)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingRow>
    </SettingGroup>
  );
}
