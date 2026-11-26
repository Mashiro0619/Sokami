// The transcript: the one scrolling region of a conversation, its turns, the boundary of a fork, the "to bottom"
// button and the announcements.

import type { TurnId } from "@sokami/contracts";
import type { TurnView } from "@sokami/desktop-sessions";
import type { CompactionEntry, TurnStatus } from "@sokami/host-sessions/protocol";
import {
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
  useMessageScroller,
} from "@sokami/ui-desktop/components/message-scroller";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { forkBoundary, turnEntries } from "../turn-view.ts";
import type { ScrollState } from "../view-store.ts";
import { CompactionMarker } from "./compaction-marker.tsx";
import { ForkBoundary } from "./fork-boundary.tsx";
import { ReplacedTurns, Turn, type TurnContext } from "./turn.tsx";

/** How close to the end still counts as being there; the same number the scroller is given. */
export const SCROLL_EDGE_THRESHOLD = 24;

const ANNOUNCEMENT = {
  completed: "conversation.status.announceCompleted",
  interrupted: "conversation.status.announceStopped",
  failed: "conversation.status.announceFailed",
} as const satisfies Record<Exclude<TurnStatus, "running">, string>;

export interface TranscriptProps extends TurnContext {
  turns: readonly TurnView[];
  /** Compaction checkpoints rendered as collapsible timeline Markers. */
  compactions?: readonly CompactionEntry[];
  /** The turns whose row of retried turns is expanded. */
  supersededOpen: readonly TurnId[];
  /** Where the session was scrolled to when it was left; `null` when it is opened for the first time. */
  savedScroll: ScrollState | null;
  /**
   * Where the session was forked from: how many of its turns were copied, and the source's title, `null` when
   * the source is not in the list any more. `null` for a session that is not a fork.
   */
  origin: { readonly inheritedTurns: number; readonly title: string | null } | null;
  onSupersededOpenChange(turnId: TurnId, open: boolean): void;
  /** The session is being left: where it is scrolled to. */
  onLeave(scroll: ScrollState): void;
  /** Opens the session this one was forked from. */
  onOpenOrigin(): void;
}

/** Mounted for one session: leaving it and coming back is a new mount that starts from `savedScroll`. */
export function Transcript(props: TranscriptProps) {
  const {
    turns,
    compactions = [],
    supersededOpen,
    savedScroll,
    origin,
    onSupersededOpenChange,
    onLeave,
    onOpenOrigin,
    ...context
  } = props;
  const { t } = context;
  const scroller = useMessageScroller();
  const viewport = useRef<HTMLDivElement>(null);
  // Where the user's scrolling left the view; `null` until anything scrolled.
  const position = useRef<ScrollState | null>(null);
  const entries = useMemo(() => turnEntries(turns), [turns]);
  const lastTurn = turns.at(-1);
  // The entry the boundary of a fork stands above; past the last one while the session has no turn of its own.
  const boundary = origin === null ? null : forkBoundary(entries, origin.inheritedTurns);
  const boundaryRow = origin === null ? null : <ForkBoundary title={origin.title} t={t} onOpen={onOpenOrigin} />;

  // A control that goes away once it is pressed ("to bottom", and "retry", whose turn is folded) would leave
  // the focus nowhere: it is handed to the scrolling region the control was in.
  const focusRegion = (): void => viewport.current?.focus({ preventScroll: true });
  const turnContext: TurnContext = {
    ...context,
    onRetry: (turnId) => {
      context.onRetry(turnId);
      focusRegion();
    },
  };

  // The end of a turn is announced once; what streams in is not read out word by word.
  const [announcement, setAnnouncement] = useState("");
  const [seen, setSeen] = useState({ id: lastTurn?.id, status: lastTurn?.status });
  if (seen.id !== lastTurn?.id || seen.status !== lastTurn?.status) {
    setSeen({ id: lastTurn?.id, status: lastTurn?.status });
    // Only a turn seen running and now ended: a session opened with its turns already over says nothing.
    const wasRunning = lastTurn !== undefined && seen.id === lastTurn.id && seen.status === "running";
    const status = lastTurn?.status;
    // A turn the user did not stop was cut off: by the Host going away, as its status line says.
    const cutOff = status === "interrupted" && lastTurn?.interruptReason !== "user";
    setAnnouncement(
      !wasRunning || status === undefined || status === "running"
        ? ""
        : t(cutOff ? "conversation.status.announceInterrupted" : ANNOUNCEMENT[status]),
    );
  }

  // Scroll positions are the browser's. A session left while reading comes back to where it was; one left
  // at the end, or opened for the first time, starts at the end, which is the scroller's own default.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the mount restores, and only the unmount saves.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element !== null && savedScroll !== null && !savedScroll.following) element.scrollTop = savedScroll.top;
    return () => {
      if (position.current !== null) onLeave(position.current);
    };
  }, []);

  // A new turn (a message was sent, or the last turn retried) takes the view to the end and follows again.
  const lastTurnId = lastTurn?.id;
  const known = useRef(lastTurnId);
  useEffect(() => {
    if (known.current === lastTurnId) return;
    known.current = lastTurnId;
    if (lastTurnId !== undefined) scroller.scrollToEnd({ behavior: "instant" });
  }, [lastTurnId, scroller]);

  if (turns.length === 0) {
    return (
      <div className="mx-auto flex min-h-0 w-full max-w-[808px] flex-1 flex-col items-center justify-center px-6">
        {boundaryRow}
      </div>
    );
  }
  return (
    <>
      <MessageScrollerViewport
        ref={viewport}
        aria-label={t("conversation.transcript.label")}
        onScroll={(event) => {
          const element = event.currentTarget;
          const fromEnd = element.scrollHeight - element.scrollTop - element.clientHeight;
          position.current = { top: element.scrollTop, following: fromEnd <= SCROLL_EDGE_THRESHOLD };
        }}
      >
        <MessageScrollerContent className="mx-auto w-full max-w-[808px] px-6 pt-2 pb-6">
          {compactions
            .filter((c) => c.afterTurnId === null)
            .map((c) => (
              <CompactionMarker key={c.id} compaction={c} t={t} />
            ))}
          {entries.map(({ turn, replaced, last }, index) => (
            <Fragment key={turn.id}>
              {index === boundary ? boundaryRow : null}
              <MessageScrollerItem messageId={turn.id} className="flex flex-col gap-3">
                {replaced.length === 0 ? null : (
                  <ReplacedTurns
                    {...turnContext}
                    turns={replaced}
                    open={supersededOpen.includes(turn.id)}
                    onOpenChange={(open) => onSupersededOpenChange(turn.id, open)}
                  />
                )}
                <Turn {...turnContext} turn={turn} last={last} />
              </MessageScrollerItem>
              {compactions
                .filter((c) => c.afterTurnId === turn.id || replaced.some((r) => r.id === c.afterTurnId))
                .map((c) => (
                  <CompactionMarker key={c.id} compaction={c} t={t} />
                ))}
            </Fragment>
          ))}
          {boundary === entries.length ? boundaryRow : null}
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton
        label={t("conversation.transcript.toBottom")}
        variant="outline"
        className="rounded-full bg-popover data-[direction=end]:bottom-3"
        onClick={(event) => {
          // The scroller's own handler blurs the button and scrolls; done here instead, with the focus kept.
          event.preventDefault();
          scroller.scrollToEnd({ behavior: "instant" });
          focusRegion();
        }}
      />
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </>
  );
}
