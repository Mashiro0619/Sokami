// Pure tool-run grouping & summary logic for conversation turns (zero React imports):
// - Thinking blocks ALWAYS stay outside tool folds as explicit reasoning milestones.
// - Consecutive completed tool calls between thinking blocks fold cleanly into one row:
//   * same-category runs (`read`, `shell`, `edit`) get concise category summaries;
//   * multi-category settled runs between thoughts fold into one combined summary row (with inner sub-groups when expanded).
// - Running, errored, denied, interrupted, or diagnostic-bearing tool calls never get hidden inside a fold.

import type { ItemId } from "@sokami/contracts";
import type { TurnView } from "@sokami/desktop-sessions";
import type { AssistantMessageItem, Item, SessionMarker, ToolCallItem } from "@sokami/host-sessions/protocol";

export type ToolGroupKind = "read" | "shell" | "edit" | "mixed";

export interface ToolBatchStats {
  readonly count: number;
  readonly readCount: number;
  readonly searchCount: number;
  readonly shellCount: number;
  readonly editCallCount: number;
  readonly editFileCount: number;
  readonly otherToolCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly totalDurationMs: number;
}

export type ToolBatchSubEntry =
  | { readonly kind: "item"; readonly item: ToolCallItem }
  | {
      readonly kind: "subGroup";
      readonly groupKind: "read" | "shell" | "edit";
      readonly key: string;
      readonly items: readonly ToolCallItem[];
      readonly stats: ToolBatchStats;
    };

export type TraceEntry =
  | { readonly kind: "item"; readonly item: Item }
  | {
      readonly kind: "toolBatch";
      readonly groupKind: ToolGroupKind;
      readonly key: string;
      readonly items: readonly ToolCallItem[];
      /** Populated when `groupKind === "mixed"` so expanding reveals grouped same-category runs cleanly. */
      readonly subEntries: readonly ToolBatchSubEntry[];
      readonly stats: ToolBatchStats;
    };

export type RenderSegment =
  | { readonly kind: "single"; readonly item: Item }
  | { readonly kind: "trace"; readonly key: string; readonly entries: readonly TraceEntry[] }
  | { readonly kind: "markers"; readonly key: string; readonly markers: readonly SessionMarker[] };

const READ_TOOL_NAMES = new Set(["read", "list", "glob", "grep"]);
const SHELL_TOOL_NAMES = new Set(["shell", "shell_status", "shell_wait", "shell_kill"]);
const EDIT_TOOL_NAMES = new Set(["edit", "write"]);

function isInvisibleToolOnlyAssistant(item: Item | undefined): boolean {
  return (
    item !== undefined &&
    item.type === "assistantMessage" &&
    item.error === undefined &&
    !item.blocks.some((block) => block !== undefined && block.type !== "toolCall")
  );
}

function isThinkingOnlyAssistant(item: Item): item is AssistantMessageItem {
  return (
    item.type === "assistantMessage" &&
    item.error === undefined &&
    item.blocks.some((block) => block !== undefined && block.type === "thinking") &&
    item.blocks.every((block) => block === undefined || block.type === "thinking" || block.type === "toolCall")
  );
}

function isTraceItem(item: Item): boolean {
  return item.type === "toolCall" || isThinkingOnlyAssistant(item);
}

export function singleCategoryOf(toolName: string): "read" | "shell" | "edit" | null {
  if (READ_TOOL_NAMES.has(toolName)) return "read";
  if (SHELL_TOOL_NAMES.has(toolName)) return "shell";
  if (EDIT_TOOL_NAMES.has(toolName)) return "edit";
  return null;
}

function hasInlineDiagnostics(item: ToolCallItem): boolean {
  const raw = item.details?.diagnostics;
  return Array.isArray(raw) && raw.length > 0;
}

/** Whether a tool call is clean and completed enough to fold into a contiguous tool batch between thoughts. */
function isFoldableTool(item: Item | undefined, turnRunning: boolean): item is ToolCallItem {
  if (item === undefined || item.type !== "toolCall") return false;
  if (item.status !== "completed" || item.isError === true) return false;
  // Interactive user prompts and plan proposals always stay standalone.
  if (item.toolName === "ask_user" || item.toolName === "propose_plan") return false;
  // Edits with inline diagnostics stay visible rather than hidden in a fold.
  if (EDIT_TOOL_NAMES.has(item.toolName) && hasInlineDiagnostics(item)) return false;
  // Keep backgrounded shell launches ungrouped while the turn is actively running.
  if (SHELL_TOOL_NAMES.has(item.toolName) && turnRunning && item.details?.backgrounded === true) return false;
  return true;
}

function extractToolFilePath(item: ToolCallItem): string | null {
  const fromDetails = typeof item.details?.path === "string" ? item.details.path.trim() : "";
  if (fromDetails !== "") return fromDetails.replaceAll("\\", "/").toLowerCase();
  const fromArgs = typeof item.arguments.path === "string" ? item.arguments.path.trim() : "";
  if (fromArgs !== "") return fromArgs.replaceAll("\\", "/").toLowerCase();
  return null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function computeBatchStats(items: readonly ToolCallItem[]): ToolBatchStats {
  let readCount = 0;
  let searchCount = 0;
  let shellCount = 0;
  let editCallCount = 0;
  let otherToolCount = 0;
  let addedLines = 0;
  let removedLines = 0;
  let totalDurationMs = 0;
  const editedFiles = new Set<string>();

  for (const item of items) {
    if (item.toolName === "read") {
      readCount += 1;
    } else if (READ_TOOL_NAMES.has(item.toolName)) {
      searchCount += 1;
    } else if (SHELL_TOOL_NAMES.has(item.toolName)) {
      shellCount += 1;
    } else if (EDIT_TOOL_NAMES.has(item.toolName)) {
      editCallCount += 1;
      const p = extractToolFilePath(item);
      if (p !== null) editedFiles.add(p);
      addedLines += num(item.details?.addedLines);
      removedLines += num(item.details?.removedLines);
    } else {
      otherToolCount += 1;
    }
    if (typeof item.durationMs === "number" && item.durationMs > 0) {
      totalDurationMs += item.durationMs;
    }
  }

  return {
    count: items.length,
    readCount,
    searchCount,
    shellCount,
    editCallCount,
    editFileCount: editedFiles.size > 0 ? editedFiles.size : editCallCount,
    otherToolCount,
    addedLines,
    removedLines,
    totalDurationMs,
  };
}

function resolveBatchKind(items: readonly ToolCallItem[]): ToolGroupKind {
  const first = items[0];
  if (first === undefined) return "mixed";
  const firstCat = singleCategoryOf(first.toolName);
  if (firstCat === null) return "mixed";
  return items.every((item) => singleCategoryOf(item.toolName) === firstCat) ? firstCat : "mixed";
}

function buildMixedSubEntries(items: readonly ToolCallItem[]): ToolBatchSubEntry[] {
  const out: ToolBatchSubEntry[] = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i];
    if (cur === undefined) {
      i += 1;
      continue;
    }
    const cat = singleCategoryOf(cur.toolName);
    if (cat !== null) {
      const run: ToolCallItem[] = [cur];
      let j = i + 1;
      while (j < items.length) {
        const next = items[j];
        if (next === undefined || singleCategoryOf(next.toolName) !== cat) break;
        run.push(next);
        j += 1;
      }
      if (run.length >= 2) {
        out.push({
          kind: "subGroup",
          groupKind: cat,
          key: `sub:${cat}:${run[0]?.id ?? i}`,
          items: run,
          stats: computeBatchStats(run),
        });
        i = j;
        continue;
      }
    }
    out.push({ kind: "item", item: cur });
    i += 1;
  }
  return out;
}

/**
 * Groups turn items into visual segments:
 * - Every `thinking` block breaks out of tool folding and stands as its own top-level milestone row.
 * - Contiguous clean completed tool calls between thoughts collapse into one batch row (`read`, `shell`, `edit`, or `mixed`).
 * - A trailing mixed tool batch stays uncollapsed while the turn is still running (or failed/interrupted without reply),
 *   while consecutive same-category completed runs (`read`, `shell`, `edit`) fold immediately.
 */
export function groupTurnItems(
  items: readonly (Item | undefined)[],
  turnStatus: TurnView["status"] = "completed",
  inlineMarkers: readonly SessionMarker[] = [],
): RenderSegment[] {
  const turnRunning = turnStatus === "running";
  const markersByItem = new Map<ItemId, SessionMarker[]>();
  const consumed = new Set<number>();
  for (const marker of inlineMarkers) {
    if (marker.afterItemId === null) continue;
    const list = markersByItem.get(marker.afterItemId);
    if (list !== undefined) list.push(marker);
    else markersByItem.set(marker.afterItemId, [marker]);
  }

  const rawSegments: (
    | { readonly kind: "single"; readonly item: Item }
    | { readonly kind: "trace"; readonly key: string; readonly items: Item[] }
    | { readonly kind: "markers"; readonly key: string; readonly markers: SessionMarker[] }
  )[] = [];

  const pushMarkers = (list: readonly SessionMarker[]): void => {
    if (list.length === 0) return;
    const prev = rawSegments.at(-1);
    if (prev?.kind === "markers") {
      prev.markers.push(...list);
    } else {
      rawSegments.push({ kind: "markers", key: `markers:${list[0]?.seq ?? 0}`, markers: [...list] });
    }
  };

  for (const item of items) {
    if (item === undefined) continue;
    if (!isInvisibleToolOnlyAssistant(item)) {
      if (isTraceItem(item)) {
        const prev = rawSegments.at(-1);
        if (prev?.kind === "trace") {
          prev.items.push(item);
        } else {
          rawSegments.push({ kind: "trace", key: `trace:${item.id}`, items: [item] });
        }
      } else {
        rawSegments.push({ kind: "single", item });
      }
    }
    const anchored = markersByItem.get(item.id);
    if (anchored !== undefined) {
      for (const m of anchored) consumed.add(m.seq);
      pushMarkers(anchored);
    }
  }

  // Defensive fallback: never silently drop an inline marker whose anchor item wasn't in `items` yet.
  const leftover = inlineMarkers.filter((m) => !consumed.has(m.seq));
  if (leftover.length > 0) pushMarkers(leftover);

  return rawSegments.map((raw, segIdx) => {
    if (raw.kind !== "trace") return raw;

    const hasFollowingSegment = segIdx < rawSegments.length - 1;
    const entries: TraceEntry[] = [];
    let i = 0;

    while (i < raw.items.length) {
      const current = raw.items[i];
      if (current === undefined) {
        i += 1;
        continue;
      }

      // Thinking blocks ALWAYS stand outside tool folds!
      if (!isFoldableTool(current, turnRunning)) {
        entries.push({ kind: "item", item: current });
        i += 1;
        continue;
      }

      // Collect the full contiguous run of foldable tool calls before the next thinking block / non-foldable tool.
      const run: ToolCallItem[] = [current];
      let j = i + 1;
      while (j < raw.items.length) {
        const next = raw.items[j];
        if (!isFoldableTool(next, turnRunning)) break;
        run.push(next);
        j += 1;
      }

      if (run.length === 1) {
        entries.push({ kind: "item", item: current });
        i = j;
        continue;
      }

      const groupKind = resolveBatchKind(run);
      const nextItem = raw.items[j];
      const followedByThinking = nextItem !== undefined && isThinkingOnlyAssistant(nextItem);
      const reachesSegmentEnd = j === raw.items.length;
      const runIsSettled =
        followedByThinking || (reachesSegmentEnd && hasFollowingSegment) || turnStatus === "completed";

      if (groupKind !== "mixed") {
        entries.push({
          kind: "toolBatch",
          groupKind,
          key: `grp:${groupKind}:${run[0]?.id ?? i}`,
          items: run,
          subEntries: run.map((item) => ({ kind: "item", item })),
          stats: computeBatchStats(run),
        });
      } else if (runIsSettled) {
        entries.push({
          kind: "toolBatch",
          groupKind: "mixed",
          key: `grp:mixed:${run[0]?.id ?? i}`,
          items: run,
          subEntries: buildMixedSubEntries(run),
          stats: computeBatchStats(run),
        });
      } else {
        // Live trailing mixed run before any thinking/reply: still group consecutive same-category sub-runs cleanly.
        for (const sub of buildMixedSubEntries(run)) {
          if (sub.kind === "subGroup") {
            entries.push({
              kind: "toolBatch",
              groupKind: sub.groupKind,
              key: `grp:${sub.groupKind}:${sub.items[0]?.id ?? i}`,
              items: sub.items,
              subEntries: sub.items.map((item) => ({ kind: "item", item })),
              stats: sub.stats,
            });
          } else {
            entries.push({ kind: "item", item: sub.item });
          }
        }
      }

      i = j;
    }

    return { kind: "trace", key: raw.key, entries };
  });
}
