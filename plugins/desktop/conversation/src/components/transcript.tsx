import type { ReadCompaction } from "../read-compaction.ts";
// The transcript: the one scrolling region of a conversation, its turns, the boundary of a fork, the "to bottom"
// button and the announcements.

import { isId, type TurnId } from "@sokami/contracts";
import type { HistoryAction, SessionView } from "@sokami/desktop-sessions";
import type { CompactionEntry, SessionMarker, TurnStatus } from "@sokami/host-sessions/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import {
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
  useMessageScroller,
} from "@sokami/ui-desktop/components/message-scroller";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { findRevealTargetTurn, forkBoundary, partitionSessionMarkers, turnEntries } from "../turn-view.ts";
import type { RevealTarget, ScrollState } from "../view-store.ts";
import { CompactionMarker } from "./compaction-marker.tsx";
import { ForkBoundary } from "./fork-boundary.tsx";
import { PinTurn } from "./row-pin.ts";
import { SessionSwitchMarkerGroup } from "./session-switch-marker.tsx";
import { ReplacedTurns, type TraceReveal, Turn, type TurnContext } from "./turn.tsx";

/** How close to the end still counts as being there; the same number the scroller is given. */
export const SCROLL_EDGE_THRESHOLD = 24;

const NO_COMPACTIONS: readonly CompactionEntry[] = [];
const NO_MARKERS: readonly SessionMarker[] = [];

function visibleReadingItem(row: HTMLElement, top: number) {
  for (const element of row.querySelectorAll<HTMLElement>("[data-reading-item]")) {
    const box = element.getBoundingClientRect();
    const key = element.dataset.readingItem;
    if (key && box.height > 0 && box.bottom > top) {
      // The first row of a page can start partway through a turn. Preserve a
      // visible item's top gap so a later seek starts from the same item.
      if (box.top > top && row.getBoundingClientRect().top < top - 1) return undefined;
      // An expanded trace wraps many tool rows. Prefer the actual tool at
      // the top edge so that changes to its siblings do not shift the anchor.
      let item = { key, offset: top - box.top };
      for (const child of element.querySelectorAll<HTMLElement>("[data-reading-item]")) {
        const bounds = child.getBoundingClientRect();
        if (bounds.top > top) break;
        if (child.dataset.readingItem && bounds.bottom > top && readingItemExposed(child, row)) {
          item = { key: child.dataset.readingItem, offset: top - bounds.top };
        }
      }
      const turn = element.closest<HTMLElement>("[data-reading-turn]")?.dataset.readingTurn;
      return { turnId: isId("trn", turn) ? turn : undefined, item };
    }
  }
  return undefined;
}

// The child's box exists while the clipping panels around it still have zero height.
function readingItemExposed(item: HTMLElement, row: HTMLElement) {
  const box = item.getBoundingClientRect();
  if (!box.height) return false;
  for (let panel = item.parentElement; panel && panel !== row; panel = panel.parentElement) {
    if (!panel.dataset.slot?.endsWith("collapsible-content")) continue;
    const bounds = panel.getBoundingClientRect();
    if (box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1) return false;
  }
  return true;
}

const ANNOUNCEMENT = {
  completed: "conversation.status.announceCompleted",
  interrupted: "conversation.status.announceStopped",
  failed: "conversation.status.announceFailed",
} as const satisfies Record<Exclude<TurnStatus, "running">, string>;

export interface TranscriptProps extends TurnContext {
  history: SessionView;
  onReadCompaction: ReadCompaction;
  onReadOlder(sessionId: SessionView["sessionId"]): void;
  onReadWindow(sessionId: SessionView["sessionId"], target: HistoryAction): void;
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
    history: live,
    onReadOlder,
    onReadWindow,
    onReadCompaction,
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
  const history = live.reading ?? live;
  const { turns, compactions = NO_COMPACTIONS, markers = NO_MARKERS } = history;
  const scroller = useMessageScroller();
  const viewport = useRef<HTMLDivElement>(null);
  // Where the user's scrolling left the view; `null` until anything scrolled.
  const position = useRef<ScrollState | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<TurnId | null>(null);
  const [expandedReveal, setExpandedReveal] = useState<TraceReveal | null>(() => {
    const anchor = savedScroll?.anchor;
    if (pendingReveal || savedScroll?.following || !anchor || !isId("itm", anchor.item?.key)) return null;
    return { turnId: anchor.turnId, nonce: 0, itemId: anchor.item.key };
  });
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const entries = useMemo(() => turnEntries(turns), [turns]);
  const lastTurn = live.turns.at(-1);
  // The entry the boundary of a fork stands above; past the last one while the session has no turn of its own.
  const offset = history.turnOffset ?? 0;
  const boundary =
    origin === null || offset > origin.inheritedTurns ? null : forkBoundary(entries, origin.inheritedTurns - offset);
  const byTurn = useMemo(() => {
    const index = new Map<TurnId | null, CompactionEntry[]>();
    for (const compaction of compactions) {
      if (boundary !== null && compaction.afterFork) continue;
      const key = compaction.afterTurnId;
      const bucket = index.get(key);
      if (bucket) bucket.push(compaction);
      else index.set(key, [compaction]);
    }
    return index;
  }, [compactions, boundary]);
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
              sessionId={context.sessionId}
              read={onReadCompaction}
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
  const focusRegion = useCallback((): void => viewport.current?.focus({ preventScroll: true }), []);
  const retry = context.onRetry;
  const onRetry = useCallback(
    (turnId: TurnId) => {
      retry(turnId);
      focusRegion();
    },
    [retry, focusRegion],
  );
  const turnContext: TurnContext = { ...context, onRetry };

  // The end of a turn is announced once; what streams in is not read out word by word.
  const [announcement, setAnnouncement] = useState("");
  const [seen, setSeen] = useState({ id: lastTurn?.id, status: lastTurn?.status });
  if (seen.id !== lastTurn?.id || seen.status !== lastTurn?.status) {
    setSeen({ id: lastTurn?.id, status: lastTurn?.status });
    // Only a turn seen running and now ended: a session opened with its turns already over says nothing.
    const wasRunning = lastTurn !== undefined && seen.id === lastTurn.id && seen.status === "running";
    const status = lastTurn?.status;
    const reason = lastTurn?.interruptReason;
    setAnnouncement(
      !wasRunning || status === undefined || status === "running"
        ? ""
        : status !== "interrupted" || reason === "user"
          ? t(ANNOUNCEMENT[status])
          : t(
              reason === "schedule_timeout"
                ? "conversation.status.scheduleTimeout"
                : "conversation.status.announceInterrupted",
            ),
    );
  }

  const [pins, setPins] = useState<ReadonlyMap<TurnId, number>>(() => new Map());
  const pin = useCallback((turnId: TurnId) => {
    setPins((current) => new Map(current).set(turnId, (current.get(turnId) ?? 0) + 1));
    return () => {
      setPins((current) => {
        const next = new Map(current);
        const count = (current.get(turnId) ?? 1) - 1;
        if (count) next.set(turnId, count);
        else next.delete(turnId);
        return next;
      });
    };
  }, []);
  const revealTurnId = pendingReveal?.turnId ?? null;
  const pinned = useMemo(
    () =>
      pins.size === 0 && !revealTurnId
        ? []
        : entries.flatMap((entry, index) =>
            pins.has(entry.turn.id) ||
            entry.turn.id === revealTurnId ||
            entry.replaced.some((turn) => pins.has(turn.id) || turn.id === revealTurnId)
              ? [index]
              : [],
          ),
    [pins, entries, revealTurnId],
  );
  const getScrollElement = useCallback(() => viewport.current, []);
  const getKey = useCallback((index: number) => entries[index]?.turn.id ?? String(index), [entries]);
  const paddingStart = history.olderCursor ? 54 : 10;
  const estimate = 280;
  const gap = 32;
  const [initial] = useState(() => {
    const anchor = savedScroll?.anchor;
    const saved = savedScroll?.viewport;
    if (!saved || !anchor || savedScroll?.following || pendingReveal) return undefined;
    const row = saved.measured.find((item) => item.key === anchor.turnId);
    if (!row || entries[row.index]?.turn.id !== anchor.turnId) return undefined;
    let offset = paddingStart + row.index * (estimate + gap) + anchor.offset;
    for (const entry of saved.measured) if (entry.index < row.index) offset += entry.size - estimate;
    return { window: saved, offset };
  });
  // On a cache hit the visible rows are already measured. Defer neighbouring turns until after the reading view.
  const overscan = useDeferredValue(1, initial ? 0 : 1);
  // Track active pointer interaction (e.g. dragging the scrollbar thumb during streaming) so auto-follow yields immediately.
  const [pointerDragging, setPointerDragging] = useState(false);
  useEffect(() => {
    if (!pointerDragging) return;
    const release = () => setPointerDragging(false);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, [pointerDragging]);
  const rows = useVirtualRows({
    ...(initial ? { initial } : {}),
    count: entries.length,
    getScrollElement,
    getKey,
    rowHeight: estimate,
    anchorEnd: !pointerDragging,
    followOnAppend: !live.reading && !pointerDragging,
    gap,
    overscan,
    pinnedIndices: pinned,
    paddingStart,
    paddingEnd: compact ? 16 : 24,
  });
  const windowRows = useRef(rows.getVirtualItems());
  windowRows.current = rows.getVirtualItems();
  const [unseen, setUnseen] = useState(0);
  const initialized = useRef(false);
  const cancelRestoration = useRef<(() => void) | null>(null);
  const firstScroll = useRef(savedScroll);
  const sessionId = context.sessionId;
  const requestOlder = useCallback(() => onReadOlder(sessionId), [onReadOlder, sessionId]);

  // A successful local send cancels both a queued search and a saved position, even
  // when the send receipt arrives before the corresponding live turn.
  const sent = useRef(live.ownTurnId);
  const dismissedReveal = useRef<number | undefined>(undefined);
  const dismissPosition = useCallback(() => {
    cancelRestoration.current?.();
    initialized.current = true;
    firstScroll.current = null;
    if (pendingReveal) {
      dismissedReveal.current = pendingReveal.nonce;
      onRevealConsumed?.(pendingReveal.turnId);
    }
  }, [pendingReveal, onRevealConsumed]);
  useLayoutEffect(() => {
    if (!live.ownTurnId || sent.current === live.ownTurnId) return;
    sent.current = live.ownTurnId;
    dismissPosition();
  }, [live.ownTurnId, dismissPosition]);

  const initialEntry = firstScroll.current?.anchor;
  const restoring = initialEntry !== undefined && !initialized.current;
  const wantedTurn = pendingReveal?.turnId ?? (restoring ? initialEntry.turnId : null);
  const key = restoring ? initialEntry.item?.key.replace(/^(?:trace|collab):/, "") : undefined;
  const wantedItem = pendingReveal?.itemId ?? (!pendingReveal && isId("itm", key) ? key : undefined);
  const missingTarget =
    !!wantedTurn && !turns.some((turn) => turn.id === wantedTurn && (!wantedItem || turn.itemIds.includes(wantedItem)));
  useLayoutEffect(() => {
    if (!wantedTurn || !context.connected) return;
    if (pendingReveal ? dismissedReveal.current === pendingReveal.nonce : initialized.current) return;
    const pending = live.readingRequest?.target;
    if (!missingTarget && (!pending || pending === "newer")) return;
    if (pending && pending !== "newer" && pending.turnId === wantedTurn && pending.itemId === wantedItem) return;
    onReadWindow(sessionId, { turnId: wantedTurn, ...(wantedItem ? { itemId: wantedItem } : {}) });
  }, [
    wantedTurn,
    wantedItem,
    missingTarget,
    live.readingRequest,
    context.connected,
    onReadWindow,
    sessionId,
    pendingReveal,
  ]);

  useLayoutEffect(() => {
    if (initialized.current || !entries.length || !viewport.current) return;
    const saved = firstScroll.current;
    if (pendingReveal !== null) {
      initialized.current = true;
      return;
    }
    if (saved && !saved.following) {
      const anchor = saved.anchor;
      const target = anchor && findRevealTargetTurn(entries, anchor.turnId);
      const index = target ? entries.findIndex((item) => item.turn.id === target.entryTurnId) : -1;
      if (anchor && (index < 0 || missingTarget)) return;
      if (anchor && target && index >= 0) {
        if (target.expandSuperseded && !supersededOpen.includes(target.entryTurnId)) {
          onSupersededOpenChange(target.entryTurnId, true);
        }
        const viewportElement = viewport.current;
        if (initial) rows.scrollToOffset(initial.offset, { behavior: "instant" });
        else rows.scrollToIndex(index, { align: "start", behavior: "instant" });
        // Dynamic Markdown and neighbouring rows settle after the first estimate.
        // Resolve the real anchor against the DOM until two frames agree, and
        // immediately yield to new scroll input instead of fighting the user.
        // A restored row may be taller than its cached measurement. Its own delta is
        // already accounted for by the item anchor below, including a reflow above it.
        const adjust = rows.shouldAdjustScrollPositionOnItemSizeChange;
        rows.shouldAdjustScrollPositionOnItemSizeChange = (row) => row.index < index;
        let frame = 0;
        let stable = 0;
        const deadline = performance.now() + 800;
        const cancel = () => {
          rows.shouldAdjustScrollPositionOnItemSizeChange = adjust;
          cancelAnimationFrame(frame);
          viewportElement.removeEventListener("wheel", cancel);
          viewportElement.removeEventListener("keydown", cancel);
          viewportElement.removeEventListener("pointerdown", cancel);
          cancelRestoration.current = null;
        };
        const align = () => {
          if (!viewportElement.isConnected) {
            cancel();
            return;
          }
          const expired = performance.now() > deadline;
          const turn = viewportElement.querySelector<HTMLElement>(`[data-turn-id="${target.entryTurnId}"]`);
          if (turn) {
            const item =
              anchor.item && turn.querySelector<HTMLElement>(`[data-reading-item="${CSS.escape(anchor.item.key)}"]`);
            if (anchor.item && (!item || !readingItemExposed(item, turn))) {
              if (expired) {
                rows.scrollToIndex(index, { align: "start", behavior: "instant" });
                cancel();
                return;
              }
              frame = requestAnimationFrame(align);
              return;
            }
            const bounds = item?.getBoundingClientRect();
            const top = viewportElement.getBoundingClientRect().top;
            const correction =
              bounds?.height && anchor.item
                ? bounds.top - top + Math.min(anchor.item.offset, bounds.height - 1)
                : turn.getBoundingClientRect().top - top + anchor.offset;
            if (Math.abs(correction) > 1) {
              stable = 0;
              rows.scrollToOffset(viewportElement.scrollTop + correction, { behavior: "instant" });
            } else if (
              Math.abs((rows.getVirtualItems().find((row) => row.index === index)?.size ?? 0) - turn.offsetHeight) > 1
            ) {
              stable = 0;
            } else if (++stable >= 2) {
              cancel();
              return;
            }
          } else {
            // The viewport may finish its own initial layout after our first seek.
            rows.scrollToIndex(index, { align: "start", behavior: "instant" });
          }
          if (expired) cancel();
          else frame = requestAnimationFrame(align);
        };
        cancelRestoration.current = cancel;
        viewportElement.addEventListener("wheel", cancel, { passive: true });
        viewportElement.addEventListener("keydown", cancel);
        viewportElement.addEventListener("pointerdown", cancel);
        // MessageScroller applies its default position in the parent's layout effect.
        // Resolve our measured anchor after both layouts, before a scroll event can mount unrelated rows.
        queueMicrotask(() => {
          if (cancelRestoration.current === cancel) align();
        });
      } else rows.scrollToOffset(saved.top, { behavior: "instant" });
    } else rows.scrollToEnd({ behavior: "instant" });
    initialized.current = true;
  }, [entries, missingTarget, pendingReveal, rows, initial, supersededOpen, onSupersededOpenChange]);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  const detached = useRef(false);
  detached.current = !!live.reading;
  useLayoutEffect(
    () => () => {
      cancelRestoration.current?.();
      const viewportElement = viewport.current;
      const saved =
        detached.current && viewportElement ? { top: viewportElement.scrollTop, following: false } : position.current;
      if (!saved) return;
      if (saved.following || !viewportElement) {
        leave.current(saved);
        return;
      }
      const top = viewportElement.getBoundingClientRect().top;
      for (const row of viewportElement.querySelectorAll<HTMLElement>("[data-turn-id]")) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom < top || !row.dataset.turnId) continue;
        const visible = visibleReadingItem(row, top);
        leave.current({
          ...saved,
          anchor: {
            turnId: visible?.turnId ?? (row.dataset.turnId as TurnId),
            offset: top - rect.top,
            ...(visible && { item: visible.item }),
          },
          viewport: {
            width: viewportElement.clientWidth,
            height: viewportElement.clientHeight,
            measured: windowRows.current.slice(0, 40),
          },
        });
        return;
      }
      leave.current(saved);
    },
    [],
  );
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
  const revealItemId = pendingReveal?.itemId;
  const revealExpandTraces = pendingReveal?.expandTraces === true;
  useEffect(() => {
    if (
      revealTurnId === null ||
      revealNonce === null ||
      dismissedReveal.current === revealNonce ||
      consumedRevealNonceRef.current === revealNonce ||
      missingTarget
    )
      return;
    const target = findRevealTargetTurn(entries, revealTurnId);
    if (target === null) {
      if (!history.olderCursor) onRevealConsumedRef.current?.(revealTurnId);
      return;
    }
    consumedRevealNonceRef.current = revealNonce;
    if (target.expandSuperseded && !supersededOpenRef.current.includes(target.entryTurnId)) {
      onSupersededOpenChangeRef.current(target.entryTurnId, true);
    }
    if (revealExpandTraces) {
      setExpandedReveal({ turnId: revealTurnId, nonce: revealNonce, ...(revealItemId && { itemId: revealItemId }) });
    }
    const index = entries.findIndex((entry) => entry.turn.id === target.entryTurnId);
    cancelRestoration.current?.();
    rows.scrollToIndex(index, { align: revealItemId ? "start" : "center", behavior: "instant" });
    let cancelled = false;
    let done = false;
    let stable = 0;
    const deadline = performance.now() + 800;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      const performScroll = (): void => {
        if (cancelled || dismissedReveal.current === revealNonce) return;
        const region = viewport.current;
        const row = region?.querySelector<HTMLElement>(`[data-turn-id="${target.entryTurnId}"]`);
        const item = revealItemId ? row?.querySelector<HTMLElement>(`[data-reading-item="${revealItemId}"]`) : null;
        const exposed = !!row && (!revealItemId || (!!item && readingItemExposed(item, row)));
        if (!exposed && performance.now() < deadline) {
          frame2 = requestAnimationFrame(performScroll);
          return;
        }
        if (region && exposed && item) {
          const area = region.getBoundingClientRect(),
            box = item.getBoundingClientRect();
          // Cancel the virtualizer's row alignment, which would otherwise
          // recenter a tall reply after its first measured frame.
          const top = region.scrollTop + box.top - area.top - Math.max(0, (area.height - box.height) / 2);
          const clamped = Math.max(0, Math.min(top, region.scrollHeight - region.clientHeight));
          stable = Math.abs(clamped - region.scrollTop) <= 1 ? stable + 1 : 0;
          if (!stable) rows.scrollToOffset(clamped, { behavior: "instant" });
          if (stable < 2 && performance.now() < deadline) {
            frame2 = requestAnimationFrame(performScroll);
            return;
          }
        } else scroller.scrollToMessage(target.entryTurnId, { align: "center", behavior: "instant" });
        done = true;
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
  }, [
    revealTurnId,
    revealItemId,
    missingTarget,
    revealNonce,
    revealExpandTraces,
    entries,
    scroller,
    history.olderCursor,
    rows,
  ]);

  // Only this window's own successful send/retry can override a user's reading position.
  const lastTurnId = lastTurn?.id;
  const own = useRef(live.ownTurnId === lastTurnId ? live.ownTurnId : undefined);
  const known = useRef(lastTurnId);
  useLayoutEffect(() => {
    const previous = known.current;
    known.current = lastTurnId;
    if (!lastTurnId) return;
    if (live.ownTurnId === lastTurnId && own.current !== lastTurnId) {
      own.current = lastTurnId;
      setUnseen(0);
      rows.scrollToEnd({ behavior: "instant" });
    } else if (previous !== lastTurnId && previous && (live.reading || position.current?.following === false)) {
      setUnseen((count) => count + 1);
    }
  }, [live.ownTurnId, live.reading, lastTurnId, rows]);

  const jumpLatest = useRef(false);
  useLayoutEffect(() => {
    if (!jumpLatest.current || live.reading || live.readingRequest) return;
    jumpLatest.current = false;
    rows.scrollToEnd({ behavior: "instant" });
    focusRegion();
  }, [live.reading, live.readingRequest, rows, focusRegion]);
  const returnToLatest = () => {
    dismissPosition();
    setUnseen(0);
    jumpLatest.current = true;
    onReadWindow(sessionId, "latest");
  };
  const request = live.readingRequest;
  // Keep keyboard paging on the same control. On its final page the control
  // disappears, so give the reading region focus without moving the viewport.
  const pageButton = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if ((request && !request.error) || history.loadingOlder || !pageButton.current) return;
    if (!pageButton.current.isConnected && document.activeElement === document.body) focusRegion();
    pageButton.current = null;
  }, [request, history.loadingOlder, focusRegion]);
  const navigation =
    live.reading || request ? (
      <div
        data-history-window=""
        className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1 text-xs"
      >
        <span
          role="status"
          className={cn("min-w-0 flex-1 text-muted-foreground", request?.error && "text-destructive")}
        >
          {t(
            request?.error
              ? "conversation.history.positionFailed"
              : request
                ? "conversation.history.reading"
                : "conversation.history.readingPast",
          )}
        </span>
        {request?.error ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={!context.connected}
            onClick={(event) => {
              pageButton.current = event.currentTarget;
              onReadWindow(sessionId, request.target);
            }}
          >
            {t("conversation.history.retry")}
          </Button>
        ) : live.reading?.newerCursor ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={!context.connected || !!request}
            onClick={(event) => {
              pageButton.current = event.currentTarget;
              onReadWindow(sessionId, "newer");
            }}
          >
            {t("conversation.history.newer")}
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" onClick={returnToLatest}>
          {unseen > 0 ? t("conversation.history.newTurns", { count: unseen }) : t("conversation.history.latest")}
        </Button>
      </div>
    ) : null;
  const olderControl = history.olderCursor ? (
    <div className="absolute inset-x-0 top-2 flex items-center justify-center gap-2">
      {history.olderError ? (
        <span role="alert" className="text-xs text-destructive">
          {t("conversation.history.pageFailed")}
        </span>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        onClick={(event) => {
          pageButton.current = event.currentTarget;
          requestOlder();
        }}
        disabled={history.loadingOlder || !context.connected || !!request}
      >
        {t(history.loadingOlder ? "conversation.history.reading" : "conversation.history.older")}
      </Button>
    </div>
  ) : null;
  if (!turns.length && (history.olderCursor || compactions.length)) {
    return (
      <div className="relative flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-4 pt-14">
        {navigation}
        {olderControl}
        {compactions.map((entry) => (
          <CompactionMarker
            key={entry.id}
            compaction={entry}
            t={t}
            sessionId={sessionId}
            read={onReadCompaction}
            connected={context.connected}
          />
        ))}
      </div>
    );
  }
  if (turns.length === 0) {
    if (navigation) return navigation;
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
      {navigation}
      <MessageScrollerViewport
        ref={viewport}
        aria-label={t("conversation.transcript.label")}
        preserveScrollOnPrepend={false}
        className="[overflow-anchor:none]"
        onPointerDown={() => {
          cancelRestoration.current?.();
          setPointerDragging(true);
        }}
        onWheel={(event) => {
          if (event.deltaY < 0 && event.currentTarget.scrollTop <= 100 && history.olderCursor && !history.olderError)
            requestOlder();
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          const fromEnd = element.scrollHeight - element.scrollTop - element.clientHeight;
          const following = !live.reading && fromEnd <= SCROLL_EDGE_THRESHOLD;
          const top = element.scrollTop;
          const prev = position.current;
          const row = rows.getVirtualItemForOffset(top);
          const turnId = row === undefined ? undefined : entries[row.index]?.turn.id;
          position.current = {
            top,
            following,
            ...(turnId && row && !following ? { anchor: { turnId, offset: top - row.start } } : {}),
          };
          if (following) setUnseen(0);
          if (
            !cancelRestoration.current &&
            !pendingReveal &&
            !live.reading &&
            prev &&
            prev.top > top &&
            top <= 100 &&
            history.olderCursor &&
            !history.olderError
          )
            requestOlder();
        }}
      >
        <MessageScrollerContent
          className={compact ? "mx-auto w-full max-w-[808px] gap-0 px-4" : "mx-auto w-full max-w-[808px] gap-0 px-6"}
        >
          <PinTurn.Provider value={pin}>
            <div className="relative w-full" style={{ height: rows.getTotalSize() }}>
              {olderControl}
              {rows.getVirtualItems().map((row) => {
                const index = row.index;
                const entry = entries[index];
                if (!entry) return null;
                const { turn, replaced, last } = entry;
                const inlineMarkers = partitioned.inlineByTurn.get(turn.id);
                const afterReplaced = partitioned.afterReplacedByEntry.get(turn.id);
                const turnCompactions = [
                  ...replaced.flatMap((older) => byTurn.get(older.id) ?? []),
                  ...(byTurn.get(turn.id) ?? []),
                ];
                const afterTurnMarkers = partitioned.afterTurnByEntry.get(turn.id) ?? [];
                const boundaryItems = interleaveBoundaryItems(turnCompactions, afterTurnMarkers);
                return (
                  <div
                    key={row.key}
                    data-index={index}
                    data-turn-id={turn.id}
                    ref={rows.measureElement}
                    className="absolute inset-x-0 top-0 flex min-w-0 flex-col gap-8"
                    style={{ transform: `translateY(${row.start}px)` }}
                  >
                    {index === 0 && !history.olderCursor
                      ? byTurn
                          .get(null)
                          ?.map((c) => (
                            <CompactionMarker
                              sessionId={context.sessionId}
                              read={onReadCompaction}
                              key={c.id}
                              compaction={c}
                              connected={context.connected}
                              t={t}
                            />
                          ))
                      : null}
                    {index === boundary ? boundaryRow : null}
                    <MessageScrollerItem
                      messageId={turn.id}
                      className={cn(
                        "[content-visibility:visible] -mx-2 -my-1 flex flex-col gap-3 rounded-xl px-2 py-1 transition-[box-shadow,background-color] duration-300",
                        highlightedTurnId === turn.id &&
                          "[content-visibility:visible] bg-warning/10 ring-2 ring-warning/60 ring-offset-4 ring-offset-background",
                      )}
                    >
                      {replaced.length === 0 ? null : (
                        <ReplacedTurns
                          {...turnContext}
                          turns={replaced}
                          windowTimes={live.windowFirstTextMs}
                          expandedReveal={expandedReveal}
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
                        windowFirstTextMs={live.windowFirstTextMs?.get(turn.id)}
                        last={last && !live.reading}
                        {...(inlineMarkers === undefined ? {} : { inlineMarkers })}
                        {...(expandedReveal !== null && expandedReveal.turnId === turn.id
                          ? { traceReveal: expandedReveal }
                          : {})}
                      />
                    </MessageScrollerItem>
                    {boundaryItems.map((entry) =>
                      entry.kind === "compaction" ? (
                        <CompactionMarker
                          sessionId={context.sessionId}
                          read={onReadCompaction}
                          key={entry.compaction.id}
                          compaction={entry.compaction}
                          connected={context.connected}
                          t={t}
                        />
                      ) : (
                        <SessionSwitchMarkerGroup key={`ms:${entry.seq}`} markers={entry.markers} t={t} />
                      ),
                    )}
                    {last && boundary === entries.length ? boundaryRow : null}
                  </div>
                );
              })}
            </div>
          </PinTurn.Provider>
        </MessageScrollerContent>
      </MessageScrollerViewport>
      {!navigation ? (
        <MessageScrollerButton
          label={t("conversation.transcript.toBottom")}
          className="rounded-full bg-popover data-[direction=end]:bottom-4 dark:bg-popover"
          onClick={(event) => {
            // The scroller's own handler blurs the button and scrolls; done here instead, with the focus kept.
            event.preventDefault();
            rows.scrollToEnd({ behavior: "instant" });
            focusRegion();
          }}
        />
      ) : null}
      {!navigation && unseen > 0 ? (
        <Button
          size="sm"
          variant="secondary"
          className="absolute bottom-3 right-4 z-10"
          onClick={() => {
            rows.scrollToEnd({ behavior: "instant" });
            focusRegion();
          }}
        >
          {t("conversation.history.newTurns", { count: unseen })}
        </Button>
      ) : null}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </>
  );
}
