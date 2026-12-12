// English dictionary for `@sokami/desktop-computer-use`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"computer-use"> = {
  "computer-use.toggle.label": "Desktop",
  "computer-use.toggle.tooltipOff":
    "Computer Use (OFF): enable memory-only agent-desktop accessibility tools for this session",
  "computer-use.toggle.tooltipOn":
    "Computer Use enabled (memory-only for this session; resets on restart; click to revoke)",
  "computer-use.toggle.tooltipInherited":
    "Computer Use inherited from parent session (click to revoke for this session)",
  "computer-use.toggle.tooltipNewSession": "Start or open a session first to grant Computer Use access",
  "computer-use.toggle.enabledToast": "Computer Use enabled for this session (memory-only)",
  "computer-use.toggle.disabledToast": "Computer Use revoked for this session",
  "computer-use.toggle.failedToast": "Failed to toggle Computer Use: {message}",

  "computer-use.settings.title": "Computer Use",
  "computer-use.settings.keywords": "computer use agent-desktop desktop accessibility uia screen automation",
  "computer-use.settings.subtitle":
    "Control desktop applications via native OS accessibility trees powered by open-source agent-desktop (Apache-2.0). Disabled by default with memory-only session grants, anti-self-click, and vault/UAC blocklists.",
  "computer-use.settings.statusTitle": "Engine Status & Diagnostics (Doctor)",
  "computer-use.settings.recheck": "Re-check",
  "computer-use.settings.install": "Install Engine",
  "computer-use.settings.installing": "Downloading…",
  "computer-use.settings.installedBadge": "Ready",
  "computer-use.settings.missingBadge": "Not Installed",
  "computer-use.settings.doctorFailed": "Failed to inspect engine status: {message}",
  "computer-use.settings.platform": "Platform / Arch",
  "computer-use.settings.binarySource": "Binary Source",
  "computer-use.settings.binaryPath": "Binary Path",
  "computer-use.settings.version": "Version",
  "computer-use.settings.accessibility": "Accessibility Permission",
  "computer-use.settings.screenRecording": "Screen Recording Permission",
  "computer-use.settings.selfGuard": "Anti-Self-Click Guard",
  "computer-use.settings.selfGuardValue": "Protected processes (PIDs · {pids}) · Protected windows (HWNDs · {hwnds})",
  "computer-use.settings.permGranted": "Granted",
  "computer-use.settings.permDenied": "Denied",
  "computer-use.settings.permUnknown": "Unknown / Checked on use",
  "computer-use.settings.sourceConfigured": "Custom Path",
  "computer-use.settings.sourceManaged": "Sokami Managed",
  "computer-use.settings.sourcePath": "System PATH",
  "computer-use.settings.sourceMissing": "Missing",
  "computer-use.settings.customPathTitle": "Custom agent-desktop Binary Path (Optional)",
  "computer-use.settings.customPathDesc":
    "Leave blank to resolve from Sokami managed directory then system PATH. You may also point to a globally installed or self-built binary.",
  "computer-use.settings.customPathPlaceholder": "e.g. D:\\Tools\\agent-desktop.exe",
  "computer-use.settings.savePath": "Save Path",
  "computer-use.settings.pathSavedToast": "Saved agent-desktop binary path",
  "computer-use.settings.pathSaveFailedToast": "Failed to save agent-desktop path: {message}",
  "computer-use.settings.installSuccessToast": "Installed agent-desktop v{version}",
  "computer-use.settings.installFailedToast": "Failed to install agent-desktop: {message}",
  "computer-use.settings.guardTitle": "Mandatory Safety Guardrails (Always Active)",
  "computer-use.settings.guard1":
    "Memory-only session grant: OFF by default; exposes zero tools until enabled (zero Prompt Cache impact).",
  "computer-use.settings.guard2": "Anti-self-click: blocks Sokami's own PIDs and top-level window HWNDs.",
  "computer-use.settings.guard3":
    "Sensitive target blocklist: blocks 1Password, Bitwarden, KeePass, and OS UAC / Credential prompts.",
  "computer-use.settings.guard4":
    "Headless-first: runs via accessibility APIs; single-use confirmation required for physical --headed input.",
};
