// Moves the keyboard focus after a click changed what is on display: the clicked control may be gone by then.

import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * Returns the ref of a container and a function that asks for a focus move. The move is carried out after the
 * next render, on the first element inside the container that matches the selector.
 */
export function useFocusAfter<E extends HTMLElement>(): [RefObject<E | null>, (selector: string) => void] {
  const container = useRef<E>(null);
  const wanted = useRef<string | null>(null);
  // Focus is the browser's: it can only be moved once the render has put the target into the document.
  useLayoutEffect(() => {
    if (wanted.current === null) return;
    const target = container.current?.querySelector<HTMLElement>(wanted.current);
    wanted.current = null;
    target?.focus();
  });
  return [
    container,
    (selector) => {
      wanted.current = selector;
    },
  ];
}
