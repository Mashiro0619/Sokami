// Keeps the row the user clicked where it is on screen while what it expands or collapses changes the layout.

import { type RefObject, useLayoutEffect, useRef } from "react";

const VIEWPORT = '[data-slot="message-scroller-viewport"]';

/** What a toggle uses: the element to keep in place, and the call to make right before the state changes. */
export interface StayInPlace<T extends HTMLElement> {
  readonly ref: RefObject<T | null>;
  /** Remembers where the element is now. */
  mark(): void;
}

/**
 * After `open` changed, scrolls the conversation by however far the marked element moved. Following the end
 * of the conversation moves the content once more after the layout, so the position is checked again on the
 * next frame.
 */
export function useStayInPlace<T extends HTMLElement>(open: boolean): StayInPlace<T> {
  const ref = useRef<T>(null);
  const marked = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `open` is the change the correction follows.
  useLayoutEffect(() => {
    const top = marked.current;
    marked.current = null;
    if (top === null) return;
    const correct = (): void => {
      const element = ref.current;
      const viewport = element?.closest<HTMLElement>(VIEWPORT);
      if (element === null || viewport === null || viewport === undefined) return;
      const moved = element.getBoundingClientRect().top - top;
      if (moved !== 0) viewport.scrollTop += moved;
    };
    correct();
    const frame = requestAnimationFrame(correct);
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return {
    ref,
    mark() {
      marked.current = ref.current?.getBoundingClientRect().top ?? null;
    },
  };
}
