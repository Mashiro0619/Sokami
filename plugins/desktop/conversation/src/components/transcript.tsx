// The transcript: the one scrolling region of a conversation, its turns, the boundary of a fork, the "to bottom"
// button and the announcements.

import type { TurnId } from "@sokami/contracts";
import type { TurnView } from "@sokami/desktop-sessions";
import type { CompactionEntry, SessionMarker, TurnStatus } from "@sokami/host-sessions/protocol";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import {
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
  useMessageScroller,
} from "@sokami/ui-desktop/components/message-scroller";
import { preferredScrollBehavior } from "@sokami/ui-desktop/lib/motion";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { findRevealTargetTurn, forkBoundary, partitionSessionMarkers, turnEntries } from "../turn-view.ts";
import type { RevealTarget, ScrollState } from "../view-store.ts";
import { CompactionMarker } from "./compaction-marker.tsx";
import { ForkBoundary } from "./fork-boundary.tsx";
import { SessionSwitchMarkerGroup } from "./session-switch-marker.tsx";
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
  /** Model / reasoning / protocol and permission-mode switch markers in chronological order. */
  markers?: readonly SessionMarker[];
  /** The turns whose row of retried turns is expanded. */
  supersededOpen: readonly TurnId[];
  /** Where the session was scrolled to when it was left; `null` when it is opened for the first time. */
  savedScroll: ScrollState | null;
  /**
   * Where the session was forked from: how many of its turns were copied, and the source's title, `null` when
   * the source is not in the list any more. `null` for a session that is not a fork.
   */
  origin: { readonly inheritedTurns: number; readonly title: string | null } | null;
  /** Narrower horizontal padding when embedded inside the right Workbench panel. */
  compact?: boolean;
  /** Optional jump-to-turn request initiated from full-text search. */
  pendingReveal?: RevealTarget | null;
  onSupersededOpenChange(turnId: TurnId, open: boolean): void;
  /** Called once `pendingReveal` has been scrolled into view. */
  onRevealConsumed?(turnId: TurnId): void;
  /** The session is being left: where it is scrolled to. */
  onLeave(scroll: ScrollState): void;
  /** Opens the session this one was forked from. */
  onOpenOrigin(): void;
}

/** Groups consecutive switch markers while interleaving compaction checkpoints in strict `seq` order. */
function interleaveBoundaryItems(
  compactions: readonly CompactionEntry[],
  markers: readonly SessionMarker[],
): (
  | { readonly kind: "compaction"; readonly seq: number; readonly compaction: CompactionEntry }
  | { readonly kind: "markers"; readonly seq: number; readonly markers: SessionMarker[] }
)[] {
  const flat: (
    | { readonly kind: "compaction"; readonly seq: number; readonly compaction: CompactionEntry }
    | { readonly kind: "marker"; readonly seq: number; readonly marker: SessionMarker }
  )[] = [
    ...compactions.map((compaction) => ({ kind: "compaction" as const, seq: compaction.afterSeq, compaction })),
    ...markers.map((marker) => ({ kind: "marker" as const, seq: marker.seq, marker })),
  ];
  flat.sort((a, b) => a.seq - b.seq);

  const grouped: (
    | { readonly kind: "compaction"; readonly seq: number; readonly compaction: CompactionEntry }
    | { readonly kind: "markers"; readonly seq: number; readonly markers: SessionMarker[] }
  )[] = [];
  for (const item of flat) {
    if (item.kind === "compaction") {
      grouped.push(item);
      continue;
    }
    const prev = grouped.at(-1);
    if (prev?.kind === "markers") {
      prev.markers.push(item.marker);
    } else {
      grouped.push({ kind: "markers", seq: item.seq, markers: [item.marker] });
    }
  }
  return grouped;
}

/** Mounted for one session: leaving it and coming back is a new mount that starts from `savedScroll`. */
export function Transcript(props: TranscriptProps) {
  const {
    turns,
    compactions = [],
    markers = [],
    supersededOpen,
    savedScroll,
    origin,
    compact = false,
    pendingReveal = null,
    onSupersededOpenChange,
    onRevealConsumed,
    onLeave,
    onOpenOrigin,
    ...context
  } = props;
  const { t } = context;
  const scroller = useMessageScroller();
  const viewport = useRef<HTMLDivElement>(null);
  // Where the user's scrolling left the view; `null` until anything scrolled.
  const position = useRef<ScrollState | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<TurnId | null>(null);
  const [expandedReveal, setExpandedReveal] = useState<{ turnId: TurnId; nonce: number } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const entries = useMemo(() => turnEntries(turns), [turns]);
  const lastTurn = turns.at(-1);
  // The entry the boundary of a fork stands above; past the last one while the session has no turn of its own.
  const boundary = origin === null ? null : forkBoundary(entries, origin.inheritedTurns);
  const partitioned = useMemo(() => partitionSessionMarkers(entries, markers, boundary), [entries, markers, boundary]);
  const afterForkCompactions = useMemo(
    () => (boundary === null ? [] : compactions.filter((c) => c.afterFork === true)),
    [compactions, boundary],
  );
  const afterForkItems = useMemo(
    () => interleaveBoundaryItems(afterForkCompactions, partitioned.afterForkBoundary),
    [afterForkCompactions, partitioned.afterForkBoundary],
  );
  const boundaryRow =
    origin === null ? null : (
      <>
        <ForkBoundary title={origin.title} t={t} onOpen={onOpenOrigin} />
        {afterForkItems.map((entry) =>
          entry.kind === "compaction" ? (
            <CompactionMarker
              key={entry.compaction.id}
              compaction={entry.compaction}
              connected={context.connected}
              t={t}
            />
          ) : (
            <SessionSwitchMarkerGroup key={`af:${entry.seq}`} markers={entry.markers} t={t} />
          ),
        )}
      </>
    );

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
  // Skip restoring `savedScroll` when an explicit jump-to-turn reveal is pending for this mount.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the mount restores, and only the unmount saves.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element !== null && pendingReveal === null && savedScroll !== null && !savedScroll.following) {
      element.scrollTop = savedScroll.top;
    }
    return () => {
      if (position.current !== null) onLeave(position.current);
    };
  }, []);

  // Clear highlight timer on unmount.
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // Jump-to-turn reveal (e.g. from full-text search): wait until the target turn is present in `entries`,
  // expand folded superseded attempts if needed, scroll centered, and pulse a subtle semantic highlight ring.
  const consumedRevealNonceRef = useRef<number | null>(null);
  const supersededOpenRef = useRef(supersededOpen);
  supersededOpenRef.current = supersededOpen;
  const onSupersededOpenChangeRef = useRef(onSupersededOpenChange);
  onSupersededOpenChangeRef.current = onSupersededOpenChange;
  const onRevealConsumedRef = useRef(onRevealConsumed);
  onRevealConsumedRef.current = onRevealConsumed;

  const revealNonce = pendingReveal?.nonce ?? null;
  const revealTurnId = pendingReveal?.turnId ?? null;
  const revealExpandTraces = pendingReveal?.expandTraces === true;
  useEffect(() => {
    if (revealTurnId === null || revealNonce === null || consumedRevealNonceRef.current === revealNonce) return;
    const target = findRevealTargetTurn(entries, revealTurnId);
    if (target === null) return;
    consumedRevealNonceRef.current = revealNonce;
    if (target.expandSuperseded && !supersededOpenRef.current.includes(target.entryTurnId)) {
      onSupersededOpenChangeRef.current(target.entryTurnId, true);
    }
    if (revealExpandTraces) {
      setExpandedReveal({ turnId: target.entryTurnId, nonce: revealNonce });
    }
    let cancelled = false;
    let done = false;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      const performScroll = (): void => {
        if (cancelled) return;
        done = true;
        scroller.scrollToMessage(target.entryTurnId, { align: "center", behavior: preferredScrollBehavior() });
        setHighlightedTurnId(target.entryTurnId);
        if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedTurnId((current) => (current === target.entryTurnId ? null : current));
          highlightTimerRef.current = null;
        }, 2200);
        onRevealConsumedRef.current?.(revealTurnId);
      };
      if (target.expandSuperseded || revealExpandTraces) {
        frame2 = requestAnimationFrame(performScroll);
      } else {
        performScroll();
      }
    });
    return () => {
      cancelled = true;
      if (!done && consumedRevealNonceRef.current === revealNonce) {
        consumedRevealNonceRef.current = null;
      }
      cancelAnimationFrame(frame1);
      if (frame2 !== 0) cancelAnimationFrame(frame2);
    };
  }, [revealTurnId, revealNonce, revealExpandTraces, entries, scroller]);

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
      <div
        className={
          compact
            ? "mx-auto flex min-h-0 w-full max-w-[808px] flex-1 flex-col items-center justify-center px-4"
            : "mx-auto flex min-h-0 w-full max-w-[808px] flex-1 flex-col items-center justify-center px-6"
        }
      >
        {boundaryRow ?? (
          <Empty className="border-0 py-8">
            <EmptyHeader>
              <EmptyDescription>{t("conversation.transcript.empty")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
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
        <MessageScrollerContent
          className={
            compact ? "mx-auto w-full max-w-[808px] px-4 pt-2 pb-4" : "mx-auto w-full max-w-[808px] px-6 pt-2 pb-6"
          }
        >
          {compactions
            .filter((c) => c.afterTurnId === null)
            .map((c) => (
              <CompactionMarker key={c.id} compaction={c} connected={context.connected} t={t} />
            ))}
          {entries.map(({ turn, replaced, last }, index) => {
            const inlineMarkers = partitioned.inlineByTurn.get(turn.id);
            const afterReplaced = partitioned.afterReplacedByEntry.get(turn.id);
            const turnCompactions = compactions.filter(
              (c) =>
                !(boundary !== null && c.afterFork === true) &&
                (c.afterTurnId === turn.id || replaced.some((r) => r.id === c.afterTurnId)),
            );
            const afterTurnMarkers = partitioned.afterTurnByEntry.get(turn.id) ?? [];
            const boundaryItems = interleaveBoundaryItems(turnCompactions, afterTurnMarkers);
            return (
              <Fragment key={turn.id}>
                {index === boundary ? boundaryRow : null}
                <MessageScrollerItem
                  messageId={turn.id}
                  className={cn(
                    "-mx-2 -my-1 flex flex-col gap-3 rounded-xl px-2 py-1 transition-[box-shadow,background-color] duration-300",
                    highlightedTurnId === turn.id &&
                      "[content-visibility:visible] bg-warning/10 ring-2 ring-warning/60 ring-offset-4 ring-offset-background",
                  )}
                >
                  {replaced.length === 0 ? null : (
                    <ReplacedTurns
                      {...turnContext}
                      turns={replaced}
                      inlineByTurn={partitioned.inlineByTurn}
                      afterTurn={partitioned.afterReplacedTurn}
                      open={supersededOpen.includes(turn.id)}
                      onOpenChange={(open) => onSupersededOpenChange(turn.id, open)}
                    />
                  )}
                  {afterReplaced === undefined ? null : <SessionSwitchMarkerGroup markers={afterReplaced} t={t} />}
                  <Turn
                    {...turnContext}
                    turn={turn}
                    last={last}
                    {...(inlineMarkers === undefined ? {} : { inlineMarkers })}
                    {...(expandedReveal !== null && expandedReveal.turnId === turn.id
                      ? { expandTracesNonce: expandedReveal.nonce }
                      : {})}
                  />
                </MessageScrollerItem>
                {boundaryItems.map((entry) =>
                  entry.kind === "compaction" ? (
                    <CompactionMarker
                      key={entry.compaction.id}
                      compaction={entry.compaction}
                      connected={context.connected}
                      t={t}
                    />
                  ) : (
                    <SessionSwitchMarkerGroup key={`ms:${entry.seq}`} markers={entry.markers} t={t} />
                  ),
                )}
              </Fragment>
            );
          })}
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
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </>
  );
}
