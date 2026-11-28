// Pure helper functions for resolving the active root session and its descendant subagent list. No React, no Cordis.

import type { ModelId, SessionId } from "@sokami/contracts";
import type { ReasoningLevel } from "@sokami/host-models/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";

export type SubagentListStatus = "running" | "awaiting_approval" | "completed" | "failed" | "interrupted" | "idle";

export interface DescendantSubagentEntry {
  readonly sessionId: SessionId;
  readonly parentSessionId: SessionId;
  /** Role of the immediate parent when nested deeper than depth 1 (`parentSessionId !== rootSessionId`). */
  readonly parentRole?: string;
  readonly role: string;
  readonly title: string;
  /** Cleaned preview text: prefers final assistant reply when present, otherwise task title without `[role]` prefix. */
  readonly preview?: string;
  readonly status: SubagentListStatus;
  readonly pendingApprovalCount: number;
  readonly modelId: ModelId | null;
  readonly modelName?: string;
  readonly reasoning: ReasoningLevel | null;
  readonly branch?: string;
  readonly lastActivityAt: number;
}

const MAX_PREVIEW_CHARS = 240;

/** Removes a redundant leading `[role]` prefix (e.g. `[coder] Fix tests` -> `Fix tests`). */
export function stripLeadingRolePrefix(text: string, role: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const cleanRole = role.trim();
  if (cleanRole !== "") {
    const escaped = cleanRole.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stripped = trimmed.replace(new RegExp(`^\\[${escaped}\\]\\s*`, "i"), "").trim();
    if (stripped.toLowerCase() === cleanRole.toLowerCase()) return "";
    return stripped;
  }
  return trimmed.replace(/^\[[^\]]{1,64}\]\s*/, "").trim();
}

/** Collapses Markdown formatting and line breaks into a clean single-paragraph card preview. */
export function cleanPreviewText(raw: string): string {
  const plain = raw
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= MAX_PREVIEW_CHARS) return plain;
  return `${plain.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`;
}

/** Chooses the highest-signal preview for a subagent list card: outcome reply first, else de-prefixed task title. */
export function resolveSubagentPreview(input: {
  readonly role: string;
  readonly title: string;
  readonly lastReplyPreview?: string;
}): string | undefined {
  if (input.lastReplyPreview !== undefined && input.lastReplyPreview.trim() !== "") {
    const cleaned = cleanPreviewText(input.lastReplyPreview);
    if (cleaned !== "") return cleaned;
  }
  const cleanedTitle = cleanPreviewText(stripLeadingRolePrefix(input.title, input.role));
  return cleanedTitle === "" ? undefined : cleanedTitle;
}

/** Walks up `parentSessionId` with cycle protection to find the root main session owning a conversation family. */
export function resolveRootSessionId(
  sessionId: SessionId | null,
  sessions: readonly SessionSummary[],
): SessionId | null {
  if (sessionId === null) return null;
  const byId = new Map<SessionId, SessionSummary>();
  for (const s of sessions) byId.set(s.id, s);
  const visited = new Set<SessionId>();
  let cursor: SessionId = sessionId;
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const parentId = byId.get(cursor)?.parentSessionId;
    if (parentId === undefined || !byId.has(parentId)) break;
    cursor = parentId;
  }
  return cursor;
}

function statusFromSummary(summary: SessionSummary | undefined): SubagentListStatus {
  const st = summary?.lastTurn?.status;
  if (st === "running") return "running";
  if (st === "completed") return "completed";
  if (st === "failed") return "failed";
  if (st === "interrupted") return "interrupted";
  return "idle";
}

function statusRank(status: SubagentListStatus): number {
  if (status === "awaiting_approval") return 0;
  if (status === "running") return 1;
  return 2;
}

/**
 * Collects every descendant subagent of `rootSessionId`, merging live `subagents/list` metadata with
 * `sessions` summaries so nested subagents, active statuses, and newly spawned sessions all appear immediately.
 */
export function collectDescendantSubagents(
  rootSessionId: SessionId | null,
  sessions: readonly SessionSummary[],
  subagentsInfo: readonly SubagentInfo[],
): readonly DescendantSubagentEntry[] {
  if (rootSessionId === null) return [];

  const summaryById = new Map<SessionId, SessionSummary>();
  for (const s of sessions) summaryById.set(s.id, s);
  const infoById = new Map<SessionId, SubagentInfo>();
  for (const info of subagentsInfo) infoById.set(info.sessionId, info);

  const family = new Set<SessionId>([rootSessionId]);
  const parentOf = new Map<SessionId, SessionId>();

  let grew = true;
  while (grew) {
    grew = false;
    for (const s of sessions) {
      if (
        s.kind === "subagent" &&
        s.parentSessionId !== undefined &&
        family.has(s.parentSessionId) &&
        !family.has(s.id)
      ) {
        family.add(s.id);
        parentOf.set(s.id, s.parentSessionId);
        grew = true;
      }
    }
    for (const info of subagentsInfo) {
      if (family.has(info.parentSessionId) && !family.has(info.sessionId)) {
        family.add(info.sessionId);
        parentOf.set(info.sessionId, info.parentSessionId);
        grew = true;
      }
    }
  }

  const entries: DescendantSubagentEntry[] = [];
  for (const id of family) {
    if (id === rootSessionId) continue;
    const summary = summaryById.get(id);
    const info = infoById.get(id);
    const parentId: SessionId = info?.parentSessionId ?? summary?.parentSessionId ?? parentOf.get(id) ?? rootSessionId;
    const role = info?.role.trim() || summary?.agentRole?.trim() || summary?.title.trim() || "";
    const title = summary?.title.trim() || info?.title.trim() || "";
    const status: SubagentListStatus = info?.status ?? statusFromSummary(summary);
    const branch = info?.worktree?.branch ?? summary?.worktree?.branch;
    const modelName = info?.modelName.trim() || undefined;
    let parentRole: string | undefined;
    if (parentId !== rootSessionId) {
      const parentInfo = infoById.get(parentId);
      const parentSummary = summaryById.get(parentId);
      const resolved = parentInfo?.role.trim() || parentSummary?.agentRole?.trim() || parentSummary?.title.trim();
      if (resolved !== undefined && resolved !== "") parentRole = resolved;
    }

    const preview = resolveSubagentPreview({
      role,
      title,
      ...(info?.lastReplyPreview === undefined ? {} : { lastReplyPreview: info.lastReplyPreview }),
    });

    entries.push({
      sessionId: id,
      parentSessionId: parentId,
      ...(parentRole === undefined ? {} : { parentRole }),
      role,
      title,
      ...(preview === undefined ? {} : { preview }),
      status,
      pendingApprovalCount: info?.pendingApprovalCount ?? 0,
      modelId: summary?.modelId ?? info?.modelId ?? null,
      ...(modelName === undefined ? {} : { modelName }),
      reasoning: summary?.reasoning ?? info?.reasoning ?? null,
      ...(branch === undefined ? {} : { branch }),
      lastActivityAt: summary?.lastActivityAt ?? info?.lastActivityAt ?? 0,
    });
  }

  entries.sort(
    (a, b) =>
      statusRank(a.status) - statusRank(b.status) ||
      b.lastActivityAt - a.lastActivityAt ||
      (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0),
  );
  return entries;
}

/** Validates that a persisted/requested subagent param still belongs to the active root session's descendants. */
export function resolveSelectedSubagentId(
  paramSessionId: unknown,
  descendants: readonly DescendantSubagentEntry[],
): SessionId | null {
  if (typeof paramSessionId !== "string" || paramSessionId === "") return null;
  const match = descendants.find((item) => item.sessionId === paramSessionId);
  return match?.sessionId ?? null;
}
