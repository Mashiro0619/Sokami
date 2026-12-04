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

export type SlashCommandGroup = "builtin" | "skill" | "mcp";

/** One entry shown in the unified Composer `/` slash menu. */
export interface SlashCommandItem {
  readonly id: string;
  /** Command name without leading `/` (e.g. `compact`, `sokami-doc-writing`, `mcp:github:pr`). */
  readonly name: string;
  readonly group: SlashCommandGroup;
  readonly description: string;
  /** Optional short source/category tag shown on the right. */
  readonly badge?: string;
  /** Text inserted into the composer (replaces `/query`) when selected without immediate `run`. */
  readonly insertText?: string;
  /** Immediate action executed on selection (clears the `/query` span). */
  readonly run?: (ctx: { target: Target }) => void | Promise<void>;
}

/** Provider that supplies slash menu entries for the active composer target and query. */
export type SlashCommandProvider = (input: {
  target: Target;
  query: string;
}) => Promise<readonly SlashCommandItem[]> | readonly SlashCommandItem[];

/** Hook run after `session/create` succeeds on a New Session draft and right before the first `turn/start`. */
export type BeforeFirstTurnHook = (input: {
  target: Extract<Target, { kind: "new" }>;
  sessionId: import("@sokami/contracts").SessionId;
}) => Promise<void> | void;

/** `ctx.composer`: cross-plugin bridge for staging structured quotes, slash providers, and focusing the chat input. */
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
  /** Registers a disposable provider contributing items to the Composer `/` slash menu. */
  registerSlashProvider(provider: SlashCommandProvider): () => void;
  /** Registers a disposable hook awaited between `session/create` and the first `turn/start` for a new session. */
  registerBeforeFirstTurn(hook: BeforeFirstTurnHook): () => void;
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
