// The view store of the desktop plugin `conversation`: scrolling, what is expanded, and the retry and the fork under way.

import type { ItemId, SessionId, TurnId } from "@sokami/contracts";
import type { ForkCut } from "@sokami/host-sessions/protocol";
import { defineStore } from "@sokami/store";
import type { VirtualWindow } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import type { ShownError } from "./errors.ts";

/** Where a session's conversation is scrolled to. */
export interface ScrollState {
  /** `scrollTop` when the session was left. */
  readonly top: number;
  /** The view was following the end. */
  readonly following: boolean;
  readonly anchor?: {
    turnId: TurnId;
    offset: number;
    /** The visible message or trace is more stable than the top of its turn when preceding content reflows. */
    item?: { key: string; offset: number };
  };
  readonly viewport?: VirtualWindow;
}

/** The retry of a session's last turn, from the click to its outcome. */
export type RetryState =
  | { readonly turnId: TurnId; readonly phase: "pending" }
  | { readonly turnId: TurnId; readonly phase: "failed"; readonly error: ShownError; readonly tailAtFailure?: TurnId };

/** A fork of a session at one of its turns, from the click to its outcome. Making the new session ends it. */
export type ForkState =
  | { readonly turnId: TurnId; readonly cut: ForkCut; readonly phase: "pending" }
  | { readonly turnId: TurnId; readonly cut: ForkCut; readonly phase: "failed"; readonly error: ShownError };

/** What the interface remembers about one session, for this run only. */
export interface SessionViewState {
  readonly scroll: ScrollState | null;
  /** The thinking blocks the user explicitly expanded: item id, a colon, the block's index. */
  readonly thinking: readonly string[];
  /** The thinking blocks the user explicitly collapsed (overriding preview or expanded mode). */
  readonly thinkingClosed: readonly string[];
  /** The long user messages shown in full. */
  readonly userMessages: readonly ItemId[];
  /** The turns whose row of retried turns is expanded. */
  readonly superseded: readonly TurnId[];
  /** The error details the user opened or closed; without an entry the default of the error applies. */
  readonly details: Readonly<Partial<Record<ItemId, boolean>>>;
  /** Fold state remembered per trace segment / inner tool group key so session switches & settling keep user choices. */
  readonly traceOpen: Readonly<Record<string, boolean>>;
  readonly retry: RetryState | null;
  readonly fork: ForkState | null;
}

/** A pending jump-to-turn request initiated from full-text search or another plugin. */
export interface RevealTarget {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly itemId?: ItemId;
  /** When true (e.g. search hit inside `tool_output`), auto-expand collapsed trace & tool groups in that turn. */
  readonly expandTraces?: boolean;
  /** Monotonic counter so repeatedly revealing the same turn still re-triggers scrolling & highlight. */
  readonly nonce: number;
}

export interface ConversationViewState {
  readonly revealNonce: number;
  readonly sessions: Readonly<Partial<Record<SessionId, SessionViewState>>>;
  /** The error below the project picker of the new-session view, until its menu is opened again. */
  readonly addProjectError: ShownError | null;
  /** Pending scroll-and-highlight request waiting for the target session's transcript to mount/load. */
  readonly pendingReveal: RevealTarget | null;
}

/** What a session shows before anything was touched. Shared and never changed. */
export const EMPTY_SESSION: SessionViewState = {
  scroll: null,
  thinking: [],
  thinkingClosed: [],
  userMessages: [],
  superseded: [],
  details: {},
  traceOpen: {},
  retry: null,
  fork: null,
};

/** The key of a thinking block. */
export function thinkingKey(itemId: ItemId, index: number): string {
  return `${itemId}:${index}`;
}

function toggled<T>(list: readonly T[], value: T, on: boolean): readonly T[] {
  if (list.includes(value) === on) return list;
  return on ? [...list, value] : list.filter((item) => item !== value);
}

function sameError(a: ShownError | null, b: ShownError | null): boolean {
  return a === b || (a !== null && b !== null && a.message === b.message && a.details === b.details);
}

function sameRetry(a: RetryState | null, b: RetryState | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.turnId !== b.turnId || a.phase !== b.phase) return false;
  return a.phase !== "failed" || (b.phase === "failed" && sameError(a.error, b.error));
}

function sameFork(a: ForkState | null, b: ForkState | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.turnId !== b.turnId || a.cut !== b.cut || a.phase !== b.phase) return false;
  return a.phase !== "failed" || (b.phase === "failed" && sameError(a.error, b.error));
}

function withSession(
  state: ConversationViewState,
  sessionId: SessionId,
  change: (session: SessionViewState) => SessionViewState,
): ConversationViewState {
  const before = state.sessions[sessionId] ?? EMPTY_SESSION;
  const after = change(before);
  return after === before ? state : { ...state, sessions: { ...state.sessions, [sessionId]: after } };
}

/** Creates the store the main area's registrations share. Every operation returns the same state when nothing changes. */
export function createConversationViewStore() {
  return defineStore({
    init: (): ConversationViewState => ({ sessions: {}, addProjectError: null, pendingReveal: null, revealNonce: 0 }),
    actions: {
      setScroll: (state, sessionId: SessionId, scroll: ScrollState) =>
        withSession(state, sessionId, (session) =>
          session.scroll?.top === scroll.top &&
          session.scroll.following === scroll.following &&
          session.scroll.anchor?.turnId === scroll.anchor?.turnId &&
          session.scroll.anchor?.offset === scroll.anchor?.offset &&
          session.scroll.anchor?.item?.key === scroll.anchor?.item?.key &&
          session.scroll.anchor?.item?.offset === scroll.anchor?.item?.offset &&
          session.scroll.viewport === scroll.viewport
            ? session
            : { ...session, scroll },
        ),
      setThinkingOpen: (state, sessionId: SessionId, itemId: ItemId, index: number, open: boolean) =>
        withSession(state, sessionId, (session) => {
          const key = thinkingKey(itemId, index);
          const thinking = toggled(session.thinking, key, open);
          const thinkingClosed = toggled(session.thinkingClosed, key, !open);
          return thinking === session.thinking && thinkingClosed === session.thinkingClosed
            ? session
            : { ...session, thinking, thinkingClosed };
        }),
      setUserMessageOpen: (state, sessionId: SessionId, itemId: ItemId, open: boolean) =>
        withSession(state, sessionId, (session) => {
          const userMessages = toggled(session.userMessages, itemId, open);
          return userMessages === session.userMessages ? session : { ...session, userMessages };
        }),
      setSupersededOpen: (state, sessionId: SessionId, turnId: TurnId, open: boolean) =>
        withSession(state, sessionId, (session) => {
          const superseded = toggled(session.superseded, turnId, open);
          return superseded === session.superseded ? session : { ...session, superseded };
        }),
      setDetailsOpen: (state, sessionId: SessionId, itemId: ItemId, open: boolean) =>
        withSession(state, sessionId, (session) =>
          session.details[itemId] === open ? session : { ...session, details: { ...session.details, [itemId]: open } },
        ),
      setTraceOpen: (state, sessionId: SessionId, traceKey: string, open: boolean) =>
        withSession(state, sessionId, (session) =>
          session.traceOpen[traceKey] === open
            ? session
            : { ...session, traceOpen: { ...session.traceOpen, [traceKey]: open } },
        ),
      setRetry: (state, sessionId: SessionId, retry: RetryState | null) =>
        withSession(state, sessionId, (session) => (sameRetry(session.retry, retry) ? session : { ...session, retry })),
      setFork: (state, sessionId: SessionId, fork: ForkState | null) =>
        withSession(state, sessionId, (session) => (sameFork(session.fork, fork) ? session : { ...session, fork })),
      setAddProjectError: (state, error: ShownError | null) =>
        sameError(state.addProjectError, error) ? state : { ...state, addProjectError: error },
      requestReveal: (state, sessionId: SessionId, turnId: TurnId, expandTraces?: boolean, itemId?: ItemId) => ({
        ...state,
        revealNonce: state.revealNonce + 1,
        pendingReveal: {
          sessionId,
          turnId,
          ...(itemId ? { itemId } : {}),
          ...(expandTraces === true ? { expandTraces: true } : {}),
          nonce: state.revealNonce + 1,
        },
      }),
      clearReveal: (state, sessionId: SessionId, turnId: TurnId) =>
        state.pendingReveal?.sessionId === sessionId && state.pendingReveal.turnId === turnId
          ? { ...state, pendingReveal: null }
          : state,
      /** Forgets everything about a session that no longer exists. */
      dropSession: (state, sessionId: SessionId) => {
        const dropReveal = state.pendingReveal?.sessionId === sessionId;
        if (!(sessionId in state.sessions) && !dropReveal) return state;
        const { [sessionId]: _dropped, ...sessions } = state.sessions;
        return { ...state, sessions, ...(dropReveal ? { pendingReveal: null } : {}) };
      },
    },
  });
}

/** The store's handle. */
export type ConversationViewStore = ReturnType<typeof createConversationViewStore>;
