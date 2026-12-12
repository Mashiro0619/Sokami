import type { SearchStatus } from "@sokami/host-search/protocol";
import { useEffect, useState } from "react";

/** Keep the completion state current while a visible surface is waiting for a backfill. */
export function useIndexStatus(active: boolean, read: () => Promise<SearchStatus>) {
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    setStatus(null);
    setUnavailable(false);
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const next = await read();
        if (!live) return;
        setStatus(next);
        if (next.indexing) timer = setTimeout(refresh, 1000);
      } catch {
        if (live) setUnavailable(true);
      }
    }
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, read]);
  return { status, unavailable };
}
