// English (`en-US`) dictionary for `@sokami/desktop-notifications`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"notifications"> = {
  "notifications.settings.title": "Notifications & Sound",
  "notifications.settings.keywords": "notifications alerts sound chime approval completed failed windows",
  "notifications.settings.subtitle":
    "Send Windows notifications when the app is unfocused or a session is off-screen. Clicking jumps straight to that session; focused sessions stay silent.",
  "notifications.settings.approvalTitle": "Notify on approvals, questions, or plans",
  "notifications.settings.approvalDesc":
    "Alert when an agent needs permission approval, clarification answers, or plan review.",
  "notifications.settings.completedTitle": "Notify when a turn completes",
  "notifications.settings.completedDesc": "Alert when a background or unfocused session finishes responding.",
  "notifications.settings.failedTitle": "Notify on errors or failures",
  "notifications.settings.failedDesc": "Alert when a request errors out or stops abnormally.",
  "notifications.settings.soundTitle": "Play subtle chime",
  "notifications.settings.soundDesc":
    "Off by default. Plays a gentle built-in sound and mutes the OS default chime to avoid overlap.",
  "notifications.settings.testNotify": "Send Test Notification",
  "notifications.settings.testSound": "Preview Sound",
  "notifications.settings.testSent": "System notification sent",
  "notifications.settings.testUnsupported": "Native notifications are unavailable in this environment",
  "notifications.settings.testSoundPlayed": "Chime played",
  "notifications.settings.testSoundFailed": "Could not play sound: audio output unavailable or blocked",
  "notifications.settings.actionFailed": "Action failed: {message}",
  "notifications.toast.approvalTitle": "Approval needed · {session}",
  "notifications.toast.clarificationTitle": "Input requested · {session}",
  "notifications.toast.planTitle": "Plan awaiting review · {session}",
  "notifications.toast.completedTitle": "Reply completed · {session}",
  "notifications.toast.completedBody": "Click to return to this session.",
  "notifications.toast.failedTitle": "Session failed · {session}",
  "notifications.toast.failedBody": "Click to inspect error details or retry.",
  "notifications.toast.testTitle": "Sokami Test Notification",
  "notifications.toast.testBody": "Windows notifications are working. Click to focus Sokami.",
  "notifications.toast.untitled": "Untitled Session",
};
