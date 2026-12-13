// What a turn shows: the status line and the actions below its items, the action of its user message, the grouping
// of retried turns, and where a fork's boundary stands.

import type { TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { TurnView } from "@sokami/desktop-sessions";
import type { AssistantBlock, ModelErrorCode, ModelProtocol } from "@sokami/host-models/protocol";
import type { AssistantMessageItem, Item, SessionMarker } from "@sokami/host-sessions/protocol";
import type { ShownError } from "./errors.ts";
import type { ForkState } from "./view-store.ts";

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

function assistantMessageText(item: Item | undefined): string | null {
  if (item?.type === "executorMessage") {
    return item.text.trim() === "" ? null : item.text;
  }
  if (item?.type !== "assistantMessage") return null;
  const texts: string[] = [];
  for (const block of item.blocks) {
    if (block.type === "text" && block.text.trim() !== "") texts.push(block.text);
  }
  return texts.length === 0 ? null : texts.join("\n\n");
}

/** The text blocks of the turn's final assistant message with text, joined by a blank line; `null` without any text. */
export function replyText(items: readonly (Item | undefined)[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const text = assistantMessageText(items[index]);
    if (text !== null) return text;
  }
  return null;
}

/** The text of the last assistant message that has any and is not part of a superseded turn. */
export function lastReplyText(
  turns: readonly TurnView[],
  getItem: (id: TurnView["itemIds"][number]) => Item | undefined,
): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn) continue;
    if (turn.superseded) continue;
    if (turn.partialStart || turn.partialEnd) return null;
    for (let j = turn.itemIds.length - 1; j >= 0; j--) {
      const itemId = turn.itemIds[j];
      if (!itemId) continue;
      const item = getItem(itemId);
      if (item?.type === "assistantMessage" && item.deferred) return null;
      const text = replyText([item]);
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
  /** Waiting to automatically retry a transient error. */
  | {
      readonly kind: "retrying";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly secondsLeft: number;
      readonly errorCode: ModelErrorCode;
    }
  /** Running as far as the interface knows, while the connection to the Host is down. */
  | { readonly kind: "disconnected" }
  | { readonly kind: "completed" }
  /** Interrupted by the user. */
  | { readonly kind: "stopped" }
  /** Interrupted by the Host going away. */
  | { readonly kind: "interrupted" }
  | { readonly kind: "scheduleTimeout" }
  | { readonly kind: "failed" };

export interface TurnFooter {
  readonly line: StatusLine;
  /** The reply was cut off at the output limit. */
  readonly truncated: boolean;
  /** "Copy" is offered: the turn has reply text. */
  readonly copy: boolean;
  /** Retrying an earlier turn forks. A partial turn must first be loaded in full. */
  readonly retry: "hidden" | "enabled" | "disabled";
  /** "Fork from here": on every turn that has ended, superseded ones included; disabled without a connection. */
  readonly fork: "hidden" | "enabled" | "disabled";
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
  // While any tool call, external executor activity/stream, or pending plan proposal is actively running, the card itself shows live progress.
  if (
    input.items.some(
      (entry) =>
        (entry?.type === "toolCall" && entry.status === "running") ||
        (entry?.type === "executorActivity" && entry.status === "running") ||
        (entry?.type === "executorMessage" &&
          entry.completedAt === undefined &&
          (entry.text !== "" || (entry.thinking !== undefined && entry.thinking !== ""))) ||
        (entry?.type === "planProposal" && entry.status === "pending"),
    )
  ) {
    return { kind: "hidden" };
  }
  const item = lastAssistant(input.items);
  if (item?.retrying !== undefined) {
    const remainingMs = item.retrying.retryAt - input.now;
    return {
      kind: "retrying",
      attempt: item.retrying.attempt,
      maxAttempts: item.retrying.maxAttempts,
      secondsLeft: Math.max(0, Math.ceil(remainingMs / 1000)),
      errorCode: item.retrying.errorCode,
    };
  }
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
    return { line: runningLine(input), truncated, copy: false, retry: "hidden", fork: "hidden", info: null };
  }
  const line: StatusLine =
    turn.status === "completed"
      ? { kind: "completed" }
      : turn.status === "failed"
        ? { kind: "failed" }
        : turn.interruptReason === "user"
          ? { kind: "stopped" }
          : turn.interruptReason === "schedule_timeout"
            ? { kind: "scheduleTimeout" }
            : { kind: "interrupted" };
  if (turn.partialStart || turn.partialEnd) {
    return { line, truncated, copy: false, retry: "hidden", fork: "hidden", info: null };
  }
  const retry = turn.superseded || turn.executor !== undefined ? "hidden" : input.connected ? "enabled" : "disabled";
  const info =
    turn.status === "completed" && item !== undefined && turn.completedAt !== undefined
      ? { item, durationMs: turn.completedAt - turn.startedAt }
      : null;
  const fork = input.connected ? "enabled" : "disabled";
  return { line, truncated, copy: replyText(items) !== null, retry, fork, info };
}

/** What the "rewrite and resend" action of a user message shows. */
export interface RewriteAction {
  /** The fork before this message is under way. */
  readonly pending: boolean;
  /** Not to be started now: a fork of the session is under way, or there is no connection. */
  readonly disabled: boolean;
  /** The fork before this message that failed. */
  readonly error: ShownError | null;
}

/**
 * Works out the action of the user message of the turn `turnId` from the fork of its session. Only a fork that
 * cuts before this message is its own: one after a turn belongs to the footer of that turn.
 */
export function rewriteAction(fork: ForkState | null, turnId: TurnId, connected: boolean): RewriteAction {
  const mine = fork !== null && fork.cut === "before" && fork.turnId === turnId ? fork : null;
  return {
    pending: mine?.phase === "pending",
    disabled: !connected || fork?.phase === "pending",
    error: mine?.phase === "failed" ? mine.error : null,
  };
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

/** Resolves the rendered `MessageScrollerItem` turn entry owning `targetTurnId` (including folded superseded turns). */
export function findRevealTargetTurn(
  entries: readonly TurnEntry[],
  targetTurnId: TurnId,
): { readonly entryTurnId: TurnId; readonly expandSuperseded: boolean } | null {
  for (const entry of entries) {
    if (entry.turn.id === targetTurnId) {
      return { entryTurnId: entry.turn.id, expandSuperseded: false };
    }
    if (entry.replaced.some((replaced) => replaced.id === targetTurnId)) {
      return { entryTurnId: entry.turn.id, expandSuperseded: true };
    }
  }
  return null;
}

/**
 * Where the boundary of a forked session stands: the index of the first entry with a turn of the session's own,
 * which is `entries.length` while every turn is a copied one. `inheritedTurns` counts the copied turns, the
 * superseded ones included; an entry is a turn together with the superseded turns folded above it.
 */
export function forkBoundary(entries: readonly TurnEntry[], inheritedTurns: number): number {
  let turns = 0;
  for (const [index, entry] of entries.entries()) {
    turns += entry.replaced.length + 1;
    if (turns > inheritedTurns) return index;
  }
  return entries.length;
}

/** The input tokens of a request: what was sent, whether or not the cache was involved. */
export function inputTokens(usage: NonNullable<AssistantMessageItem["usage"]>): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/** How session switch markers are partitioned across turns, retry chains, and fork boundaries. */
export interface PartitionedMarkers {
  /** Mid-turn switches rendered inline inside their turn (keyed by `turn.id`). */
  readonly inlineByTurn: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Switches between consecutive replaced turns inside a collapsed retry chain (keyed by replaced `turn.id`). */
  readonly afterReplacedTurn: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Switches between the last replaced turn and its replacement turn (keyed by replacement `entry.turn.id`). */
  readonly afterReplacedByEntry: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Switches rendered after an entry's turn and before any fork boundary (keyed by `entry.turn.id`). */
  readonly afterTurnByEntry: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Switches rendered right after the fork boundary (`afterFork === true`). */
  readonly afterForkBoundary: readonly SessionMarker[];
}

function pushMap(map: Map<TurnId, SessionMarker[]>, key: TurnId, marker: SessionMarker): void {
  const list = map.get(key);
  if (list !== undefined) list.push(marker);
  else map.set(key, [marker]);
}

/**
 * Splits `markers` into exact render positions:
 * - A marker with `afterItemId !== null` stays inline inside its turn while that turn is still running OR whenever
 *   at least one item follows `afterItemId` inside the turn.
 * - Otherwise it renders at the turn boundary (after the turn footer, between retry attempts, or after `ForkBoundary`).
 */
export function partitionSessionMarkers(
  entries: readonly TurnEntry[],
  markers: readonly SessionMarker[],
  boundary: number | null,
): PartitionedMarkers {
  const inlineByTurn = new Map<TurnId, SessionMarker[]>();
  const afterReplacedTurn = new Map<TurnId, SessionMarker[]>();
  const afterReplacedByEntry = new Map<TurnId, SessionMarker[]>();
  const afterTurnByEntry = new Map<TurnId, SessionMarker[]>();
  const afterForkBoundary: SessionMarker[] = [];

  if (markers.length === 0) {
    return { inlineByTurn, afterReplacedTurn, afterReplacedByEntry, afterTurnByEntry, afterForkBoundary };
  }

  const turnById = new Map<TurnId, TurnView>();
  const replacedOwner = new Map<TurnId, { entryTurnId: TurnId; isLastReplaced: boolean }>();
  for (const entry of entries) {
    turnById.set(entry.turn.id, entry.turn);
    entry.replaced.forEach((rep, idx) => {
      turnById.set(rep.id, rep);
      replacedOwner.set(rep.id, {
        entryTurnId: entry.turn.id,
        isLastReplaced: idx === entry.replaced.length - 1,
      });
    });
  }

  for (const marker of markers) {
    const turn = turnById.get(marker.turnId);
    if (turn === undefined) continue;
    const itemIndex = marker.afterItemId === null ? -1 : turn.itemIds.indexOf(marker.afterItemId);
    const hasLaterItem = itemIndex !== -1 && itemIndex < turn.itemIds.length - 1;
    const isInline = marker.afterItemId !== null && (turn.status === "running" || hasLaterItem);
    if (isInline) {
      pushMap(inlineByTurn, turn.id, marker);
      continue;
    }
    if (marker.afterFork === true && boundary !== null) {
      afterForkBoundary.push(marker);
      continue;
    }
    const owner = replacedOwner.get(turn.id);
    if (owner !== undefined) {
      if (owner.isLastReplaced) pushMap(afterReplacedByEntry, owner.entryTurnId, marker);
      else pushMap(afterReplacedTurn, turn.id, marker);
      continue;
    }
    pushMap(afterTurnByEntry, turn.id, marker);
  }

  return { inlineByTurn, afterReplacedTurn, afterReplacedByEntry, afterTurnByEntry, afterForkBoundary };
}

export type SwitchMarkerIconKind =
  | "model"
  | "reasoning"
  | "protocol"
  | "plan"
  | "ask"
  | "workspace_auto"
  | "auto_review"
  | "full_access"
  | "permission_other";

export interface FormattedSwitchMarker {
  readonly icon: SwitchMarkerIconKind;
  readonly label: string;
  readonly detail: string;
}

const KNOWN_PERMISSION_MODES = new Set(["plan", "ask", "workspace_auto", "auto_review", "full_access"]);

function permissionModeLabel(mode: string, t: Translate): string {
  switch (mode) {
    case "plan":
      return t("conversation.permissionMode.plan");
    case "ask":
      return t("conversation.permissionMode.ask");
    case "workspace_auto":
      return t("conversation.permissionMode.workspace_auto");
    case "auto_review":
      return t("conversation.permissionMode.auto_review");
    case "full_access":
      return t("conversation.permissionMode.full_access");
    default:
      return mode;
  }
}

function protocolLabel(protocol: ModelProtocol | null, t: Translate): string {
  switch (protocol) {
    case "openai-completions":
      return t("conversation.protocol.openai-completions");
    case "openai-responses":
      return t("conversation.protocol.openai-responses");
    case "anthropic-messages":
      return t("conversation.protocol.anthropic-messages");
    case "google-generative-ai":
      return t("conversation.protocol.google-generative-ai");
    case null:
      return t("conversation.protocol.default");
  }
}

/** Formats a `SessionMarker` into its concise timeline divider label, semantic icon, and hover detail. */
export function formatSwitchMarker(marker: SessionMarker, t: Translate): FormattedSwitchMarker {
  if (marker.kind === "permissionMode") {
    const from = permissionModeLabel(marker.previousMode, t);
    const to = permissionModeLabel(marker.mode, t);
    const icon: SwitchMarkerIconKind = KNOWN_PERMISSION_MODES.has(marker.mode)
      ? (marker.mode as Extract<
          SwitchMarkerIconKind,
          "plan" | "ask" | "workspace_auto" | "auto_review" | "full_access"
        >)
      : "permission_other";
    return {
      icon,
      label: t("conversation.switch.permissionMode", { mode: to }),
      detail: t("conversation.switch.permissionModeDetail", { from, to }),
    };
  }

  const modelChanged = marker.modelId !== marker.previousModelId;
  const protocolChanged = marker.protocol !== marker.previousProtocol;
  const reasoningChanged = marker.reasoning !== marker.previousReasoning;

  const toReasoning = t(`conversation.reasoning.${marker.reasoning}`);
  const fromReasoning = t(`conversation.reasoning.${marker.previousReasoning}`);
  const toProtocol = protocolLabel(marker.protocol, t);
  const fromProtocol = protocolLabel(marker.previousProtocol, t);

  const formatSide = (name: string, protoText: string, reasoning: string): string => {
    const withProto = protocolChanged
      ? t("conversation.switch.modelWithProtocol", { model: name, protocol: protoText })
      : name;
    return reasoningChanged || marker.reasoning !== "off" || marker.previousReasoning !== "off"
      ? `${withProto} · ${reasoning}`
      : withProto;
  };
  const detail = t("conversation.switch.modelDetail", {
    from: formatSide(marker.previousModelName, fromProtocol, fromReasoning),
    to: formatSide(marker.modelName, toProtocol, toReasoning),
  });

  if (!modelChanged && !protocolChanged && reasoningChanged) {
    return {
      icon: "reasoning",
      label: t("conversation.switch.reasoning", { reasoning: toReasoning }),
      detail,
    };
  }
  if (!modelChanged && protocolChanged && !reasoningChanged) {
    return {
      icon: "protocol",
      label: t("conversation.switch.protocol", { protocol: toProtocol }),
      detail,
    };
  }
  if (!modelChanged && protocolChanged && reasoningChanged) {
    return {
      icon: "protocol",
      label: t("conversation.switch.protocolAndReasoning", { protocol: toProtocol, reasoning: toReasoning }),
      detail,
    };
  }

  const modelDisplay =
    protocolChanged && marker.protocol !== null
      ? t("conversation.switch.modelWithProtocol", { model: marker.modelName, protocol: toProtocol })
      : marker.modelName;

  if (reasoningChanged) {
    return {
      icon: "model",
      label: t("conversation.switch.modelAndReasoning", { model: modelDisplay, reasoning: toReasoning }),
      detail,
    };
  }
  return {
    icon: "model",
    label: t("conversation.switch.model", { model: modelDisplay }),
    detail,
  };
}
