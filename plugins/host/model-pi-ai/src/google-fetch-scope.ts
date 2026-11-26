// Reversible AsyncLocalStorage-backed `globalThis.fetch` router for SDKs (like `@google/genai`)
// that call `globalThis.fetch` directly instead of accepting a custom `fetch` option.

import { AsyncLocalStorage } from "node:async_hooks";

type FetchFn = typeof globalThis.fetch;

const scopedFetch = new AsyncLocalStorage<FetchFn>();
let activeScopes = 0;
let savedGlobalFetch: FetchFn | undefined;
let lastKnownFallbackFetch: FetchFn | undefined;

function routedGlobalFetch(input: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]): ReturnType<FetchFn> {
  const active = scopedFetch.getStore();
  if (active !== undefined) return active(input, init);
  const fallback = savedGlobalFetch ?? lastKnownFallbackFetch;
  if (fallback === undefined || fallback === routedGlobalFetch) {
    throw new Error("global fetch router invoked without a fallback fetch");
  }
  return fallback(input, init);
}

/** Returns the real underlying fetch even if `candidate` was read while the router was installed. */
export function unwrapRoutedFetch(candidate: FetchFn): FetchFn {
  if (candidate === routedGlobalFetch) {
    const fallback = savedGlobalFetch ?? lastKnownFallbackFetch;
    if (fallback !== undefined && fallback !== routedGlobalFetch) return fallback;
  }
  return candidate;
}

/**
 * Installs the `globalThis.fetch` dispatcher while at least one scoped stream is active, and restores
 * the exact original `globalThis.fetch` once the last caller releases it. Zero module-top-level side effects.
 */
export function acquireScopedFetch(): () => void {
  if (activeScopes === 0) {
    savedGlobalFetch = globalThis.fetch;
    if (savedGlobalFetch !== routedGlobalFetch) {
      lastKnownFallbackFetch = savedGlobalFetch;
    }
    globalThis.fetch = routedGlobalFetch;
  }
  activeScopes += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeScopes -= 1;
    if (activeScopes === 0 && savedGlobalFetch !== undefined) {
      if (globalThis.fetch === routedGlobalFetch) {
        globalThis.fetch = savedGlobalFetch;
      }
      savedGlobalFetch = undefined;
    }
  };
}

/** Runs `fn` (and every async continuation it spawns) with `customFetch` bound as `globalThis.fetch`. */
export function runWithScopedFetch<T>(customFetch: FetchFn, fn: () => T): T {
  return scopedFetch.run(customFetch, fn);
}
