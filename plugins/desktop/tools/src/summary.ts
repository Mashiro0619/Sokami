// Pure summary & formatting helpers for tool call items in the conversation timeline.

import type { Translate } from "@sokami/desktop-i18n";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clip(text: string, max = 64): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

/** Builds a concise, human-readable one-line summary for any tool call item. */
export function summarizeToolCall(item: ToolCallItem, t: Translate): string {
  const args = item.arguments;
  const details = item.details;

  switch (item.toolName) {
    case "read": {
      const path = str(details?.path) || str(args.path) || str(args.resourceId) || ".";
      if (details?.isImage === true) return t("tools.summary.readImage", { path });
      const offset = num(details?.offset) ?? num(args.offset);
      const end = num(details?.endLine);
      if (offset !== undefined && end !== undefined) {
        return t("tools.summary.readRange", { path, offset, end });
      }
      return t("tools.summary.read", { path });
    }
    case "list": {
      const path = str(details?.path) || str(args.path) || ".";
      return t("tools.summary.list", { path });
    }
    case "glob": {
      const pattern = str(details?.pattern) || str(args.pattern) || "*";
      return t("tools.summary.glob", { pattern });
    }
    case "grep": {
      const pattern = clip(str(details?.pattern) || str(args.pattern), 36);
      const matches = num(details?.matchCount);
      const files = num(details?.fileCount);
      if (matches !== undefined && files !== undefined) {
        return t("tools.summary.grepHits", { pattern, matches, files });
      }
      return t("tools.summary.grep", { pattern });
    }
    case "write": {
      const path = str(details?.path) || str(args.path);
      return t("tools.summary.write", { path });
    }
    case "edit": {
      const path = str(details?.path) || str(args.path);
      const added = num(details?.addedLines);
      const removed = num(details?.removedLines);
      if (added !== undefined && removed !== undefined) {
        return t("tools.summary.editStats", { path, added, removed });
      }
      return t("tools.summary.edit", { path });
    }
    case "shell": {
      const command = clip(str(details?.command) || str(args.command), 72);
      if (details?.backgrounded === true) return t("tools.summary.shellBg", { command });
      return t("tools.summary.shell", { command });
    }
    case "shell_status":
      return `${t("tools.name.shellStatus")} ${str(args.jobId)}`;
    case "shell_wait":
      return `${t("tools.name.shellWait")} ${str(args.jobId)}`;
    case "shell_kill":
      return `${t("tools.name.shellKill")} ${str(args.jobId)}`;
    case "ask_user": {
      const qs = Array.isArray(args.questions) ? args.questions : [];
      if (qs.length > 0) return t("tools.summary.askUser", { count: qs.length });
      return t("tools.name.askUser");
    }
    case "propose_plan": {
      const title = clip(str(details?.title) || str(args.title), 56);
      if (title !== "") return t("tools.summary.proposePlan", { title });
      return t("tools.name.proposePlan");
    }
    default:
      return `${item.toolName}(${clip(JSON.stringify(args), 56)})`;
  }
}

/** Extracts plain text output from a completed or streaming ToolCallItem. */
export function extractToolText(item: ToolCallItem, t?: Translate): string {
  if (item.status === "running") return item.outputPreview ?? "";
  if (item.content === undefined) return "";
  return item.content
    .map((part) =>
      part.type === "text"
        ? part.text
        : t !== undefined
          ? t("tools.output.image", { mimeType: part.mimeType })
          : `[Image: ${part.mimeType}]`,
    )
    .join("\n");
}
