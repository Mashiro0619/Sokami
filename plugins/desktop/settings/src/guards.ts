// Per-page unsaved-changes guard registry for `settings.page` slot entries.

import type { SettingsPageGuard } from "./types.ts";

interface GuardRegistration {
  readonly guard: SettingsPageGuard;
}

export interface PageGuardRegistry {
  register(pageKey: string, guard: SettingsPageGuard): () => void;
  isDirty(pageKey: string): boolean;
  discard(pageKey: string): void;
}

/** Creates a registry tracking per-page guards with unique registration tokens so duplicate inserts dispose independently. */
export function createPageGuardRegistry(): PageGuardRegistry {
  const buckets = new Map<string, Set<GuardRegistration>>();
  return {
    register(pageKey, guard) {
      let bucket = buckets.get(pageKey);
      if (bucket === undefined) {
        bucket = new Set();
        buckets.set(pageKey, bucket);
      }
      const token: GuardRegistration = { guard };
      bucket.add(token);
      return () => {
        const current = buckets.get(pageKey);
        if (current === undefined) return;
        current.delete(token);
        if (current.size === 0) buckets.delete(pageKey);
      };
    },
    isDirty(pageKey) {
      const bucket = buckets.get(pageKey);
      if (bucket === undefined) return false;
      for (const { guard } of bucket) {
        if (guard.isDirty()) return true;
      }
      return false;
    },
    discard(pageKey) {
      const bucket = buckets.get(pageKey);
      if (bucket === undefined) return;
      for (const { guard } of bucket) {
        if (guard.isDirty()) guard.discard?.();
      }
    },
  };
}
