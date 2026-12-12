// The desktop settings owned by `composer`: send-key shortcut, mid-turn send mode, and large-paste folding thresholds.

import { macKeyboard, primaryEnter, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { z } from "zod";

export const SEND_KEY_SETTING = "view.composer.sendKey" as const;
export const MID_TURN_SEND_MODE_SETTING = "view.composer.midTurnSendMode" as const;
export const LARGE_PASTE_CHARS_SETTING = "view.composer.largePasteChars" as const;
export const LARGE_PASTE_LINES_SETTING = "view.composer.largePasteLines" as const;

export const DEFAULT_LARGE_PASTE_CHARS = 4000;
export const DEFAULT_LARGE_PASTE_LINES = 100;
export const MIN_LARGE_PASTE_CHARS = 500;
export const MAX_LARGE_PASTE_CHARS = 100_000;
export const MIN_LARGE_PASTE_LINES = 10;
export const MAX_LARGE_PASTE_LINES = 5_000;

/** Which key submits the composer message. */
export type SendKeyMode = "enter" | "ctrl+enter";

/** How messages sent while a turn is running are delivered: immediate steer or queued after turn end. */
export type MidTurnSendMode = "steer" | "queue";

export const sendKeySchema: z.ZodType<SendKeyMode> = z.enum(["enter", "ctrl+enter"]);
export const midTurnSendModeSchema: z.ZodType<MidTurnSendMode> = z.enum(["steer", "queue"]);
export const largePasteCharsSchema: z.ZodType<number> = z
  .number()
  .int()
  .min(MIN_LARGE_PASTE_CHARS)
  .max(MAX_LARGE_PASTE_CHARS);
export const largePasteLinesSchema: z.ZodType<number> = z
  .number()
  .int()
  .min(MIN_LARGE_PASTE_LINES)
  .max(MAX_LARGE_PASTE_LINES);

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.composer.sendKey": SendKeyMode;
    "view.composer.midTurnSendMode": MidTurnSendMode;
    "view.composer.largePasteChars": number;
    "view.composer.largePasteLines": number;
  }
}

/** Human-readable key label shown in the send button tooltip. */
export function sendKeyLabel(mode: SendKeyMode): string {
  return mode === "ctrl+enter" ? shortcutLabel("Ctrl+Enter") : "Enter";
}

/** Whether a non-composing `keydown` event on the composer textarea triggers sending. */
export function shouldSendOnKeyDown(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  mode: SendKeyMode,
  mac = macKeyboard,
): boolean {
  if (event.key !== "Enter") return false;
  if (mode === "ctrl+enter") {
    return primaryEnter(event, mac);
  }
  return !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}
