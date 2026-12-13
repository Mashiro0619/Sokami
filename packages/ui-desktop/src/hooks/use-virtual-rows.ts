import { defaultRangeExtractor, useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useCallback, useMemo } from "react";

/** A bounded, in-memory snapshot of the measured rows around one reading anchor. */
export interface VirtualWindow {
  height: number;
  width: number;
  measured: VirtualItem[];
}

/** Keep the keyboard target mounted when a virtual list scrolls out from under it. */
export function useVirtualRows(options: {
  count: number;
  getScrollElement: () => HTMLElement | null;
  getKey: (index: number) => string;
  /** Estimated extent on the scroll axis (width for a horizontal strip). */
  rowHeight: number;
  initial?: { window: VirtualWindow; offset: number };
  horizontal?: boolean;
  pinnedIndex?: number;
  overscan?: number;
  pinnedIndices?: readonly number[];
  anchorEnd?: boolean;
  /** Keep a prepended page anchored without following an explicit forward page. */
  followOnAppend?: boolean;
  paddingStart?: number;
  paddingEnd?: number;
  gap?: number;
  /** Distance from a shared scroll root to the beginning of this list. */
  scrollMargin?: number;
  /** Keep nested list measurements out of a parent ResizeObserver delivery. */
  deferMeasurements?: boolean;
  enabled?: boolean;
}) {
  const { rowHeight, pinnedIndex, pinnedIndices } = options;
  const estimateSize = useCallback(() => rowHeight, [rowHeight]);
  const rangeExtractor = useMemo(
    () => (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const visible = defaultRangeExtractor(range);
      if (pinnedIndices?.length) {
        const indices = new Set(visible);
        for (const index of pinnedIndices) if (index >= 0 && index < range.count) indices.add(index);
        if (pinnedIndex !== undefined && pinnedIndex >= 0 && pinnedIndex < range.count) indices.add(pinnedIndex);
        return [...indices].sort((a, b) => a - b);
      }
      if (pinnedIndex === undefined || pinnedIndex < 0 || pinnedIndex >= range.count || visible.includes(pinnedIndex))
        return visible;
      return pinnedIndex < range.startIndex ? [pinnedIndex, ...visible] : [...visible, pinnedIndex];
    },
    [pinnedIndex, pinnedIndices],
  );
  return useVirtualizer<HTMLElement, HTMLDivElement>({
    count: options.count,
    ...(options.initial
      ? {
          initialMeasurementsCache: options.initial.window.measured,
          initialRect: { width: options.initial.window.width, height: options.initial.window.height },
          initialOffset: options.initial.offset,
        }
      : {}),
    anchorTo: options.anchorEnd ? "end" : "start",
    followOnAppend: options.followOnAppend ?? options.anchorEnd ?? false,
    useAnimationFrameWithResizeObserver: options.deferMeasurements ?? options.anchorEnd ?? false,
    scrollEndThreshold: options.anchorEnd ? 24 : 1,
    paddingStart: options.paddingStart ?? 0,
    paddingEnd: options.paddingEnd ?? 0,
    gap: options.gap ?? 0,
    scrollMargin: options.scrollMargin ?? 0,
    horizontal: options.horizontal ?? false,
    getScrollElement: options.getScrollElement,
    getItemKey: options.getKey,
    estimateSize,
    rangeExtractor,
    overscan: options.overscan ?? 8,
    enabled: options.enabled ?? true,
  });
}
