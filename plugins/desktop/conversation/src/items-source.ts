// The items of one turn as a single source, so that what stands below a turn follows every one of them.

import type { ItemId, SessionId } from "@sokami/contracts";
import type { Item } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";

/** The items of a turn in order; an item that is not in the table (yet) is `undefined`. */
export type TurnItems = readonly (Item | undefined)[];

/** What names the items of one turn: the session, and the turn's `itemIds`. Item ids are a session's own. */
export interface TurnItemsKey {
  readonly sessionId: SessionId;
  readonly ids: readonly ItemId[];
}

/**
 * Returns the source of a turn's items. The list is a turn's `itemIds`, which is replaced only when the turn
 * gets an item: the same list of the same session gives the same source, and the snapshot keeps its reference
 * until one of the items changes.
 */
export function createItemsSource(
  itemSource: (sessionId: SessionId, id: ItemId) => Source<Item | undefined>,
): (key: TurnItemsKey) => Source<TurnItems> {
  const sources = new WeakMap<readonly ItemId[], { sessionId: SessionId; source: Source<TurnItems> }>();
  return ({ sessionId, ids }) => {
    const known = sources.get(ids);
    if (known !== undefined && known.sessionId === sessionId) return known.source;
    const parts = ids.map((id) => itemSource(sessionId, id));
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
    sources.set(ids, { sessionId, source });
    return source;
  };
}
