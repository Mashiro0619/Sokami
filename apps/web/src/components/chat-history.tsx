import type { ResourceId, SessionId, TurnId } from "@sokami/contracts";
import type { Item, SessionContent, Turn } from "@sokami/host-sessions/protocol";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { ArrowDown, ChevronUp, Loader2, RotateCcw } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WebMessageKey } from "../i18n.ts";
import type { SessionTimeline } from "../session-timeline.ts";
import { MessageItemView } from "./message-items.tsx";

type Translate = (key: WebMessageKey, params?: Record<string, string | number>) => string;
type Row =
  | { key: string; kind: "older" }
  | { key: string; kind: "item"; turnId: TurnId; item: Item }
  | { key: string; kind: "status"; turn: Turn };

function flatten(content: SessionContent) {
  const rows: Row[] = [];
  if (content.olderCursor) rows.push({ key: "older", kind: "older" });
  for (const { turn, items } of content.turns) {
    for (const item of items) rows.push({ key: `${turn.id}:${item.id}`, kind: "item", turnId: turn.id, item });
    if (turn.status === "interrupted" || turn.status === "failed")
      rows.push({ key: `${turn.id}:status`, kind: "status", turn });
  }
  return rows;
}

const HistoryItem = memo(function HistoryItem({
  item,
  turnId,
  timeline,
  canRetry,
  onRetry,
  canFork,
  onFork,
  canCompact,
  onCompact,
  onLoadImage,
  t,
}: {
  item: Item;
  turnId: TurnId;
  timeline: SessionTimeline;
  canRetry?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  canFork?: boolean | undefined;
  onFork?: (() => void) | undefined;
  canCompact?: boolean | undefined;
  onCompact?: (() => void) | undefined;
  onLoadImage?: ((resourceId: ResourceId) => Promise<string | null>) | undefined;
  t: Translate;
}) {
  const subscribe = useCallback((notify: () => void) => timeline.observe(item.id, notify), [timeline, item.id]);
  const live = useSyncExternalStore(subscribe, () => timeline.live(item));
  const [full, setFull] = useState<Item | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const read = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      read.current?.abort();
    },
    [],
  );
  const expand = async () => {
    if (state === "loading") return;
    const operation = new AbortController();
    read.current = operation;
    setState("loading");
    try {
      const result = await timeline.readItem(turnId, item, operation.signal);
      if (operation.signal.aborted) return;
      if (result) setFull(result);
      setState(result ? "idle" : "error");
    } catch {
      if (!operation.signal.aborted) setState("error");
    }
  };
  return (
    <>
      <MessageItemView
        item={full ?? live}
        t={t}
        canRetry={canRetry}
        onRetry={onRetry}
        canFork={canFork}
        onFork={onFork}
        canCompact={canCompact}
        onCompact={onCompact}
        onLoadImage={onLoadImage}
      />
      {item.deferred && !full ? (
        <button
          type="button"
          disabled={state === "loading"}
          className="mt-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs text-muted hover:bg-surface"
          onClick={() => void expand()}
        >
          {state === "loading" ? <Loader2 className="size-3 animate-spin" /> : null}
          {state === "error" ? t("chat.readItemFailed") : t("chat.readItem", { bytes: item.deferred.bytes })}
        </button>
      ) : null}
    </>
  );
});

export interface HistoryAnchor {
  key: string;
  offset: number;
}

export const ChatHistory = memo(function ChatHistory({
  content,
  timeline,
  sessionId,
  anchors,
  followRequest,
  canRetryTurn,
  onRetryTurn,
  canForkTurn,
  onForkTurn,
  canCompact,
  onCompact,
  onLoadImage,
  t,
}: {
  content: SessionContent;
  timeline: SessionTimeline;
  sessionId: SessionId;
  anchors: Map<SessionId, HistoryAnchor>;
  followRequest: number;
  canRetryTurn?: boolean | undefined;
  onRetryTurn?: ((turnId: TurnId) => void) | undefined;
  canForkTurn?: boolean | undefined;
  onForkTurn?: ((turnId: TurnId) => void) | undefined;
  canCompact?: boolean | undefined;
  onCompact?: (() => void) | undefined;
  onLoadImage?: ((resourceId: ResourceId) => Promise<string | null>) | undefined;
  t: Translate;
}) {
  const root = useRef<HTMLDivElement | null>(null);
  const rows = useMemo(() => flatten(content), [content]);
  const key = useCallback((index: number) => rows[index]?.key ?? String(index), [rows]);
  const [pinned, setPinned] = useState<string | null>(null);
  const virtual = useVirtualRows({
    count: rows.length,
    getScrollElement: () => root.current,
    getKey: key,
    rowHeight: 112,
    overscan: 5,
    anchorEnd: true,
    pinnedIndex: pinned ? rows.findIndex((row) => row.key === pinned) : -1,
  });
  const pendingAnchor = useRef<HistoryAnchor | null>(anchors.get(sessionId) ?? null);
  const following = useRef(!pendingAnchor.current);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [liveNotice, setLiveNotice] = useState("");
  const lastTurnStatus = content.turns.at(-1)?.turn.status;
  const lastTurnId = content.turns.at(-1)?.turn.id;
  const prevTurnState = useRef<{ id: TurnId | undefined; status: Turn["status"] | undefined }>({
    id: lastTurnId,
    status: lastTurnStatus,
  });
  useEffect(() => {
    const prev = prevTurnState.current;
    prevTurnState.current = { id: lastTurnId, status: lastTurnStatus };
    if (prev.id === lastTurnId && prev.status === "running" && lastTurnStatus !== "running") {
      if (lastTurnStatus === "completed") setLiveNotice(t("chat.replyCompleted"));
      else if (lastTurnStatus === "failed") setLiveNotice(t("chat.turnFailed"));
    }
  }, [lastTurnId, lastTurnStatus, t]);
  const total = virtual.getTotalSize();
  const lastKey = rows.at(-1)?.key;
  const previousTail = useRef(lastKey);
  const lastRequest = useRef(followRequest);

  const jump = useCallback(() => {
    const element = root.current;
    following.current = true;
    pendingAnchor.current = null;
    anchors.delete(sessionId);
    setUnread(0);
    if (element) element.scrollTop = element.scrollHeight;
  }, [anchors, sessionId]);

  const remember = () => {
    const element = root.current;
    if (!element) return;
    const first = virtual.getVirtualItemForOffset(element.scrollTop + 1);
    if (!first) return;
    const anchor = { key: String(first.key), offset: element.scrollTop - first.start };
    if (anchor.key === "older") {
      const next = virtual.getVirtualItems().find((row) => row.index === 1);
      if (!next) return;
      anchor.key = String(next.key);
      anchor.offset = element.scrollTop - next.start;
    }
    anchors.set(sessionId, anchor);
    return anchor;
  };

  const older = async () => {
    setLoading(true);
    setError(false);
    try {
      await timeline.older(() => {
        pendingAnchor.current = remember() ?? null;
        following.current = false;
      });
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  useLayoutEffect(() => {
    const element = root.current;
    const anchor = pendingAnchor.current;
    if (!element || !anchor) return;
    const index = rows.findIndex((row) => row.key === anchor.key);
    if (index < 0) {
      jump();
      return;
    }
    // A prepended page initially has estimated heights. Reconcile against the mounted anchor as measurements settle.
    let request = 0;
    let stable = 0;
    let attempts = 0;
    const adjust = () => {
      if (pendingAnchor.current !== anchor) return;
      const node = element.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (node) {
        const delta = node.getBoundingClientRect().top - element.getBoundingClientRect().top + anchor.offset;
        if (Math.abs(delta) > 1) {
          stable = 0;
          element.scrollTop += delta;
        } else stable++;
      } else {
        const position = virtual.getOffsetForIndex(index, "start");
        if (position) element.scrollTop = position[0] + anchor.offset;
      }
      if (stable >= 3 || ++attempts >= 20) {
        pendingAnchor.current = null;
        return;
      }
      request = requestAnimationFrame(adjust);
    };
    adjust();
    return () => cancelAnimationFrame(request);
  }, [rows, virtual, jump]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    if (lastRequest.current !== followRequest) {
      lastRequest.current = followRequest;
      jump();
    } else if (following.current && total > 0 && !pendingAnchor.current) element.scrollTop = element.scrollHeight;
    else if (lastKey !== previousTail.current && !pendingAnchor.current) setUnread((n) => n + 1);
    previousTail.current = lastKey;
  }, [followRequest, jump, total, lastKey]);

  const interruptRestore = () => {
    pendingAnchor.current = null;
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={root}
        role="log"
        aria-live="off"
        aria-label={t("chat.tabChat")}
        className="h-full overflow-y-auto px-3 sm:px-4"
        style={{ overflowAnchor: "none" }}
        onWheel={interruptRestore}
        onTouchStart={interruptRestore}
        onPointerDown={interruptRestore}
        onKeyDown={interruptRestore}
        onScroll={(event) => {
          if (pendingAnchor.current) return;
          const el = event.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (following.current) {
            anchors.delete(sessionId);
            setUnread(0);
          } else remember();
        }}
      >
        <div className="relative mx-auto max-w-3xl" style={{ height: total }}>
          {virtual.getVirtualItems().map((v) => {
            const row = rows[v.index];
            if (!row) return null;
            return (
              <div
                key={row.key}
                ref={virtual.measureElement}
                data-index={v.index}
                data-history-key={row.key}
                className="absolute top-0 left-0 w-full min-w-0 py-2"
                style={{ transform: `translateY(${v.start}px)` }}
                onFocusCapture={() => setPinned(row.key)}
                onBlurCapture={() => setPinned(null)}
              >
                {row.kind === "older" ? (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs hover:bg-surface"
                      disabled={loading}
                      onClick={() => void older()}
                    >
                      {loading ? <Loader2 className="size-3.5 animate-spin" /> : <ChevronUp className="size-3.5" />}
                      {error ? t("chat.olderFailed") : t("chat.older")}
                    </button>
                  </div>
                ) : row.kind === "item" ? (
                  <HistoryItem
                    key={row.item.deferred?.version ?? "inline"}
                    turnId={row.turnId}
                    item={row.item}
                    timeline={timeline}
                    canRetry={canRetryTurn}
                    onRetry={onRetryTurn ? () => onRetryTurn(row.turnId) : undefined}
                    canFork={canForkTurn}
                    onFork={onForkTurn ? () => onForkTurn(row.turnId) : undefined}
                    canCompact={canCompact}
                    onCompact={onCompact}
                    onLoadImage={onLoadImage}
                    t={t}
                  />
                ) : row.turn.status === "interrupted" ? (
                  <div className="text-[11px] text-muted">
                    {row.turn.interruptReason === "user"
                      ? t("chat.turnStopped")
                      : row.turn.interruptReason === "schedule_timeout"
                        ? t("chat.scheduleTimeout")
                        : t("chat.turnInterrupted")}
                  </div>
                ) : (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 break-words rounded-lg border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger"
                  >
                    <span className="min-w-0 flex-1">
                      {t("chat.turnFailed")} {row.turn.error}
                    </span>
                    {canRetryTurn && onRetryTurn ? (
                      <button
                        type="button"
                        onClick={() => onRetryTurn(row.turn.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-[11px] text-fg ring-1 ring-border transition hover:bg-surface-2"
                      >
                        <RotateCcw className="size-3" aria-hidden="true" />
                        <span>{t("chat.retry")}</span>
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveNotice}
      </div>
      {unread ? (
        <button
          type="button"
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-fg px-3 py-1.5 text-xs text-bg shadow-sm"
          onClick={jump}
        >
          <ArrowDown className="size-3.5" />
          {t("chat.unread", { count: unread })}
        </button>
      ) : null}
    </div>
  );
});
