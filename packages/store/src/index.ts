// Package entry: observable state primitives that do not depend on React.

export type { Notify, Source, Store, StoreOptions } from "./create-store.ts";
export { createStore } from "./create-store.ts";
export type { Actions, BoundActions, ViewStore } from "./define-store.ts";
export { defineStore } from "./define-store.ts";
export { shallowEqual } from "./shallow-equal.ts";

import type { Source } from "./create-store.ts";

/** Subscribes to `source` and invokes `onRemoved` for each key present before an update that is absent after it. */
export function watchRemoved<K>(
  source: Source<unknown>,
  getIds: () => Iterable<K>,
  onRemoved: (id: K) => void,
): () => void {
  let known = new Set<K>(getIds());
  return source.subscribe(() => {
    const prev = known;
    const now = new Set<K>(getIds());
    known = now;
    for (const id of prev) {
      if (!now.has(id)) onRemoved(id);
    }
  });
}
