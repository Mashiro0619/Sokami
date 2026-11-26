// The desktop settings owned by `composer`: send-key shortcut (`Enter` vs `Ctrl+Enter`).

import { z } from "zod";

export const SEND_KEY_SETTING = "view.composer.sendKey" as const;

/** Which key submits the composer message. */
export type SendKeyMode = "enter" | "ctrl+enter";

export const sendKeySchema: z.ZodType<SendKeyMode> = z.enum(["enter", "ctrl+enter"]);

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.composer.sendKey": SendKeyMode;
  }
}

/** Human-readable key label shown in the send button tooltip. */
export function sendKeyLabel(mode: SendKeyMode): string {
  return mode === "ctrl+enter" ? "Ctrl+Enter" : "Enter";
}

/** Whether a non-composing `keydown` event on the composer textarea triggers sending. */
export function shouldSendOnKeyDown(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  mode: SendKeyMode,
): boolean {
  if (event.key !== "Enter") return false;
  if (mode === "ctrl+enter") {
    return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  }
  return !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}
