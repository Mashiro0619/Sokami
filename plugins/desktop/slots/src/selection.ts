// The selection cache behind the generated hooks: the same reference while nothing the component reads changed.

/** Returns `selector(snapshot)`, reusing the previous result while it is still current or still equal. */
export type Selection<T> = <R>(snapshot: T, selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean) => R;

/**
 * Creates the cache of one hook call site. `useSyncExternalStore` requires the same reference for an unchanged
 * snapshot: with the same snapshot and selector the previous result is returned without calling the selector,
 * and a recomputed result that is `equal` to the previous one is replaced by the previous one.
 */
export function createSelection<T>(): Selection<T> {
  let last: { snapshot: T; selector: unknown; result: unknown } | undefined;
  return <R>(snapshot: T, selector: (snapshot: T) => R, equal: (a: R, b: R) => boolean = Object.is): R => {
    if (last !== undefined && Object.is(last.snapshot, snapshot) && last.selector === selector) {
      return last.result as R;
    }
    const computed = selector(snapshot);
    const result = last !== undefined && equal(last.result as R, computed) ? (last.result as R) : computed;
    last = { snapshot, selector, result };
    return result;
  };
}
