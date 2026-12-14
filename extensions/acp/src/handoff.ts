// T3 Code-style budgeted intact-message portable handoff with 3-state delivery & leading `/command` deferral.
// Never runs an LLM summary, never includes reasoning/native tool states/attachments, and NEVER truncates the new user prompt.

import { estimateTokensPessimistic } from "./profiles.ts";
import type { AcpHandoffState } from "./types.ts";

/** Default portable handoff token budget (pessimistic 1 UTF-8 byte/token). */
export const DEFAULT_HANDOFF_TOKEN_BUDGET = 16_000;

/** Minimum allowed user-configured handoff budget. */
export const MIN_HANDOFF_TOKEN_BUDGET = 1_000;

/** Maximum allowed user-configured handoff budget. */
export const MAX_HANDOFF_TOKEN_BUDGET = 128_000;

const LEADING_SLASH_COMMAND_RE = /^\/[a-zA-Z0-9_:-]+(?:\s|$)/;

export interface PortableTranscriptEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly executorName?: string;
}

export interface PortableHandoffInput {
  /** Prior chronological user/assistant text messages (excluding `newUserMessage`). */
  readonly messages: readonly PortableTranscriptEntry[];
  /** Current turn's user message — NEVER truncated. */
  readonly newUserMessage: string;
  /** Optional token cap for prior history messages including framing wrapper (defaults to `16_000`). */
  readonly budgetTokens?: number;
  /** `"initial"` for full first-switch/recovery handoff; `"delta"` for intervening turns after returning to an existing thread. */
  readonly mode?: "initial" | "delta";
}

export interface PortableHandoffResult {
  /** Exact prompt text sent to the ACP agent (also audited to `executor.input`). */
  readonly prompt: string;
  /** True when at least one prior historical message was inlined into `prompt`. */
  readonly handoffUsed: boolean;
  /** True when inline handoff was deferred because `newUserMessage` starts with a leading `/command`. */
  readonly deferred: boolean;
  /** Number of intact historical messages included. */
  readonly includedCount: number;
  /** Number of historical messages omitted due to token budget. */
  readonly omittedCount: number;
  /** Total non-empty historical messages considered. */
  readonly totalCount: number;
  /** Pessimistic token estimate of the inlined historical section. */
  readonly historyTokens: number;
  /** Concise human-readable Chinese banner label when handoff occurred (or undefined otherwise). */
  readonly summary?: string;
}

/** Returns true when a user message starts with a leading slash command (e.g. `/compact`, `/review`). */
export function isLeadingSlashCommand(text: string): boolean {
  return LEADING_SLASH_COMMAND_RE.test(text.trimStart());
}

/**
 * Three-state handoff crash recovery check:
 * If the prior turn transitioned the thread into `"inline"` and never reached `"delivered"` (crash or abort
 * mid-flight), we must discard the ambiguous native thread and spawn a fresh one with a clean portable handoff.
 */
export function needsFreshThreadForCrashRecovery(state: AcpHandoffState | null | undefined): boolean {
  return state === "inline";
}

function formatEntry(entry: PortableTranscriptEntry): string {
  if (entry.role === "user") {
    return `[Historical user message]:\n${entry.text}`;
  }
  const source =
    entry.executorName !== undefined && entry.executorName.trim() !== "" ? entry.executorName.trim() : "Sokami";
  return `[Historical assistant message; via ${source}]:\n${entry.text}`;
}

/**
 * Selects **intact** historical messages within `budgetTokens` using strict priority:
 * 1. Last `user` message
 * 2. Last `assistant` message
 * 3. First `user` message
 * 4. Remaining messages newest -> oldest
 *
 * Selected messages are emitted in their original chronological order ahead of `newUserMessage`.
 * If `newUserMessage` starts with a leading `/command`, handoff is deferred verbatim so slash commands stay intact.
 */
export function buildPortableHandoff(input: PortableHandoffInput): PortableHandoffResult {
  const nonEmpty: PortableTranscriptEntry[] = [];
  for (const msg of input.messages) {
    if (msg.text.trim() !== "") {
      nonEmpty.push(msg);
    }
  }
  const totalCount = nonEmpty.length;
  if (totalCount === 0) {
    return {
      prompt: input.newUserMessage,
      handoffUsed: false,
      deferred: false,
      includedCount: 0,
      omittedCount: 0,
      totalCount: 0,
      historyTokens: 0,
    };
  }

  // Defer inline history injection on leading `/command` so the external CLI parses the slash command directly.
  if (isLeadingSlashCommand(input.newUserMessage)) {
    return {
      prompt: input.newUserMessage,
      handoffUsed: false,
      deferred: true,
      includedCount: 0,
      omittedCount: totalCount,
      totalCount,
      historyTokens: 0,
    };
  }

  const budget = Math.max(
    0,
    Math.min(MAX_HANDOFF_TOKEN_BUDGET, Math.floor(input.budgetTokens ?? DEFAULT_HANDOFF_TOKEN_BUDGET)),
  );
  const formatted = nonEmpty.map((entry) => {
    const block = formatEntry(entry);
    return { block, tokens: estimateTokensPessimistic(block) };
  });

  // Build deduplicated priority index order: last user -> last assistant -> first user -> remaining newest->oldest.
  const priorityOrder: number[] = [];
  const seen = new Set<number>();
  const addPriority = (index: number): void => {
    if (index >= 0 && index < nonEmpty.length && !seen.has(index)) {
      seen.add(index);
      priorityOrder.push(index);
    }
  };

  let lastUserIdx = -1;
  let lastAssistantIdx = -1;
  let firstUserIdx = -1;
  for (let i = 0; i < nonEmpty.length; i += 1) {
    const entry = nonEmpty[i];
    if (entry === undefined) continue;
    if (entry.role === "user") {
      if (firstUserIdx === -1) firstUserIdx = i;
      lastUserIdx = i;
    } else {
      lastAssistantIdx = i;
    }
  }
  addPriority(lastUserIdx);
  addPriority(lastAssistantIdx);
  addPriority(firstUserIdx);
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    addPriority(i);
  }

  const isDelta = input.mode === "delta";
  const preamble = isDelta
    ? "[Portable conversation delta — read-only intervening turns since this external thread last ran. " +
      "Answer the final current user request directly.]"
    : "[Portable conversation handoff — read-only prior context from earlier turns in this Sokami session. " +
      "Answer the final current user request directly.]";
  const trailer = "---\n\n[Current user request]:\n";

  const renderHistoryPrefix = (ordered: readonly number[]): string => {
    const blocks: string[] = [preamble];
    const omitted = totalCount - ordered.length;
    if (omitted > 0) {
      blocks.push(
        `[Note: ${omitted} of ${totalCount} earlier message(s) omitted to stay within the ${budget}-token handoff budget.]`,
      );
    }
    let prevIdx = -1;
    for (const idx of ordered) {
      if (prevIdx !== -1 && idx > prevIdx + 1) {
        blocks.push(`[... ${idx - prevIdx - 1} earlier message(s) omitted ...]`);
      }
      const item = formatted[idx];
      if (item !== undefined) blocks.push(item.block);
      prevIdx = idx;
    }
    return `${blocks.join("\n\n")}\n\n${trailer}`;
  };

  const selected = new Set<number>();
  let usedTokens = 0;

  const allIndices = formatted.map((_item, idx) => idx);
  const allTokens = estimateTokensPessimistic(renderHistoryPrefix(allIndices));
  if (allTokens <= budget) {
    for (const idx of allIndices) selected.add(idx);
    usedTokens = allTokens;
  } else {
    for (const idx of priorityOrder) {
      if (formatted[idx] === undefined) continue;
      selected.add(idx);
      const ordered = [...selected].sort((a, b) => a - b);
      const candidateTokens = estimateTokensPessimistic(renderHistoryPrefix(ordered));
      if (candidateTokens > budget) {
        selected.delete(idx);
        continue;
      }
      usedTokens = candidateTokens;
    }
  }

  if (selected.size === 0) {
    return {
      prompt: input.newUserMessage,
      handoffUsed: false,
      deferred: false,
      includedCount: 0,
      omittedCount: totalCount,
      totalCount,
      historyTokens: 0,
      summary: isDelta
        ? `Could not hand off ${totalCount} intervening message(s) (exceeded ${budget}-token budget)`
        : `Could not hand off ${totalCount} prior message(s) (exceeded ${budget}-token budget)`,
    };
  }

  // Emit strictly in chronological order with explicit gap note if earlier/middle messages were omitted.
  const orderedIndices = [...selected].sort((a, b) => a - b);
  const omittedCount = totalCount - orderedIndices.length;
  const prefix = renderHistoryPrefix(orderedIndices);

  const summary = isDelta
    ? omittedCount > 0
      ? `Handed off ${orderedIndices.length} / ${totalCount} intervening messages (${omittedCount} omitted to fit context budget)`
      : `Handed off ${orderedIndices.length} intervening message(s)`
    : omittedCount > 0
      ? `Handed off ${orderedIndices.length} / ${totalCount} prior messages (${omittedCount} omitted to fit context budget)`
      : `Handed off ${orderedIndices.length} prior message(s)`;

  return {
    prompt: `${prefix}${input.newUserMessage}`,
    handoffUsed: true,
    deferred: false,
    includedCount: orderedIndices.length,
    omittedCount,
    totalCount,
    historyTokens: usedTokens,
    summary,
  };
}

export type ParsedHandoffSummary =
  | { readonly kind: "exceeded"; readonly delta: boolean; readonly total: number; readonly budget: number }
  | {
      readonly kind: "partial";
      readonly delta: boolean;
      readonly included: number;
      readonly total: number;
      readonly omitted: number;
    }
  | { readonly kind: "full"; readonly delta: boolean; readonly included: number };

const EN_EXCEEDED_RE = /^Could not hand off (\d+) (intervening|prior) message\(s\) \(exceeded (\d+)-token budget\)$/;
const EN_PARTIAL_RE =
  /^Handed off (\d+) \/ (\d+) (intervening|prior) messages \((\d+) omitted to fit context budget\)$/;
const EN_FULL_RE = /^Handed off (\d+) (intervening|prior) message\(s\)$/;
const LEGACY_ZH_EXCEEDED_RE = /^未能(补充)?便携交接 (\d+) 条(?:期间)?历史消息（均超出 (\d+) token 预算）$/;
const LEGACY_ZH_PARTIAL_RE = /^已(补充)?便携交接 (\d+) \/ (\d+) 条(?:期间)?历史消息（省略 (\d+) 条以符合上下文预算）$/;
const LEGACY_ZH_FULL_RE = /^已(补充)?便携交接 (\d+) 条(?:期间)?历史消息$/;

/** Parses both current English and legacy persisted Chinese handoff summaries for locale-aware desktop rendering. */
export function parsePortableHandoffSummary(summary: string): ParsedHandoffSummary | null {
  let m = EN_EXCEEDED_RE.exec(summary);
  if (m) return { kind: "exceeded", delta: m[2] === "intervening", total: Number(m[1]), budget: Number(m[3]) };
  m = EN_PARTIAL_RE.exec(summary);
  if (m)
    return {
      kind: "partial",
      delta: m[3] === "intervening",
      included: Number(m[1]),
      total: Number(m[2]),
      omitted: Number(m[4]),
    };
  m = EN_FULL_RE.exec(summary);
  if (m) return { kind: "full", delta: m[2] === "intervening", included: Number(m[1]) };
  m = LEGACY_ZH_EXCEEDED_RE.exec(summary);
  if (m) return { kind: "exceeded", delta: m[1] !== undefined, total: Number(m[2]), budget: Number(m[3]) };
  m = LEGACY_ZH_PARTIAL_RE.exec(summary);
  if (m)
    return {
      kind: "partial",
      delta: m[1] !== undefined,
      included: Number(m[2]),
      total: Number(m[3]),
      omitted: Number(m[4]),
    };
  m = LEGACY_ZH_FULL_RE.exec(summary);
  if (m) return { kind: "full", delta: m[1] !== undefined, included: Number(m[2]) };
  return null;
}
