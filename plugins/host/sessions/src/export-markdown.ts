// Pure Markdown conversation exporter for `session/exportMarkdown`.

import type { SessionEvent } from "./events.ts";
import { foldContent } from "./fold-events.ts";
import type { SessionSummary } from "./protocol.ts";

export interface ExportMarkdownOptions {
  includeThinking?: boolean;
  includeToolOutputs?: boolean;
}

function sanitizeFilename(raw: string): string {
  const withoutControls = Array.from(raw.trim(), (ch) => ((ch.codePointAt(0) ?? 0) < 0x20 ? "-" : ch)).join("");
  const cleaned = withoutControls
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return cleaned === "" ? "session" : cleaned;
}

function collapseHeading(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function escapeDetailsTags(raw: string): string {
  return raw.replace(/<\/?(?:details|summary)\b[^>]*>/gi, (tag) => escapeHtml(tag));
}

function fencedCodeBlock(lang: string, body: string): string {
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "`") {
      cur += 1;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

/** Formats a session's turns, messages, optional thinking blocks, compactions and tool calls/outputs into portable Markdown. */
export function exportSessionToMarkdown(
  summary: SessionSummary,
  events: readonly SessionEvent[],
  options: ExportMarkdownOptions = {},
): { markdown: string; suggestedFilename: string } {
  const includeThinking = options.includeThinking === true;
  const includeToolOutputs = options.includeToolOutputs !== false;
  const content = foldContent(summary.id, events);
  const title = collapseHeading(summary.title) || summary.id;
  const lines: string[] = [];

  lines.push(`# ${title}`);
  lines.push("");
  lines.push(`- **Session ID**: \`${summary.id}\``);
  lines.push(`- **Created**: ${new Date(summary.createdAt).toISOString()}`);
  lines.push(`- **Updated**: ${new Date(summary.lastActivityAt).toISOString()}`);
  if (content.forkedFrom !== undefined) {
    lines.push(
      `- **Forked From**: \`${content.forkedFrom.sessionId}\` (${content.forkedFrom.cut} turn \`${content.forkedFrom.turnId}\`)`,
    );
  }
  if (summary.kind === "subagent") {
    lines.push(`- **Kind**: Subagent${summary.agentRole ? ` (${collapseHeading(summary.agentRole)})` : ""}`);
    if (summary.parentSessionId !== undefined) {
      lines.push(`- **Parent Session**: \`${summary.parentSessionId}\``);
    }
  }
  if (summary.worktree !== undefined) {
    lines.push(`- **Worktree Branch**: \`${summary.worktree.branch}\` (base: \`${summary.worktree.baseBranch}\`)`);
  }
  if (summary.tags !== undefined && summary.tags.length > 0) {
    lines.push(`- **Tags**: ${summary.tags.map((tag) => `\`${tag}\``).join(", ")}`);
  }
  lines.push("");

  const compactions = content.compactions ?? [];
  const appendCompactionsAfter = (afterTurnId: string | null): void => {
    for (const c of compactions) {
      if (c.afterTurnId !== afterTurnId) continue;
      lines.push("---");
      lines.push("");
      lines.push("<details>");
      lines.push(`<summary>Compaction (${escapeHtml(c.trigger)}, ${escapeHtml(c.status)})</summary>`);
      lines.push("");
      if (c.summary.trim() !== "") {
        lines.push(escapeDetailsTags(c.summary.trim()));
      } else if (c.error !== undefined) {
        lines.push(`> Error: ${escapeDetailsTags(c.error)}`);
      }
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
  };

  appendCompactionsAfter(null);

  const retriedTurns = new Set(content.turns.flatMap(({ turn }) => (turn.retryOf === undefined ? [] : [turn.retryOf])));
  let turnIndex = 0;

  for (const { turn, items } of content.turns) {
    if (retriedTurns.has(turn.id)) continue;
    turnIndex += 1;
    lines.push("---");
    lines.push("");
    const statusSuffix =
      turn.status === "completed"
        ? ""
        : ` (${turn.status}${turn.interruptReason !== undefined ? `: ${turn.interruptReason}` : ""})`;
    lines.push(`## Turn ${turnIndex}${statusSuffix}`);
    lines.push("");

    for (const item of items) {
      if (item.type === "userMessage") {
        const heading = item.delivery === "steer" ? "### User (Steer)" : "### User";
        lines.push(heading);
        lines.push("");
        lines.push(item.text);
        if (item.attachments !== undefined && item.attachments.length > 0) {
          lines.push("");
          lines.push(
            `> Attachments: ${item.attachments.map((att) => att.filename ?? `${att.kind}:${att.resourceId}`).join(", ")}`,
          );
        }
        lines.push("");
      } else if (item.type === "assistantMessage") {
        lines.push(`### Assistant (\`${collapseHeading(item.request.model.name)}\`)`);
        lines.push("");
        for (const block of item.blocks) {
          if (block.type === "thinking") {
            if (!includeThinking || block.text.trim() === "") continue;
            lines.push("<details>");
            lines.push("<summary>Thinking</summary>");
            lines.push("");
            lines.push(escapeDetailsTags(block.text.trim()));
            lines.push("");
            lines.push("</details>");
            lines.push("");
          } else if (block.type === "text") {
            if (block.text.trim() !== "") {
              lines.push(block.text);
              lines.push("");
            }
          }
        }
        if (item.error !== undefined) {
          lines.push(`> Error (\`${item.error.code}\`): ${item.error.message}`);
          lines.push("");
        }
      } else if (item.type === "toolCall") {
        if (!includeToolOutputs) continue;
        lines.push("<details>");
        lines.push(`<summary>Tool: <code>${escapeHtml(item.toolName)}</code> (${escapeHtml(item.status)})</summary>`);
        lines.push("");
        lines.push(fencedCodeBlock("json", escapeDetailsTags(JSON.stringify(item.arguments, null, 2))));
        if (item.content !== undefined && item.content.length > 0) {
          const renderedParts = item.content
            .map((part) => (part.type === "text" ? part.text : `[image: ${part.mimeType}]`))
            .join("\n")
            .trim();
          if (renderedParts !== "") {
            lines.push("");
            lines.push(fencedCodeBlock("text", escapeDetailsTags(renderedParts)));
          }
        }
        lines.push("");
        lines.push("</details>");
        lines.push("");
      } else if (item.type === "planProposal") {
        lines.push(`### Plan: ${collapseHeading(item.title)} (${item.status})`);
        lines.push("");
        lines.push(item.markdown);
        lines.push("");
      } else if (item.type === "executorMessage") {
        const agentLabel = collapseHeading(item.executor.name ?? item.executor.kind);
        lines.push(`### Assistant (\`${agentLabel}\`)`);
        lines.push("");
        if (includeThinking && item.thinking !== undefined && item.thinking.trim() !== "") {
          lines.push("<details>");
          lines.push("<summary>Thinking</summary>");
          lines.push("");
          lines.push(escapeDetailsTags(item.thinking.trim()));
          lines.push("");
          lines.push("</details>");
          lines.push("");
        }
        if (item.text.trim() !== "") {
          lines.push(item.text);
          lines.push("");
        }
        if (item.error !== undefined) {
          lines.push(`> Error: ${item.error}`);
          lines.push("");
        }
      } else if (item.type === "executorActivity") {
        if (!includeToolOutputs) continue;
        lines.push("<details>");
        lines.push(
          `<summary>Activity (${escapeHtml(item.kind)}): ${escapeHtml(item.title)} (${escapeHtml(item.status)})</summary>`,
        );
        lines.push("");
        if (item.detail !== undefined && item.detail.trim() !== "") {
          lines.push(escapeDetailsTags(item.detail.trim()));
          lines.push("");
        }
        if (item.output !== undefined && item.output.trim() !== "") {
          lines.push(fencedCodeBlock("text", escapeDetailsTags(item.output)));
          lines.push("");
        }
        lines.push("</details>");
        lines.push("");
      }
    }

    appendCompactionsAfter(turn.id);
  }

  const datePrefix = new Date(summary.createdAt).toISOString().slice(0, 10);
  return {
    markdown: `${lines.join("\n").trimEnd()}\n`,
    suggestedFilename: `${datePrefix}-${sanitizeFilename(title)}.md`,
  };
}
