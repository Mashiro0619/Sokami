// Responsive narrow-viewport hook matching shadcn official `sidebar` breakpoint (`768px`).

import { useEffect, useState } from "react";

const MOBILE_BREAKPOINT = 768;

/** Returns `true` when the viewport width is narrower than `breakpoint` pixels (default `768`). */
export function useIsMobile(breakpoint = MOBILE_BREAKPOINT): boolean {
  const media = `not (min-width: ${breakpoint}px)`;
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia(media).matches;
  });

  useEffect(() => {
    const query = window.matchMedia(media);
    const update = () => setIsMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [media]);

  return isMobile;
}
