// English (`en-US`) dictionary for `@sokami/desktop-artifacts`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"artifacts"> = {
  "artifacts.command.open": "Open Artifact in Workbench",
  "artifacts.defaultTitle.html": "HTML Preview",
  "artifacts.defaultTitle.svg": "SVG Preview",
  "artifacts.mode.preview": "Preview",
  "artifacts.mode.source": "Source",
  "artifacts.mode.split": "Split",
  "artifacts.canvas.auto": "Canvas: Theme",
  "artifacts.canvas.light": "Canvas: Light",
  "artifacts.canvas.dark": "Canvas: Dark",
  "artifacts.action.refresh": "Rerun",
  "artifacts.action.copy": "Copy source",
  "artifacts.action.copied": "Source copied",
  "artifacts.action.copyFailed": "Could not copy to clipboard.",
  "artifacts.action.download": "Download file",
  "artifacts.action.saved": "Saved to {path}",
  "artifacts.action.saveFailed": "Failed to save file.",
  "artifacts.filter.html": "HTML Document",
  "artifacts.filter.svg": "SVG Vector Image",
  "artifacts.sandbox.offline": "Offline sandbox",
  "artifacts.sandbox.external": "HTTPS allowed",
  "artifacts.sandbox.allowExternalLabel": "Allow external HTTPS",
  "artifacts.sandbox.externalWarning":
    "External HTTPS resources are enabled (still isolated in an opaque sandbox with no access to Sokami data).",
  "artifacts.empty.title": "Preview Expired",
  "artifacts.empty.description":
    "This large Artifact is cached in memory only. Re-open it from the conversation after reloading.",
  "artifacts.error.quote": "Quote in composer",
  "artifacts.error.quoteHeading": "Artifact runtime error",
  "artifacts.error.location": " (line {location})",
  "artifacts.error.dismiss": "Dismiss error",
  "artifacts.error.moreCount": "(+{count} more)",
  "artifacts.error.quoteLabel": "Artifact runtime error ({count})",
  "artifacts.error.quoteSent": "Added Artifact error quote to composer.",
};
