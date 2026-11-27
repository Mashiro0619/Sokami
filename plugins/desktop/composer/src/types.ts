// Public service contract and quote types of `@sokami/desktop-composer`.

import type { Target } from "@sokami/desktop-sessions";
import type { Source } from "@sokami/store";
import { textToSend } from "./send-state.ts";

export type ComposerQuoteKind = "code" | "diff-comment" | "diagnostic";

/** Structured quote chip staged in the composer and serialized verbatim into `user.message` on send. */
export interface ComposerQuote {
  /** Stable identifier (adding a quote with an existing id updates it in place). */
  readonly id: string;
  readonly kind: ComposerQuoteKind;
  /** Short chip label (e.g. `src/app.ts:12-20`). */
  readonly label: string;
  /** Optional single-line preview subtitle shown on the chip. */
  readonly detail?: string;
  /** Self-contained Markdown block prepended into `user.message` when the user sends. */
  readonly markdown: string;
  /** Optional file metadata for UI coordination. */
  readonly filePath?: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

/** `ctx.composer`: cross-plugin bridge for staging structured quotes and focusing the chat input. */
export interface ComposerService {
  /** Adds or updates a quote chip on `target` (defaults to the active session/new-session place). */
  addQuote(quote: ComposerQuote, target?: Target): void;
  /** Removes one staged quote chip by id. */
  removeQuote(quoteId: string, target?: Target): void;
  /** Clears all staged quote chips on `target` (defaults to the active place). */
  clearQuotes(target?: Target): void;
  /** Returns the current staged quote chips on `target` (defaults to the active place). */
  listQuotes(target?: Target): readonly ComposerQuote[];
  /** Subscribable source of staged quotes for `target` (tracks the active place when omitted). */
  quotesSource(target?: Target): Source<readonly ComposerQuote[]>;
  /** Appends text into the composer draft for `target` (defaults to the active place). */
  insertText(text: string, target?: Target): void;
  /** Moves keyboard focus into the composer textarea. */
  focus(): void;
}

/**
 * Serializes staged quotes and user-typed text into the single `user.message` string sent to Host.
 * Guarantees everything the model receives is persisted verbatim in the session transcript.
 */
export function composeMessageWithQuotes(quotes: readonly ComposerQuote[], rawText: string): string {
  const cleanText = textToSend(rawText);
  if (quotes.length === 0) return cleanText;
  const blocks = quotes.map((quote) => quote.markdown.trim()).filter((block) => block !== "");
  if (blocks.length === 0) return cleanText;
  const prefix = blocks.join("\n\n");
  return cleanText === "" ? prefix : `${prefix}\n\n${cleanText}`;
}
