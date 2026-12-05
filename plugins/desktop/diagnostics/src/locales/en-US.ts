// English (`en-US`) dictionary for `@sokami/desktop-diagnostics`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"diagnostics"> = {
  "diagnostics.panel.title": "Problems",
  "diagnostics.panel.launcher": "Problems",
  "diagnostics.filter.all": "All ({count})",
  "diagnostics.filter.errors": "Errors ({count})",
  "diagnostics.filter.warnings": "Warnings ({count})",
  "diagnostics.filter.searchPlaceholder": "Filter by file, rule, or message…",
  "diagnostics.action.run": "Re-run Checks",
  "diagnostics.action.runFirst": "Run Checks",
  "diagnostics.action.running": "Checking…",
  "diagnostics.action.trustAndRun": "Trust & Run",
  "diagnostics.action.revokeTrust": "Revoke Trust",
  "diagnostics.action.sendOne": "Send to AI to fix",
  "diagnostics.action.sendAllErrors": "Send all errors to AI ({count})",
  "diagnostics.trust.required":
    "This project contains local/code-executing checkers ({runners}) that require trust before running.",
  "diagnostics.toast.trusted": "Trusted local checkers for this project.",
  "diagnostics.toast.trustRevoked": "Revoked local checker trust for this project.",
  "diagnostics.toast.trustFailed": "Failed to update checker trust: {reason}",
  "diagnostics.toast.untrusted": "Trust local checkers for this project before running checks.",
  "diagnostics.empty.noProjectTitle": "No Project Selected",
  "diagnostics.empty.noProjectDesc": "Open a project in the sidebar to view code diagnostics.",
  "diagnostics.empty.notRunTitle": "Checks Not Run Yet",
  "diagnostics.empty.notRunDesc":
    "Click below to run static analysis. Results also update automatically after AI file edits.",
  "diagnostics.empty.cleanTitle": "No Problems Found",
  "diagnostics.empty.cleanDesc": "Active checkers reported no errors or warnings.",
  "diagnostics.empty.runnerFailedTitle": "Some Checkers Failed",
  "diagnostics.empty.runnerFailedDesc": "Inspect the failure details above and re-run after fixing configuration.",
  "diagnostics.runnerError.timedOut": "{runner} timed out",
  "diagnostics.runnerError.failed": "{runner} failed: {reason}",
  "diagnostics.empty.filteredTitle": "No Matching Diagnostics",
  "diagnostics.empty.filteredDesc": "Try broadening your severity or keyword filter.",
  "diagnostics.runners.label": "Available checkers:",
  "diagnostics.runners.none": "No local static analysis tools detected (Biome, Oxlint, ESLint, Ruff, tsc, Cargo, Go).",
  "diagnostics.toast.sentOne": "Added problem to composer. Press Enter to ask AI to fix it.",
  "diagnostics.toast.sentBatch": "Added {count} error(s) to composer.",
  "diagnostics.toast.runFailed": "Failed to run checks: {reason}",
  "diagnostics.quote.batchLabel": "{count} code error(s)",
  "diagnostics.settings.group": "Code Diagnostics",
  "diagnostics.settings.enabled": "Enable diagnostics",
  "diagnostics.settings.enabledDesc": "Display local static analysis diagnostics in Problems, Files, and Editor.",
  "diagnostics.settings.autoAfterEdit": "Auto-check after AI edits",
  "diagnostics.settings.autoAfterEditDesc":
    "Run lightweight checks on edited files after edit/write and feed errors back to the model.",
  "diagnostics.settings.customCommand": "Custom check command",
  "diagnostics.settings.customCommandDesc":
    "Optional project-level command (e.g. pnpm typecheck). Parses file:line:col lines from output.",
  "diagnostics.settings.customPlaceholder": "e.g. pnpm typecheck (leave empty to disable)",
  "diagnostics.settings.save": "Save",
  "diagnostics.settings.saved": "Saved",
  "diagnostics.settings.saveFailed": "Could not save settings. Please try again.",
};
