import type { ResourceId } from "@sokami/contracts";

/** Replace demand on each pane or attachment change. A cancelled RPC keeps its
 * slot until settlement, even if the user switches back to that draft. */
export function createThumbnailQueue(
  read: (id: ResourceId, signal: AbortSignal) => Promise<string>,
  loaded: (id: ResourceId, url: string) => void,
  failed: (error: unknown) => void,
) {
  const running = new Map<ResourceId, AbortController>();
  let pending = new Set<ResourceId>();
  function pump() {
    for (const id of pending) {
      if (running.size === 2) break;
      if (running.has(id)) continue;
      pending.delete(id);
      const controller = new AbortController();
      running.set(id, controller);
      void read(id, controller.signal)
        .then(
          (url) => {
            if (!controller.signal.aborted) loaded(id, url);
          },
          (error) => {
            if (!controller.signal.aborted) failed(error);
          },
        )
        .finally(() => {
          running.delete(id);
          pump();
        });
    }
  }
  return (ids: Iterable<ResourceId>) => {
    pending = new Set(ids);
    for (const [id, controller] of running) {
      if (!pending.has(id)) controller.abort();
      else if (!controller.signal.aborted) pending.delete(id);
    }
    pump();
  };
}
