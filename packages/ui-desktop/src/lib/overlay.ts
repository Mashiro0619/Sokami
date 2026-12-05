// Shared floating overlay constants and focus-restore helpers for desktop Electron windows.

import { useLayoutEffect, useRef } from "react";

/**
 * Reserves the 32px Electron Windows `titleBarOverlay` strip plus breathing room
 * so floating panels never hide behind native window caption buttons.
 */
export const DEFAULT_COLLISION_PADDING = { top: 36, right: 8, bottom: 8, left: 8 } as const;

/** Wide enough to cover Sheet's 150ms exit transition plus Base UI's microtask focus restore under frame jitter. */
export const FOCUS_RESTORE_SUPPRESS_MS = 300;
let lastModalClosedAt = Number.NEGATIVE_INFINITY;

function currentTimestamp(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Records that a modal dialog or drawer just closed so restored focus does not pop a sticky tooltip. */
export function markModalClosed(now: number = currentTimestamp()): void {
  lastModalClosedAt = now;
}

/** Clears the post-close tooltip suppression window (e.g., once the user actively presses Tab). */
export function clearModalCloseGuard(): void {
  lastModalClosedAt = Number.NEGATIVE_INFINITY;
}

/** Returns true immediately after a modal closed, while Base UI restores focus to the trigger element. */
export function isRecentModalClose(now: number = currentTimestamp()): boolean {
  const elapsed = now - lastModalClosedAt;
  return elapsed >= 0 && elapsed <= FOCUS_RESTORE_SUPPRESS_MS;
}

/** Marks controlled `open: true -> false` transitions and unmounts while open before focus restoration settles. */
export function useTrackModalClose(open: boolean | undefined): void {
  const wasOpen = useRef(open === true);
  useLayoutEffect(() => {
    if (wasOpen.current && open === false) {
      markModalClosed();
    }
    wasOpen.current = open === true;
  }, [open]);
  useLayoutEffect(
    () => () => {
      if (wasOpen.current) markModalClosed();
    },
    [],
  );
}
