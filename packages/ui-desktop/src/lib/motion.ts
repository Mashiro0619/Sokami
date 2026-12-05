// Helpers for synchronizing imperative JS animations and timers with `prefers-reduced-motion`.

/** Returns `true` when the OS/browser requests reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Returns `"auto"` under reduced motion and `"smooth"` otherwise for programmatic scrolling. */
export function preferredScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}
