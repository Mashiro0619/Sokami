// Input settings section contributed into the chat settings page (`settings.chat.section`).

import { InputGroup, InputGroupAddon, InputGroupInput } from "@sokami/ui-desktop/components/input-group";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { useEffect, useState } from "react";
import type { ComposerSettingsProps } from "../entries.ts";
import {
  DEFAULT_LARGE_PASTE_CHARS,
  DEFAULT_LARGE_PASTE_LINES,
  MAX_LARGE_PASTE_CHARS,
  MAX_LARGE_PASTE_LINES,
  MIN_LARGE_PASTE_CHARS,
  MIN_LARGE_PASTE_LINES,
  type MidTurnSendMode,
  type SendKeyMode,
} from "../settings.ts";

const SEND_KEY_MODES = [
  { mode: "enter", label: "composer.settings.sendKey.enter" },
  { mode: "ctrl+enter", label: "composer.settings.sendKey.ctrlEnter" },
] as const satisfies readonly { mode: SendKeyMode; label: string }[];

const MID_TURN_MODES = [
  { mode: "steer", label: "composer.settings.midTurnSendMode.steer" },
  { mode: "queue", label: "composer.settings.midTurnSendMode.queue" },
] as const satisfies readonly { mode: MidTurnSendMode; label: string }[];

/** Renders the send-shortcut, mid-turn send mode, and large-paste threshold settings inside the Chat settings page. */
export function ComposerSettingsSection({
  t,
  useConnection,
  useSendKey,
  useMidTurnSendMode,
  useLargePasteChars,
  useLargePasteLines,
  onSelectSendKey,
  onSelectMidTurnSendMode,
  onSetLargePasteChars,
  onSetLargePasteLines,
}: ComposerSettingsProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const mode = useSendKey() ?? "enter";
  const midTurnMode = useMidTurnSendMode() ?? "steer";
  const savedChars = useLargePasteChars() ?? DEFAULT_LARGE_PASTE_CHARS;
  const savedLines = useLargePasteLines() ?? DEFAULT_LARGE_PASTE_LINES;
  const [charsDraft, setCharsDraft] = useState(String(savedChars));
  const [linesDraft, setLinesDraft] = useState(String(savedLines));
  const [sendKeyFailed, setSendKeyFailed] = useState(false);
  const [midTurnFailed, setMidTurnFailed] = useState(false);
  const [pasteCharsError, setPasteCharsError] = useState<string | null>(null);
  const [pasteLinesError, setPasteLinesError] = useState<string | null>(null);

  useEffect(() => {
    setCharsDraft(String(savedChars));
  }, [savedChars]);
  useEffect(() => {
    setLinesDraft(String(savedLines));
  }, [savedLines]);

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

  const commitChars = (): void => {
    const raw = charsDraft.trim();
    if (raw === "") {
      setCharsDraft(String(savedChars));
      setPasteCharsError(null);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      setCharsDraft(String(savedChars));
      setPasteCharsError(t("composer.settings.outOfRange", { min: MIN_LARGE_PASTE_CHARS, max: MAX_LARGE_PASTE_CHARS }));
      return;
    }
    if (parsed < MIN_LARGE_PASTE_CHARS || parsed > MAX_LARGE_PASTE_CHARS) {
      setPasteCharsError(t("composer.settings.outOfRange", { min: MIN_LARGE_PASTE_CHARS, max: MAX_LARGE_PASTE_CHARS }));
      return;
    }
    setPasteCharsError(null);
    setCharsDraft(String(parsed));
    if (parsed !== savedChars) {
      onSetLargePasteChars(parsed).then(
        () => setPasteCharsError(null),
        () => {
          setCharsDraft(String(savedChars));
          setPasteCharsError(t("composer.settings.saveFailed"));
        },
      );
    }
  };

  const commitLines = (): void => {
    const raw = linesDraft.trim();
    if (raw === "") {
      setLinesDraft(String(savedLines));
      setPasteLinesError(null);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      setLinesDraft(String(savedLines));
      setPasteLinesError(t("composer.settings.outOfRange", { min: MIN_LARGE_PASTE_LINES, max: MAX_LARGE_PASTE_LINES }));
      return;
    }
    if (parsed < MIN_LARGE_PASTE_LINES || parsed > MAX_LARGE_PASTE_LINES) {
      setPasteLinesError(t("composer.settings.outOfRange", { min: MIN_LARGE_PASTE_LINES, max: MAX_LARGE_PASTE_LINES }));
      return;
    }
    setPasteLinesError(null);
    setLinesDraft(String(parsed));
    if (parsed !== savedLines) {
      onSetLargePasteLines(parsed).then(
        () => setPasteLinesError(null),
        () => {
          setLinesDraft(String(savedLines));
          setPasteLinesError(t("composer.settings.saveFailed"));
        },
      );
    }
  };

  return (
    <SettingGroup title={t("composer.settings.inputGroup")}>
      <SettingRow
        title={t("composer.settings.sendKey")}
        description={shortcutLabel(
          t(mode === "enter" ? "composer.settings.sendKeyHint.enter" : "composer.settings.sendKeyHint.ctrlEnter"),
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
              {shortcutLabel(t(item.label))}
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
      <SettingRow
        title={t("composer.settings.largePasteChars")}
        description={t("composer.settings.largePasteCharsHint")}
        below={pasteCharsError !== null ? <RowError>{pasteCharsError}</RowError> : undefined}
      >
        <InputGroup className="w-32">
          <InputGroupInput
            type="text"
            inputMode="numeric"
            aria-label={t("composer.settings.largePasteChars")}
            aria-invalid={pasteCharsError !== null}
            disabled={!connected}
            value={charsDraft}
            onChange={(e) => {
              setCharsDraft(e.target.value.replace(/[^\d]/g, ""));
              if (pasteCharsError !== null) setPasteCharsError(null);
            }}
            onBlur={commitChars}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
                e.preventDefault();
                commitChars();
              }
            }}
            className="tabular-nums"
          />
          <InputGroupAddon align="inline-end">{t("composer.settings.charsUnit")}</InputGroupAddon>
        </InputGroup>
      </SettingRow>
      <SettingRow
        title={t("composer.settings.largePasteLines")}
        description={t("composer.settings.largePasteLinesHint")}
        below={pasteLinesError !== null ? <RowError>{pasteLinesError}</RowError> : undefined}
      >
        <InputGroup className="w-32">
          <InputGroupInput
            type="text"
            inputMode="numeric"
            aria-label={t("composer.settings.largePasteLines")}
            aria-invalid={pasteLinesError !== null}
            disabled={!connected}
            value={linesDraft}
            onChange={(e) => {
              setLinesDraft(e.target.value.replace(/[^\d]/g, ""));
              if (pasteLinesError !== null) setPasteLinesError(null);
            }}
            onBlur={commitLines}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
                e.preventDefault();
                commitLines();
              }
            }}
            className="tabular-nums"
          />
          <InputGroupAddon align="inline-end">{t("composer.settings.linesUnit")}</InputGroupAddon>
        </InputGroup>
      </SettingRow>
    </SettingGroup>
  );
}
