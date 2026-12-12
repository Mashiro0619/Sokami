import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useMemo } from "react";

/** Keep the keyboard target mounted when a virtual list scrolls out from under it. */
export function useVirtualRows(options: {
  count: number;
  getScrollElement: () => HTMLElement | null;
  getKey: (index: number) => string;
  /** Fixed extent on the scroll axis (width for a horizontal strip). */
  rowHeight: number;
  horizontal?: boolean;
  pinnedIndex?: number;
  overscan?: number;
  enabled?: boolean;
}) {
  const { rowHeight, pinnedIndex } = options;
  const estimateSize = useCallback(() => rowHeight, [rowHeight]);
  const rangeExtractor = useMemo(
    () => (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const visible = defaultRangeExtractor(range);
      if (pinnedIndex === undefined || pinnedIndex < 0 || pinnedIndex >= range.count || visible.includes(pinnedIndex))
        return visible;
      return pinnedIndex < range.startIndex ? [pinnedIndex, ...visible] : [...visible, pinnedIndex];
    },
    [pinnedIndex],
  );
  return useVirtualizer<HTMLElement, HTMLDivElement>({
    count: options.count,
    horizontal: options.horizontal ?? false,
    getScrollElement: options.getScrollElement,
    getItemKey: options.getKey,
    estimateSize,
    rangeExtractor,
    overscan: options.overscan ?? 8,
    enabled: options.enabled ?? true,
  });
}
