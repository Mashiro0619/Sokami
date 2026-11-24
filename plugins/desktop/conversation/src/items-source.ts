// The items of one turn as a single source, so that what stands below a turn follows every one of them.

import type { ItemId } from "@sokami/contracts";
import type { Item } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";

/** The items of a turn in order; an item that is not in the table (yet) is `undefined`. */
export type TurnItems = readonly (Item | undefined)[];

/**
 * Returns the source of a list of item ids. The list is a turn's `itemIds`, which is replaced only when the
 * turn gets an item: the same list gives the same source, and the snapshot keeps its reference until one of
 * the items changes.
 */
export function createItemsSource(
  itemSource: (id: ItemId) => Source<Item | undefined>,
): (ids: readonly ItemId[]) => Source<TurnItems> {
  const sources = new WeakMap<readonly ItemId[], Source<TurnItems>>();
  return (ids) => {
    const known = sources.get(ids);
    if (known !== undefined) return known;
    const parts = ids.map((id) => itemSource(id));
    let snapshot: TurnItems = parts.map((part) => part.getSnapshot());
    const source: Source<TurnItems> = {
      getSnapshot() {
        if (parts.some((part, index) => part.getSnapshot() !== snapshot[index])) {
          snapshot = parts.map((part) => part.getSnapshot());
        }
        return snapshot;
      },
      subscribe(listener) {
        const offs = parts.map((part) => part.subscribe(listener));
        return () => {
          for (const off of offs) off();
        };
      },
    };
    sources.set(ids, source);
    return source;
  };
}
