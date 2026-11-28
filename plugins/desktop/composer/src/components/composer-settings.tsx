// Input settings section contributed into the chat settings page (`settings.chat.section`).

import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { ComposerSettingsProps } from "../entries.ts";
import type { MidTurnSendMode, SendKeyMode } from "../settings.ts";

const SEND_KEY_MODES = [
  { mode: "enter", label: "composer.settings.sendKey.enter" },
  { mode: "ctrl+enter", label: "composer.settings.sendKey.ctrlEnter" },
] as const satisfies readonly { mode: SendKeyMode; label: string }[];

const MID_TURN_MODES = [
  { mode: "steer", label: "composer.settings.midTurnSendMode.steer" },
  { mode: "queue", label: "composer.settings.midTurnSendMode.queue" },
] as const satisfies readonly { mode: MidTurnSendMode; label: string }[];

/** Renders the send-shortcut and mid-turn send mode settings inside the Chat settings page. */
export function ComposerSettingsSection({
  t,
  useConnection,
  useSendKey,
  useMidTurnSendMode,
  onSelectSendKey,
  onSelectMidTurnSendMode,
}: ComposerSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const mode = useSendKey() ?? "enter";
  const midTurnMode = useMidTurnSendMode() ?? "steer";
  const [sendKeyFailed, setSendKeyFailed] = useState(false);
  const [midTurnFailed, setMidTurnFailed] = useState(false);

  const selectSendKey = (next: SendKeyMode): void => {
    if (next === mode) return;
    onSelectSendKey(next).then(
      () => setSendKeyFailed(false),
      () => setSendKeyFailed(true),
    );
  };

  const selectMidTurn = (next: MidTurnSendMode): void => {
    if (next === midTurnMode) return;
    onSelectMidTurnSendMode(next).then(
      () => setMidTurnFailed(false),
      () => setMidTurnFailed(true),
    );
  };

  return (
    <SettingGroup title={t("composer.settings.inputGroup")}>
      <SettingRow
        title={t("composer.settings.sendKey")}
        description={t(
          mode === "enter" ? "composer.settings.sendKeyHint.enter" : "composer.settings.sendKeyHint.ctrlEnter",
        )}
        below={sendKeyFailed ? <RowError>{t("composer.settings.saveFailed")}</RowError> : undefined}
      >
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("composer.settings.sendKey")}
          disabled={!connected}
          value={[mode]}
          onValueChange={(value) => {
            const next = SEND_KEY_MODES.find((item) => item.mode === value[0]);
            if (next !== undefined) selectSendKey(next.mode);
          }}
        >
          {SEND_KEY_MODES.map((item) => (
            <ToggleGroupItem key={item.mode} value={item.mode}>
              {t(item.label)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingRow>
      <SettingRow
        title={t("composer.settings.midTurnSendMode")}
        description={t(
          midTurnMode === "steer"
            ? "composer.settings.midTurnSendModeHint.steer"
            : "composer.settings.midTurnSendModeHint.queue",
        )}
        below={midTurnFailed ? <RowError>{t("composer.settings.saveFailed")}</RowError> : undefined}
      >
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("composer.settings.midTurnSendMode")}
          disabled={!connected}
          value={[midTurnMode]}
          onValueChange={(value) => {
            const next = MID_TURN_MODES.find((item) => item.mode === value[0]);
            if (next !== undefined) selectMidTurn(next.mode);
          }}
        >
          {MID_TURN_MODES.map((item) => (
            <ToggleGroupItem key={item.mode} value={item.mode}>
              {t(item.label)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingRow>
    </SettingGroup>
  );
}
