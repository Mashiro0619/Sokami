// Per-session TurnChanges mirror store, inline review comment tracking, and Markdown quote formatting.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ComposerQuote } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { RestoreStatus, TurnChanges } from "@sokami/host-changes/protocol";
import { defineStore } from "@sokami/store";
import type { DiffSide } from "@sokami/ui-desktop/composed/diff-view";

export interface InlineReviewComment {
  readonly id: string;
  readonly sessionId: SessionId;
  /** Session draft box holding the staged Composer quote chip (e.g. root parent session when reviewing a subagent). */
  readonly composerSessionId?: SessionId;
  readonly turnId: TurnId;
  readonly path: string;
  readonly display: string;
  readonly side: DiffSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly comment: string;
}

export function commentFromQuote(quote: ComposerQuote, composerSessionId: SessionId): InlineReviewComment | undefined {
  const { review, filePath, startLine, endLine } = quote;
  if (!review || quote.kind !== "diff-comment" || !filePath || !startLine || !endLine) return undefined;
  return {
    id: quote.id,
    sessionId: review.sessionId,
    composerSessionId,
    turnId: review.turnId,
    path: filePath,
    display: review.display,
    side: review.side,
    startLine,
    endLine,
    comment: quote.markdown.slice(review.commentOffset),
  };
}

export interface ChangesViewState {
  readonly recoveries: Readonly<Partial<Record<SessionId, readonly RestoreStatus[]>>>;
  /** Per-session list of turns that have recorded changes (oldest to newest as returned by Host). */
  readonly bySession: Readonly<Partial<Record<SessionId, readonly TurnChanges[]>>>;
  /** Monotonic revision counter per turn so open DiffViews reload after undo/redo/update. */
  readonly revisions: Readonly<Record<string, number>>;
  /** Active inline review comments synced with `ctx.composer` quote chips. */
  readonly comments: readonly InlineReviewComment[];
}

export function turnRevisionKey(sessionId: SessionId, turnId: TurnId): string {
  return `${sessionId}:${turnId}`;
}

export function formatLineRangeLabel(displayPath: string, startLine: number, endLine: number): string {
  return startLine === endLine ? `${displayPath}:${startLine}` : `${displayPath}:${startLine}-${endLine}`;
}

export interface ReviewCommentQuoteInput {
  readonly id: string;
  readonly path: string;
  readonly display: string;
  readonly side: DiffSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly string[];
  readonly comment: string;
  readonly t: Translate;
}

/** Keep complete source lines. When the selection is larger, provide the actual excerpt and a path reference. */
export function reviewLines(lines: readonly string[]) {
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += (lines[i]?.length ?? 0) + (i ? 1 : 0);
    if (size > 32768) return lines.slice(0, i);
  }
  return lines;
}

export function rangeNotice(input: Pick<ReviewCommentQuoteInput, "startLine" | "endLine" | "lines">, t: Translate) {
  if (input.lines.length === input.endLine - input.startLine + 1) return null;
  return input.lines.length
    ? t("changes.review.excerpt", { start: input.startLine, end: input.startLine + input.lines.length - 1 })
    : t("changes.review.pathOnly");
}

/** Builds a self-contained `ComposerQuote` from a diff line selection and user comment. */
export function buildReviewCommentQuote(input: ReviewCommentQuoteInput): ComposerQuote {
  const location = formatLineRangeLabel(input.display, input.startLine, input.endLine);
  const trimmedComment = input.comment.trim();
  const preview = trimmedComment.split(/\r?\n/, 1)[0] ?? "";
  const lines = reviewLines(input.lines);
  const snippet = lines.join("\n");
  const marker = snippet.includes("```") ? "~" : "`";
  let width = marker === "~" ? 4 : 3;
  for (const match of snippet.matchAll(marker === "~" ? /~+/g : /`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = marker.repeat(width);
  const notice = rangeNotice({ ...input, lines }, input.t);
  const side = input.t(input.side === "old" ? "changes.review.sideOld" : "changes.review.sideNew");
  const title = input.t("changes.review.quoteTitle", { location, side });
  const reference = notice ? `\n> ${notice} @${JSON.stringify(input.display)}` : "";
  const header = `> ${title}${reference}`;
  const codeSection = lines.length > 0 ? `\n${fence}\n${snippet}\n${fence}` : "";
  const markdown = `${header}${codeSection}\n\n${trimmedComment}`;

  return {
    id: input.id,
    kind: "diff-comment",
    label: location,
    ...(notice ? { detail: notice } : preview !== "" ? { detail: preview } : {}),
    markdown,
    filePath: input.path,
    startLine: input.startLine,
    endLine: input.endLine,
  };
}

/** Creates the view store mirroring Host `TurnChanges` and inline review comments. */
export function createChangesStore() {
  return defineStore({
    init: (): ChangesViewState => ({
      bySession: {},
      recoveries: {},
      revisions: {},
      comments: [],
    }),
    actions: {
      setRecoveries: (state, sessionId: SessionId, operations: readonly RestoreStatus[]) => ({
        ...state,
        recoveries: { ...state.recoveries, [sessionId]: operations },
      }),
      setSessionTurns: (state, sessionId: SessionId, turns: readonly TurnChanges[]) => {
        const revisions = { ...state.revisions };
        for (const turn of turns) {
          const key = turnRevisionKey(sessionId, turn.turnId);
          revisions[key] = (revisions[key] ?? 0) + 1;
        }
        return {
          ...state,
          bySession: { ...state.bySession, [sessionId]: turns },
          revisions,
        };
      },

      upsertTurn: (state, turn: TurnChanges) => {
        const current = state.bySession[turn.sessionId] ?? [];
        const index = current.findIndex((item) => item.turnId === turn.turnId);
        const nextTurns = index === -1 ? [...current, turn] : current.map((item, idx) => (idx === index ? turn : item));
        const key = turnRevisionKey(turn.sessionId, turn.turnId);
        return {
          ...state,
          bySession: { ...state.bySession, [turn.sessionId]: nextTurns },
          revisions: { ...state.revisions, [key]: (state.revisions[key] ?? 0) + 1 },
        };
      },

      removeTurns: (state, sessionId: SessionId, turnIds: readonly TurnId[]) => {
        if (turnIds.length === 0) return state;
        const dropSet = new Set<TurnId>(turnIds);
        const existing = state.bySession[sessionId];
        const nextTurns = existing === undefined ? undefined : existing.filter((item) => !dropSet.has(item.turnId));
        const turnsChanged = existing !== undefined && nextTurns !== undefined && nextTurns.length !== existing.length;
        const nextComments = state.comments.filter((item) => item.sessionId !== sessionId || !dropSet.has(item.turnId));
        const commentsChanged = nextComments.length !== state.comments.length;
        if (!turnsChanged && !commentsChanged) return state;
        const revisions: Record<string, number> = { ...state.revisions };
        for (const tid of dropSet) {
          delete revisions[turnRevisionKey(sessionId, tid)];
        }
        return {
          ...state,
          bySession:
            turnsChanged && nextTurns !== undefined ? { ...state.bySession, [sessionId]: nextTurns } : state.bySession,
          revisions,
          comments: nextComments,
        };
      },

      dropSession: (state, sessionId: SessionId) => {
        const hasSession = sessionId in state.bySession;
        const hasComments = state.comments.some((item) => item.sessionId === sessionId);
        if (!hasSession && !hasComments && !(sessionId in state.recoveries)) return state;
        const { [sessionId]: _old, ...recoveries } = state.recoveries;
        const { [sessionId]: _removed, ...bySession } = state.bySession;
        const revisions: Record<string, number> = {};
        const prefix = `${sessionId}:`;
        for (const [k, v] of Object.entries(state.revisions)) {
          if (!k.startsWith(prefix)) revisions[k] = v;
        }
        return {
          ...state,
          bySession,
          recoveries,
          revisions,
          comments: state.comments.filter((item) => item.sessionId !== sessionId),
        };
      },

      addComment: (state, comment: InlineReviewComment) => {
        const index = state.comments.findIndex((item) => item.id === comment.id);
        const comments =
          index === -1
            ? [...state.comments, comment]
            : state.comments.map((item, idx) => (idx === index ? comment : item));
        return { ...state, comments };
      },

      removeComment: (state, id: string) => {
        const comments = state.comments.filter((item) => item.id !== id);
        return comments.length === state.comments.length ? state : { ...state, comments };
      },

      /** Removes any comments staged into `composerSessionId` whose ids are no longer staged in `ctx.composer`. */
      syncSessionCommentIds: (state, composerSessionId: SessionId, activeQuoteIds: ReadonlySet<string>) => {
        const comments = state.comments.filter(
          (item) => (item.composerSessionId ?? item.sessionId) !== composerSessionId || activeQuoteIds.has(item.id),
        );
        return comments.length === state.comments.length ? state : { ...state, comments };
      },
    },
  });
}

export type ChangesStore = ReturnType<typeof createChangesStore>;

/** Finds one turn's changes inside the store snapshot. */
export function findTurnChanges(
  state: ChangesViewState,
  sessionId: SessionId,
  turnId: TurnId,
): TurnChanges | undefined {
  return state.bySession[sessionId]?.find((item) => item.turnId === turnId);
}

/** Finds the latest turn in `sessionId` that still has undoable changes. */
export function findLatestUndoableTurn(state: ChangesViewState, sessionId: SessionId): TurnChanges | undefined {
  const turns = state.bySession[sessionId];
  if (turns === undefined) return undefined;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn && canBulkUndo(turn)) return turn;
  }
  return undefined;
}

export function canBulkUndo(turn: TurnChanges): boolean {
  return (
    turn.canUndo && turn.files.some((file) => file.stored && file.state === "applied" && file.origin !== "unknown")
  );
}
