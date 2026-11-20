// The read-only snapshot source and the writable store behind every client model and view store.

/** A read-only snapshot source; the shape React's `useSyncExternalStore` expects. */
export interface Source<T> {
  /** Returns the current snapshot: the same reference between two changes, no side effects. */
  getSnapshot(): T;
  /** Calls `listener` after the snapshot changes. Returns an unsubscribe function that may be called repeatedly. */
  subscribe(listener: () => void): () => void;
}

/** A writable snapshot store. Snapshots are immutable values: write a new value instead of mutating. */
export interface Store<T> extends Source<T> {
  /** Replaces the snapshot unless `equal(current, next)`; `getSnapshot()` returns `next` immediately. */
  set(next: T): void;
  /** Same as `set(recipe(getSnapshot()))`. `recipe` must be pure and must not write to this store. */
  update(recipe: (current: T) => T): void;
}

/** When subscribers are told about a change; only the notification is deferred, never the write. */
export type Notify = "sync" | "microtask" | "frame" | ((flush: () => void) => void);

/** Options for `createStore`. */
export interface StoreOptions<T> {
  /** Defaults to `Object.is`. */
  equal?: (a: T, b: T) => boolean;
  /** Defaults to `"sync"`. */
  notify?: Notify;
}

/** Creates a store. Throws when `notify` is `"frame"` and `requestAnimationFrame` does not exist. */
export function createStore<T>(initial: T, options: StoreOptions<T> = {}): Store<T> {
  const equal = options.equal ?? Object.is;
  const notify = options.notify ?? "sync";
  if (notify === "frame" && typeof globalThis.requestAnimationFrame !== "function") {
    throw new Error('createStore: notify "frame" needs requestAnimationFrame');
  }

  let current = initial;
  // The value subscribers were last told about; a coalesced round that ends back on it stays silent.
  let notified = initial;
  let scheduled = false;
  const listeners = new Set<() => void>();

  const flush = (): void => {
    scheduled = false;
    if (equal(notified, current)) {
      return;
    }
    notified = current;
    // Copy first, so subscribing or unsubscribing inside a listener does not affect this round.
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // Keep notifying the others, but do not swallow the error: resurface it as an uncaught exception.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  };

  const schedule = (): void => {
    if (notify === "sync") {
      flush();
      return;
    }
    if (scheduled) {
      return;
    }
    scheduled = true;
    if (notify === "microtask") {
      queueMicrotask(flush);
    } else if (notify === "frame") {
      globalThis.requestAnimationFrame(flush);
    } else {
      notify(flush);
    }
  };

  const set = (next: T): void => {
    if (equal(current, next)) {
      return;
    }
    current = next;
    schedule();
  };

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    update: (recipe) => set(recipe(current)),
  };
}
