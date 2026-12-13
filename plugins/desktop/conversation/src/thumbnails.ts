import type { ResourceId } from "@sokami/contracts";

type Reader = (id: ResourceId, size?: number, signal?: AbortSignal) => Promise<string | null>;

/** Decoded RGBA upper estimate plus the retained data URL. Full lightbox images are never cached. */
export function cachedThumbnails(read: Reader, budget = 128 * 1024 * 1024) {
  const stored = new Map<ResourceId, { url: string; bytes: number }>();
  const pending = new Map<ResourceId, Promise<string | null>>();
  let used = 0;
  const load: Reader = (id, size, signal) => {
    if (size !== 240) return read(id, size, signal);
    const hit = stored.get(id);
    if (hit) {
      stored.delete(id);
      stored.set(id, hit);
      return Promise.resolve(hit.url);
    }
    const known = pending.get(id);
    if (known) return known;
    const request = read(id, size)
      .then((url) => {
        if (!url || pending.get(id) !== request) return url;
        const bytes = size * size * 4 + url.length * 2;
        if (bytes > budget) return url;
        for (const [key, value] of stored) {
          if (used + bytes <= budget) break;
          used -= value.bytes;
          stored.delete(key);
        }
        stored.set(id, { url, bytes });
        used += bytes;
        return url;
      })
      .finally(() => {
        if (pending.get(id) === request) pending.delete(id);
      });
    pending.set(id, request);
    return request;
  };
  return {
    load,
    clear() {
      pending.clear();
      stored.clear();
      used = 0;
    },
  };
}
