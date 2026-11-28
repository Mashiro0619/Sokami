// The desktop settings owned by `conversation`: message editing mode, thinking display, step icons, and performance usage.

import { z } from "zod";

export const EDIT_MESSAGE_MODE_KEY = "view.conversation.editMessageMode" as const;
export const THINKING_DISPLAY_KEY = "view.conversation.thinkingDisplay" as const;
export const SHOW_TRACE_ICONS_KEY = "view.conversation.showTraceIcons" as const;
export const PERFORMANCE_USAGE_KEY = "view.conversation.performanceUsage" as const;

/** How clicking edit on a sent user message behaves by default: rewind & resend in-place, or fork into a new session. */
export type EditMessageMode = "in_place" | "fork";

/** How thinking blocks appear in the transcript: live preview while thinking, always collapsed, or always expanded. */
export type ThinkingDisplayMode = "preview" | "collapsed" | "expanded";

/** How session telemetry and per-turn token usage are displayed: full interactive popovers, compact readings, or hidden. */
export type PerformanceUsageMode = "detailed" | "compact" | "hidden";

export const editMessageModeSchema: z.ZodType<EditMessageMode> = z.enum(["in_place", "fork"]);
export const thinkingDisplaySchema: z.ZodType<ThinkingDisplayMode> = z.enum(["preview", "collapsed", "expanded"]);
export const showTraceIconsSchema: z.ZodType<boolean> = z.boolean();
export const performanceUsageSchema: z.ZodType<PerformanceUsageMode> = z.enum(["detailed", "compact", "hidden"]);

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.conversation.editMessageMode": EditMessageMode;
    "view.conversation.thinkingDisplay": ThinkingDisplayMode;
    "view.conversation.showTraceIcons": boolean;
    "view.conversation.performanceUsage": PerformanceUsageMode;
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
