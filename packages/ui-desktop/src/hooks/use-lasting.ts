// Tells whether something has been going on long enough to be worth showing: progress appears after a delay.

import { useEffect, useState } from "react";

/** The delay before a wait shows progress. */
export const PROGRESS_DELAY_MS = 300;

/** Returns true once `active` has lasted for `delayMs`, and false again as soon as it ends. */
export function useLasting(active: boolean, delayMs: number = PROGRESS_DELAY_MS): boolean {
  const [lasting, setLasting] = useState(false);
  // The timer belongs to the browser, not to React state.
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setLasting(true), delayMs);
    return () => {
      clearTimeout(timer);
      setLasting(false);
    };
  }, [active, delayMs]);
  return active && lasting;
}
