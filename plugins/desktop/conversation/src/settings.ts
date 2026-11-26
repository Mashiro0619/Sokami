// The desktop settings owned by `conversation`: how thinking blocks display during and after streaming.

import { z } from "zod";

export const THINKING_DISPLAY_KEY = "view.conversation.thinkingDisplay" as const;

/** How thinking blocks appear in the transcript: live preview while thinking, always collapsed, or always expanded. */
export type ThinkingDisplayMode = "preview" | "collapsed" | "expanded";

export const thinkingDisplaySchema: z.ZodType<ThinkingDisplayMode> = z.enum(["preview", "collapsed", "expanded"]);

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.conversation.thinkingDisplay": ThinkingDisplayMode;
  }
}

/** Resolves whether a thinking block is open and whether it is in compact streaming-preview height. */
export function resolveThinkingDisplay(input: {
  displayMode: ThinkingDisplayMode;
  userOverride: boolean | undefined;
  inProgress: boolean;
  connected: boolean;
  empty: boolean;
}): { readonly open: boolean; readonly previewing: boolean } {
  if (input.userOverride !== undefined) {
    return { open: input.userOverride, previewing: false };
  }
  if (input.displayMode === "expanded") return { open: true, previewing: false };
  if (input.displayMode === "collapsed") return { open: false, previewing: false };
  const previewing = input.inProgress && input.connected && !input.empty;
  return { open: previewing, previewing };
}
