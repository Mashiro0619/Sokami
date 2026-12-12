// Pure two-level trace grouping & summary logic for conversation turns (zero React imports):
// 1. Groups consecutive completed same-category tool calls (`read`, `shell`, `edit`) inside a trace.
// 2. Includes thinking rows (both intermediate thinking-only steps and leading thinking blocks of a reply following
//    a trace) inside the trace segment so settled multi-step work auto-collapses into one clean summary row.
// 3. Preserves inline switch markers around trace segments and never swallows interactive `ask_user` / `propose_plan` cards.

import type { ItemId } from "@sokami/contracts";
import type { TurnView } from "@sokami/desktop-sessions";
import type { AssistantMessageItem, Item, SessionMarker, ToolCallItem } from "@sokami/host-sessions/protocol";
import { thinkingInProgress } from "./turn-view.ts";

export type ToolGroupKind = "read" | "shell" | "edit";

export type ItemRenderMode = "all" | "leadingThinkingOnly" | "withoutLeadingThinking";

export interface ToolGroupStats {
  readonly count: number;
  readonly readCount: number;
  readonly searchCount: number;
  readonly fileCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly totalDurationMs: number;
}

export type TraceEntry =
  | { readonly kind: "item"; readonly item: Item; readonly renderMode: ItemRenderMode }
  | {
      readonly kind: "toolGroup";
      readonly groupKind: ToolGroupKind;
      readonly key: string;
      readonly items: readonly ToolCallItem[];
      readonly stats: ToolGroupStats;
    };

export interface TraceSegmentSummary {
  readonly totalSteps: number;
  readonly thinkingCount: number;
  readonly readCount: number;
  readonly searchCount: number;
  readonly shellCount: number;
  readonly editFileCount: number;
  readonly editCallCount: number;
  readonly otherToolCount: number;
  readonly errorCount: number;
  readonly hasRunning: boolean;
  readonly totalDurationMs: number;
}

export type RenderSegment =
  | { readonly kind: "single"; readonly item: Item; readonly renderMode: ItemRenderMode }
  | {
      readonly kind: "collab";
      readonly key: string;
      readonly items: readonly ToolCallItem[];
    }
  | {
      readonly kind: "trace";
      readonly key: string;
      readonly entries: readonly TraceEntry[];
      readonly summary: TraceSegmentSummary;
      /** True when this multi-step trace is settled and should fold into one summary row by default. */
      readonly shouldAutoCollapse: boolean;
    }
  | { readonly kind: "markers"; readonly key: string; readonly markers: readonly SessionMarker[] };

const READ_TOOL_NAMES = new Set(["read", "list", "glob", "grep"]);
const SHELL_TOOL_NAMES = new Set(["shell", "shell_status", "shell_wait", "shell_kill"]);
const EDIT_TOOL_NAMES = new Set(["edit", "write"]);
const STANDALONE_TOOL_NAMES = new Set(["ask_user", "propose_plan"]);
const COLLAB_TOOL_NAMES = new Set(["spawn_agent", "send_agent_message", "wait_agents", "stop_agent", "list_agents"]);

function isCollabToolItem(item: Item): item is ToolCallItem {
  return item.type === "toolCall" && COLLAB_TOOL_NAMES.has(item.toolName);
}

/** True when a thinking block is actually visible in the UI (active, redacted, or non-whitespace). */
export function isVisibleThinkingBlock(
  item: AssistantMessageItem,
  block: AssistantMessageItem["blocks"][number] | undefined,
): boolean {
  if (block === undefined || block.type !== "thinking") return false;
  return thinkingInProgress(item, block) || block.redacted === true || block.text.trim() !== "";
}

/** True when a text block is visible (non-whitespace, or the streaming trailing text block). */
export function isVisibleTextBlock(
  item: AssistantMessageItem,
  block: AssistantMessageItem["blocks"][number] | undefined,
  index: number,
): boolean {
  if (block === undefined || block.type !== "text") return false;
  return block.text.trim() !== "" || (item.completedAt === undefined && index === item.blocks.length - 1);
}

/** Index of the first visible text block in an assistant message, or `-1` when none exists. */
export function firstVisibleTextIndex(item: AssistantMessageItem): number {
  return item.blocks.findIndex((block, index) => isVisibleTextBlock(item, block, index));
}

function isInvisibleToolOnlyAssistant(item: Item | undefined): boolean {
  return (
    item !== undefined &&
    item.type === "assistantMessage" &&
    item.error === undefined &&
    !item.blocks.some((block, index) => isVisibleThinkingBlock(item, block) || isVisibleTextBlock(item, block, index))
  );
}

function isThinkingOnlyAssistant(item: Item): item is AssistantMessageItem {
  return (
    item.type === "assistantMessage" &&
    item.error === undefined &&
    item.blocks.some((block) => isVisibleThinkingBlock(item, block)) &&
    !item.blocks.some((block, index) => isVisibleTextBlock(item, block, index))
  );
}

/** True when an assistant reply starts with visible/active thinking block(s) before its first visible text block. */
function hasLeadingThinkingBeforeText(item: Item): item is AssistantMessageItem {
  if (item.type !== "assistantMessage" || item.error !== undefined) return false;
  const firstTextIdx = firstVisibleTextIndex(item);
  if (firstTextIdx <= 0) return false;
  for (let i = 0; i < firstTextIdx; i += 1) {
    if (isVisibleThinkingBlock(item, item.blocks[i])) return true;
  }
  return false;
}

function isTraceItem(item: Item): boolean {
  if (item.type === "toolCall") {
    return !STANDALONE_TOOL_NAMES.has(item.toolName) && !COLLAB_TOOL_NAMES.has(item.toolName);
  }
  return isThinkingOnlyAssistant(item);
}

export function toolGroupKindOf(toolName: string): ToolGroupKind | null {
  if (READ_TOOL_NAMES.has(toolName)) return "read";
  if (SHELL_TOOL_NAMES.has(toolName)) return "shell";
  if (EDIT_TOOL_NAMES.has(toolName)) return "edit";
  return null;
}

function hasInlineDiagnostics(item: ToolCallItem): boolean {
  const raw = item.details?.diagnostics;
  return Array.isArray(raw) && raw.length > 0;
}

function isGroupableTool(item: Item | undefined, turnRunning: boolean): item is ToolCallItem {
  if (item === undefined || item.type !== "toolCall") return false;
  if (item.status !== "completed" || item.isError === true) return false;
  const kind = toolGroupKindOf(item.toolName);
  if (kind === null) return false;
  // Keep edits with inline diagnostics visible rather than hidden inside an inner edit group.
  if (kind === "edit" && hasInlineDiagnostics(item)) return false;
  // Keep backgrounded shell launches ungrouped while the turn is running so users can spot/kill them directly.
  if (kind === "shell" && turnRunning && item.details?.backgrounded === true) return false;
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

/** Computes wall-clock tool execution span by merging overlapping `[start, end]` intervals for concurrent calls. */
function mergedToolWallClockMs(items: readonly ToolCallItem[]): number {
  const intervals: [number, number][] = [];
  let unanchoredMs = 0;

  for (const item of items) {
    const dur = typeof item.durationMs === "number" && item.durationMs > 0 ? item.durationMs : 0;
    const start = typeof item.startedAt === "number" && item.startedAt > 0 ? item.startedAt : 0;
    if (start > 0 && dur > 0) {
      intervals.push([start, start + dur]);
    } else if (start > 0 && typeof item.completedAt === "number" && item.completedAt > start) {
      intervals.push([start, item.completedAt]);
    } else if (dur > 0) {
      unanchoredMs += dur;
    }
  }

  if (intervals.length === 0) return unanchoredMs;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let merged = 0;
  let [curStart, curEnd] = intervals[0] ?? [0, 0];
  for (let i = 1; i < intervals.length; i += 1) {
    const next = intervals[i];
    if (next === undefined) continue;
    if (next[0] <= curEnd) {
      if (next[1] > curEnd) curEnd = next[1];
    } else {
      merged += curEnd - curStart;
      curStart = next[0];
      curEnd = next[1];
    }
  }
  merged += curEnd - curStart;
  return merged + unanchoredMs;
}

function computeGroupStats(items: readonly ToolCallItem[]): ToolGroupStats {
  let readCount = 0;
  let searchCount = 0;
  let addedLines = 0;
  let removedLines = 0;
  const files = new Set<string>();

  for (const item of items) {
    if (item.toolName === "read") {
      readCount += 1;
    } else if (READ_TOOL_NAMES.has(item.toolName)) {
      searchCount += 1;
    }
    if (EDIT_TOOL_NAMES.has(item.toolName)) {
      const p = extractToolFilePath(item);
      if (p !== null) files.add(p);
      addedLines += num(item.details?.addedLines);
      removedLines += num(item.details?.removedLines);
    }
  }

  return {
    count: items.length,
    readCount,
    searchCount,
    fileCount: files.size > 0 ? files.size : items.length,
    addedLines,
    removedLines,
    totalDurationMs: mergedToolWallClockMs(items),
  };
}

interface RawTraceItem {
  readonly item: Item;
  readonly renderMode: ItemRenderMode;
}

function computeTraceSummary(rawItems: readonly RawTraceItem[]): TraceSegmentSummary {
  let totalSteps = 0;
  let thinkingCount = 0;
  let readCount = 0;
  let searchCount = 0;
  let shellCount = 0;
  let editCallCount = 0;
  let otherToolCount = 0;
  let errorCount = 0;
  let hasRunning = false;
  let thinkingDurationMs = 0;
  const toolItems: ToolCallItem[] = [];
  const editedFiles = new Set<string>();

  for (const { item, renderMode } of rawItems) {
    if (item.type === "assistantMessage") {
      const firstTextIdx = renderMode === "leadingThinkingOnly" ? firstVisibleTextIndex(item) : -1;
      const limit = firstTextIdx === -1 ? item.blocks.length : firstTextIdx;
      for (let i = 0; i < limit; i += 1) {
        const block = item.blocks[i];
        if (block === undefined || block.type !== "thinking") continue;
        const active = thinkingInProgress(item, block);
        if (active) hasRunning = true;
        if (isVisibleThinkingBlock(item, block)) {
          thinkingCount += 1;
          totalSteps += 1;
          if (typeof block.durationMs === "number" && block.durationMs > 0) {
            thinkingDurationMs += block.durationMs;
          }
        }
      }
      continue;
    }

    if (item.type === "toolCall") {
      toolItems.push(item);
      totalSteps += 1;
      if (item.status === "running") {
        hasRunning = true;
      } else if (item.status === "error" || item.status === "denied" || item.status === "interrupted" || item.isError) {
        errorCount += 1;
      }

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
      } else {
        otherToolCount += 1;
      }
    }
  }

  return {
    totalSteps,
    thinkingCount,
    readCount,
    searchCount,
    shellCount,
    editFileCount: editedFiles.size > 0 ? editedFiles.size : editCallCount,
    editCallCount,
    otherToolCount,
    errorCount,
    hasRunning,
    totalDurationMs: thinkingDurationMs + mergedToolWallClockMs(toolItems),
  };
}

/**
 * Splits turn items into `single`, `trace`, and inline `markers` segments:
 * - Consecutive completed same-category tool calls (`read`, `shell`, `edit`) group inside a trace.
 * - Thinking steps (including leading thinking blocks of a reply right after a trace) fold together inside
 *   settled multi-step traces (`shouldAutoCollapse: true`) so completed work collapses into one clean row.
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
    | { readonly kind: "single"; readonly item: Item; readonly renderMode: ItemRenderMode }
    | { readonly kind: "collab"; readonly key: string; readonly items: ToolCallItem[] }
    | { readonly kind: "trace"; readonly key: string; readonly items: RawTraceItem[] }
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
    if (item.deferred) {
      rawSegments.push({ kind: "single", item, renderMode: "all" });
    } else if (!isInvisibleToolOnlyAssistant(item)) {
      const prev = rawSegments.at(-1);
      if (isCollabToolItem(item)) {
        if (prev?.kind === "collab") {
          prev.items.push(item);
        } else {
          rawSegments.push({ kind: "collab", key: `collab:${item.id}`, items: [item] });
        }
      } else if (isTraceItem(item)) {
        if (prev?.kind === "trace") {
          prev.items.push({ item, renderMode: "all" });
        } else {
          rawSegments.push({ kind: "trace", key: `trace:${item.id}`, items: [{ item, renderMode: "all" }] });
        }
      } else if (prev?.kind === "trace" && hasLeadingThinkingBeforeText(item)) {
        // Pull leading thinking block(s) of the reply right after a trace into that trace fold,
        // leaving only the text body in the following `single` segment.
        prev.items.push({ item, renderMode: "leadingThinkingOnly" });
        rawSegments.push({ kind: "single", item, renderMode: "withoutLeadingThinking" });
      } else {
        rawSegments.push({ kind: "single", item, renderMode: "all" });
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

  const lastWork = rawSegments.findLastIndex((seg) => seg.kind !== "markers");
  return rawSegments.map((raw, segIdx) => {
    if (raw.kind !== "trace") return raw;

    const entries: TraceEntry[] = [];
    let i = 0;

    while (i < raw.items.length) {
      const current = raw.items[i];
      if (current === undefined) {
        i += 1;
        continue;
      }

      if (current.renderMode === "all" && isGroupableTool(current.item, turnRunning)) {
        const groupKind = toolGroupKindOf(current.item.toolName);
        if (groupKind !== null) {
          const run: ToolCallItem[] = [current.item];
          let j = i + 1;
          while (j < raw.items.length) {
            const next = raw.items[j];
            if (
              next === undefined ||
              next.renderMode !== "all" ||
              !isGroupableTool(next.item, turnRunning) ||
              toolGroupKindOf(next.item.toolName) !== groupKind
            ) {
              break;
            }
            run.push(next.item);
            j += 1;
          }
          if (run.length >= 2) {
            entries.push({
              kind: "toolGroup",
              groupKind,
              key: `grp:${groupKind}:${run[0]?.id ?? i}`,
              items: run,
              stats: computeGroupStats(run),
            });
            i = j;
            continue;
          }
        }
      }

      entries.push({ kind: "item", item: current.item, renderMode: current.renderMode });
      i += 1;
    }

    const summary = computeTraceSummary(raw.items);
    // A trailing marker alone (without a subsequent reply or new trace segment) does not settle a running trace.
    const hasFollowingWorkOrReply = segIdx < lastWork;
    const isSettled = hasFollowingWorkOrReply || turnStatus !== "running";
    // Avoid double-wrapping a single 1-line step or a single already-collapsed same-category tool group.
    const shouldAutoCollapse = isSettled && !summary.hasRunning && entries.length >= 2 && summary.totalSteps >= 2;

    return {
      kind: "trace",
      key: raw.key,
      entries,
      summary,
      shouldAutoCollapse,
    };
  });
}
