// View stores: state plus a fixed set of write operations, the only way components change it.

import { createStore, type Source } from "./create-store.ts";

/** Pure operations of a view store: `(state, ...params) => next state`; returning `state` means no change. */
export type Actions<T> = Record<string, (state: T, ...params: never[]) => T>;

/** The operations with the state parameter bound. */
export type BoundActions<T, A extends Actions<T>> = {
  [K in keyof A]: A[K] extends (state: T, ...params: infer P) => T ? (...params: P) => void : never;
};

/** A view store: readable as a source, writable only through `actions`. */
export interface ViewStore<T, A extends Actions<T>> extends Source<T> {
  readonly actions: BoundActions<T, A>;
}

/**
 * Creates a view store with a fresh `init()` state. Notification is synchronous and comparison is
 * `Object.is`. Call it from an exported factory inside `apply`, never at module top level.
 */
export function defineStore<T, A extends Actions<T>>(definition: {
  init: () => T;
  actions: A & Actions<T>;
}): ViewStore<T, A> {
  const store = createStore(definition.init());
  const actions: Record<string, (...params: never[]) => void> = {};
  for (const [name, action] of Object.entries<Actions<T>[string]>(definition.actions)) {
    actions[name] = (...params) => store.update((state) => action(state, ...params));
  }
  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    // Built key by key from `definition.actions`, so it has exactly the keys of A.
    actions: actions as BoundActions<T, A>,
  };
}
