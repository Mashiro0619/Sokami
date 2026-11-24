// What a turn shows below its items: the status line, its actions, and the grouping of retried turns.

import type { TurnView } from "@sokami/desktop-sessions";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import type { AssistantMessageItem, Item } from "@sokami/host-sessions/protocol";

/** After this long without any block the waiting line also says how long. */
export const WAITING_COUNT_AFTER_MS = 10_000;

/** A thinking block that has not got its `block.end` yet. */
export function thinkingInProgress(item: AssistantMessageItem, block: AssistantBlock): boolean {
  return (
    block.type === "thinking" &&
    item.completedAt === undefined &&
    block.durationMs === undefined &&
    block.redacted !== true
  );
}

/** Below this the desktop `i18n` words a duration as "under a second": words, not a number. */
const ONE_SECOND_MS = 1000;

/** What the row of a thinking block says. */
export type ThinkingLabel =
  | { readonly kind: "inProgress" }
  /** Ended without a duration: the turn was stopped or failed half way through the thinking. */
  | { readonly kind: "done" }
  /** A phrase of its own: put after "thought for", that duration would need a space between two words. */
  | { readonly kind: "underSecond" }
  | { readonly kind: "took"; readonly durationMs: number };

/** The wording of a thinking block's row. */
export function thinkingLabel(
  block: Extract<AssistantBlock, { type: "thinking" }>,
  inProgress: boolean,
): ThinkingLabel {
  if (inProgress) return { kind: "inProgress" };
  if (block.durationMs === undefined) return { kind: "done" };
  return block.durationMs < ONE_SECOND_MS ? { kind: "underSecond" } : { kind: "took", durationMs: block.durationMs };
}

/** The text blocks of the assistant messages, joined by a blank line; `null` without any text. */
export function replyText(items: readonly (Item | undefined)[]): string | null {
  const texts: string[] = [];
  for (const item of items) {
    if (item?.type !== "assistantMessage") continue;
    for (const block of item.blocks) if (block.type === "text" && block.text.trim() !== "") texts.push(block.text);
  }
  return texts.length === 0 ? null : texts.join("\n\n");
}

/** The text of the last assistant message that has any and is not part of a superseded turn. */
export function lastReplyText(
  turns: readonly TurnView[],
  getItem: (id: TurnView["itemIds"][number]) => Item | undefined,
): string | null {
  for (const turn of turns.toReversed()) {
    if (turn.superseded) continue;
    for (const itemId of turn.itemIds.toReversed()) {
      const text = replyText([getItem(itemId)]);
      if (text !== null) return text;
    }
  }
  return null;
}

/** The line at the end of a turn. */
export type StatusLine =
  /** Running, and the content itself shows it: a thinking block being received, or text with its caret. */
  | { readonly kind: "hidden" }
  /** Running without anything to show yet. `seconds` once the wait is long enough to count. */
  | { readonly kind: "waiting"; readonly seconds: number | null }
  /** Running as far as the interface knows, while the connection to the Host is down. */
  | { readonly kind: "disconnected" }
  | { readonly kind: "completed" }
  /** Interrupted by the user. */
  | { readonly kind: "stopped" }
  /** Interrupted by the Host going away. */
  | { readonly kind: "interrupted" }
  | { readonly kind: "failed" };

export interface TurnFooter {
  readonly line: StatusLine;
  /** The reply was cut off at the output limit. */
  readonly truncated: boolean;
  /** "Copy" is offered: the turn has reply text. */
  readonly copy: boolean;
  /** "Retry": only on the last turn, once it has ended; disabled without a connection. */
  readonly retry: "hidden" | "enabled" | "disabled";
  /** The model and the time taken, for a completed turn. */
  readonly info: { readonly item: AssistantMessageItem; readonly durationMs: number } | null;
}

export interface TurnFooterInput {
  turn: TurnView;
  /** The turn's items in order; an item that is not in the table yet is `undefined`. */
  items: readonly (Item | undefined)[];
  /** The turn is the last of the session. */
  last: boolean;
  connected: boolean;
  now: number;
}

function lastAssistant(items: readonly (Item | undefined)[]): AssistantMessageItem | undefined {
  return items.findLast((item) => item?.type === "assistantMessage");
}

function runningLine(input: TurnFooterInput): StatusLine {
  if (!input.connected) return { kind: "disconnected" };
  const item = lastAssistant(input.items);
  const block = item?.blocks.at(-1);
  if (item !== undefined && block !== undefined) {
    if (block.type === "text" || thinkingInProgress(item, block)) return { kind: "hidden" };
    // A thinking block that has ended: the reply is still to come.
    return { kind: "waiting", seconds: null };
  }
  const waited = input.now - input.turn.startedAt;
  return { kind: "waiting", seconds: waited > WAITING_COUNT_AFTER_MS ? Math.floor(waited / 1000) : null };
}

/** Works out what stands below a turn. */
export function turnFooter(input: TurnFooterInput): TurnFooter {
  const { turn, items } = input;
  const item = lastAssistant(items);
  const truncated = items.some((entry) => entry?.type === "assistantMessage" && entry.outcome === "truncated");
  if (turn.status === "running") {
    return { line: runningLine(input), truncated, copy: false, retry: "hidden", info: null };
  }
  const line: StatusLine =
    turn.status === "completed"
      ? { kind: "completed" }
      : turn.status === "failed"
        ? { kind: "failed" }
        : turn.interruptReason === "user"
          ? { kind: "stopped" }
          : { kind: "interrupted" };
  const retry = !input.last || turn.superseded ? "hidden" : input.connected ? "enabled" : "disabled";
  const info =
    turn.status === "completed" && item !== undefined && turn.completedAt !== undefined
      ? { item, durationMs: turn.completedAt - turn.startedAt }
      : null;
  return { line, truncated, copy: replyText(items) !== null, retry, info };
}

/** A turn as the conversation lists it, with the turns it replaced above it. */
export interface TurnEntry {
  readonly turn: TurnView;
  /** The retried turns this one stands for, oldest first: one row "retried N times". */
  readonly replaced: readonly TurnView[];
  /** The turn is the last of the session. */
  readonly last: boolean;
}

/** Groups each run of superseded turns with the turn that replaced it. */
export function turnEntries(turns: readonly TurnView[]): TurnEntry[] {
  const entries: TurnEntry[] = [];
  let replaced: TurnView[] = [];
  turns.forEach((turn, index) => {
    const last = index === turns.length - 1;
    // The last turn is never folded away, whatever it claims: something has to stand for the chain.
    if (turn.superseded && !last) {
      replaced.push(turn);
      return;
    }
    entries.push({ turn, replaced, last });
    replaced = [];
  });
  return entries;
}

/** The input tokens of a request: what was sent, whether or not the cache was involved. */
export function inputTokens(usage: NonNullable<AssistantMessageItem["usage"]>): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}
