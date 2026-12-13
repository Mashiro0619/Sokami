// Pure summary & formatting helpers for tool call items in the conversation timeline.

import type { Translate } from "@sokami/desktop-i18n";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";
import { formatCompactTokens, formatExactTokens } from "@sokami/ui-desktop/lib/format";

export { formatCompactTokens, formatExactTokens };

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

/** Billed token breakdown persisted for a Guardian auto-review call. */
export interface GuardianUsageInfo {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  /** Disjoint billed total (`input + cacheRead + cacheWrite + output`; never double-counts `reasoningTokens`). */
  readonly totalTokens: number;
}

/** Structured Guardian auto-review verdict persisted on `ToolCallItem.details.guardian`. */
export interface GuardianReviewInfo {
  readonly verdict: "approved" | "denied" | "fallback";
  readonly riskLevel: "low" | "medium" | "high" | "critical";
  readonly userAuthorization: "unknown" | "low" | "medium" | "high";
  readonly rationale: string;
  readonly circuitTripped: boolean;
  readonly manualDecision?: "allow" | "deny";
  readonly modelName?: string;
  readonly usage?: GuardianUsageInfo;
}

function posFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseGuardianUsage(raw: unknown): GuardianUsageInfo | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens = posFinite(obj.inputTokens);
  const outputTokens = posFinite(obj.outputTokens);
  const cacheReadTokens = posFinite(obj.cacheReadTokens);
  const cacheWriteTokens = posFinite(obj.cacheWriteTokens);
  const reasoningTokens = posFinite(obj.reasoningTokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens <= 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

/** Formats a compact human-readable token breakdown line for a Guardian review tooltip. */
export function formatGuardianUsageDetail(usage: GuardianUsageInfo, t: Translate): string {
  const parts: string[] = [t("tools.guardian.usageInput", { count: formatExactTokens(usage.inputTokens) })];
  if (usage.cacheReadTokens > 0) {
    parts.push(t("tools.guardian.usageCacheRead", { count: formatExactTokens(usage.cacheReadTokens) }));
  }
  if (usage.cacheWriteTokens > 0) {
    parts.push(t("tools.guardian.usageCacheWrite", { count: formatExactTokens(usage.cacheWriteTokens) }));
  }
  parts.push(t("tools.guardian.usageOutput", { count: formatExactTokens(usage.outputTokens) }));
  return parts.join(" · ");
}

/** Extracts persisted Guardian auto-review metadata from a tool call's `details`, or `null` if not Guardian-reviewed. */
export function extractGuardianReview(item: ToolCallItem): GuardianReviewInfo | null {
  const raw = item.details?.guardian;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const verdict = obj.verdict;
  if (verdict !== "approved" && verdict !== "denied" && verdict !== "fallback") return null;
  const riskLevel =
    obj.riskLevel === "low" || obj.riskLevel === "medium" || obj.riskLevel === "high" || obj.riskLevel === "critical"
      ? obj.riskLevel
      : "medium";
  const userAuthorization =
    obj.userAuthorization === "unknown" ||
    obj.userAuthorization === "low" ||
    obj.userAuthorization === "medium" ||
    obj.userAuthorization === "high"
      ? obj.userAuthorization
      : "unknown";
  const rationale = str(obj.rationale).trim();
  const manualDecision =
    obj.manualDecision === "allow" || obj.manualDecision === "deny" ? obj.manualDecision : undefined;
  const modelNameRaw = str(obj.modelName).trim();
  const modelName = modelNameRaw === "" ? undefined : modelNameRaw;
  const usage = parseGuardianUsage(obj.usage);
  return {
    verdict,
    riskLevel,
    userAuthorization,
    rationale,
    circuitTripped: obj.circuitTripped === true,
    ...(manualDecision === undefined ? {} : { manualDecision }),
    ...(modelName === undefined ? {} : { modelName }),
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Extracts the complete shell command string for a `shell` tool call, or `null` for other tools / blank commands. */
export function extractShellCommand(item: ToolCallItem): string | null {
  if (item.toolName !== "shell") return null;
  const raw = str(item.details?.command) || str(item.arguments.command);
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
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
        if (offset === end) return t("tools.summary.readLine", { path, offset });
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
        return t("tools.summary.grepHits", {
          pattern,
          count: matches,
          files: t("tools.summary.grepFiles", { count: files }),
        });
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
      const command = clip(str(details?.command) || str(args.command), 120);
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
    case "todo_write": {
      const raw = Array.isArray(details?.todos) ? details.todos : Array.isArray(args.todos) ? args.todos : null;
      if (raw !== null && raw.length === 0) return t("tools.todo.cleared");
      if (raw !== null) {
        const done = raw.filter(
          (entry) =>
            typeof entry === "object" && entry !== null && (entry as { status?: unknown }).status === "completed",
        ).length;
        return t("tools.todo.updated", { progress: t("tools.todo.progress", { done, total: raw.length }) });
      }
      return t("tools.name.todoWrite");
    }
    case "spawn_agent": {
      const role = str(details?.role) || str(args.role) || t("tools.subagent.defaultRole");
      if (item.status === "running") return t("tools.subagent.starting", { role });
      if (item.status === "error" || item.isError) return t("tools.subagent.startFailed", { role });
      return t("tools.subagent.started", { role });
    }
    case "send_agent_message": {
      const role = str(details?.role) || str(args.agentSessionId) || t("tools.subagent.defaultRole");
      if (item.status === "running") return t("tools.subagent.sending", { role });
      if (item.status === "error" || item.isError) return t("tools.subagent.sendFailed", { role });
      return t("tools.subagent.sent", { role });
    }
    case "wait_agents": {
      if (item.status === "running") return t("tools.subagent.waiting");
      if (details?.steered === true) return t("tools.subagent.waitSteered");
      if (details?.aborted === true || item.status === "interrupted") return t("tools.subagent.waitAborted");
      if (details?.timedOut === true) return t("tools.subagent.waitTimedOut");
      return t("tools.subagent.waited");
    }
    case "stop_agent": {
      const role = str(details?.role) || str(args.agentSessionId) || t("tools.subagent.defaultRole");
      if (item.status === "running") return t("tools.subagent.stopping", { role });
      if (item.status === "error" || item.isError) return t("tools.subagent.stopFailed", { role });
      return t("tools.subagent.stopped", { role });
    }
    case "read_agent_result":
      return t(
        item.isError
          ? "tools.subagent.resultFailed"
          : item.status === "running"
            ? "tools.subagent.readingResult"
            : "tools.subagent.readResult",
      );
    case "list_agents": {
      if (item.status === "running") return t("tools.subagent.listing");
      const count = num(details?.count);
      if (count !== undefined && count > 0) return t("tools.subagent.listed", { count });
      return t("tools.subagent.listedEmpty");
    }
    default:
      return `${item.toolName}(${clip(JSON.stringify(args), 56)})`;
  }
}

export const SUBAGENT_TOOL_NAMES = new Set([
  "spawn_agent",
  "send_agent_message",
  "wait_agents",
  "stop_agent",
  "list_agents",
]);

export interface WaitAgentSnapshot {
  readonly agentSessionId: string;
  readonly role: string;
  readonly status: string;
  readonly branch?: string;
  readonly summary?: string;
}

export interface ParsedWaitResult {
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly steered: boolean;
  readonly agents: readonly WaitAgentSnapshot[];
}

function parseAgentsArray(raw: unknown): WaitAgentSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: WaitAgentSnapshot[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    const agentSessionId = str(obj.agentSessionId).trim() || str(obj.sessionId).trim();
    const role = str(obj.role).trim();
    const status = str(obj.status).trim();
    if (agentSessionId === "" && role === "") continue;
    const branch = str(obj.branch).trim();
    const summary = str(obj.summary).trim();
    out.push({
      agentSessionId,
      role: role || agentSessionId,
      status: status || "completed",
      ...(branch === "" ? {} : { branch }),
      ...(summary === "" ? {} : { summary }),
    });
  }
  return out;
}

/** Extracts structured `wait_agents` result from `item.details` or falls back to JSON `item.content`. */
export function parseWaitAgentsResult(item: ToolCallItem): ParsedWaitResult {
  const details = item.details;
  if (details !== undefined && Array.isArray(details.agents)) {
    return {
      timedOut: details.timedOut === true,
      aborted: details.aborted === true,
      steered: details.steered === true,
      agents: parseAgentsArray(details.agents),
    };
  }
  const rawText = extractToolText(item).trim();
  if (rawText.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      return {
        timedOut: parsed.timedOut === true,
        aborted: parsed.aborted === true,
        steered: parsed.steered === true,
        agents: parseAgentsArray(parsed.agents),
      };
    } catch {
      // Plain text message such as "No active matching subagents to wait for."
    }
  }
  return {
    timedOut: false,
    aborted: item.status === "interrupted",
    steered: false,
    agents: [],
  };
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
