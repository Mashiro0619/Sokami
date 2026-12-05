// Shared `Source<T>` React subscription hook passed to every `ctx.panel.registerKind` tab component.

import type { Source } from "@sokami/store";
import { useState, useSyncExternalStore } from "react";

/** Subscribes a panel tab component to a `@sokami/store` `Source<T>` with optional selector and equality caching. */
export interface PanelUseSource {
  <T>(source: Source<T>): T;
  <T, R>(source: Source<T>, selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): R;
}

const identity = <T>(value: T): T => value;

export const usePanelSource: PanelUseSource = (<T, R>(
  source: Source<T>,
  selector?: (snapshot: T) => R,
  equal: (a: R, b: R) => boolean = Object.is,
): T | R => {
  const [cache] = useState<{
    last?: { snapshot: T; selector: unknown; result: unknown };
  }>(() => ({}));
  return useSyncExternalStore(source.subscribe, () => {
    const snapshot = source.getSnapshot();
    const fn = selector ?? (identity as unknown as (s: T) => R);
    if (cache.last !== undefined && Object.is(cache.last.snapshot, snapshot) && cache.last.selector === fn) {
      return cache.last.result as R;
    }
    const computed = fn(snapshot);
    const result =
      cache.last !== undefined && equal(cache.last.result as R, computed) ? (cache.last.result as R) : computed;
    cache.last = { snapshot, selector: fn, result };
    return result;
  });
}) as PanelUseSource;
