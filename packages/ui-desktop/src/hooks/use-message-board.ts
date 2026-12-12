import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardDrafts } from "../lib/message-board.ts";
import { useVirtualRows } from "./use-virtual-rows.ts";

export function useBoardDraft(drafts: BoardDrafts, id: string | null) {
  return useSyncExternalStore(drafts.subscribe, () => drafts.read(id));
}

/** The cursor and the scroll anchor are scoped to one team, including while an earlier request is pending. */
export function useMessageBoard(options: {
  id: string | null;
  active: boolean;
  viewport: HTMLElement | null;
  rows: readonly { readonly id: string }[];
}) {
  const { id, viewport, rows, active } = options;
  const getKey = useCallback((index: number) => rows[index]?.id ?? String(index), [rows]);
  const getViewport = useCallback(() => viewport, [viewport]);
  const virtual = useVirtualRows({
    count: rows.length,
    getKey,
    getScrollElement: getViewport,
    rowHeight: 86,
    overscan: 5,
    anchorEnd: true,
    gap: 8,
    enabled: active && !!viewport,
  });
  const total = virtual.getTotalSize();
  const following = useRef(true);
  const [loading, setLoading] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef(0);
  const previous = useRef(id);
  useLayoutEffect(() => {
    if (previous.current === id) return;
    previous.current = id;
    request.current++;
    setLoading(null);
    setFailed(null);
    following.current = true;
  }, [id]);
  useLayoutEffect(() => {
    if (!active || !viewport) return;
    const onScroll = () => {
      following.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 36;
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [active, viewport]);
  useLayoutEffect(() => {
    if (id && active && viewport && total > 0 && following.current) viewport.scrollTop = viewport.scrollHeight;
  }, [active, viewport, id, total]);
  const earlier = async (load: () => Promise<void>) => {
    if (!id || loading === id) return;
    const token = ++request.current;
    following.current = false;
    setLoading(id);
    setFailed(null);
    try {
      await load();
    } catch {
      if (token === request.current) setFailed(id);
    } finally {
      if (token === request.current) setLoading(null);
    }
  };
  return {
    virtual,
    total,
    earlier,
    loading: !!id && loading === id,
    failed: !!id && failed === id,
    follow: () => {
      following.current = true;
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    },
  };
}
