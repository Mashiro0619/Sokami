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
  /** A turn container needs structural updates. Streaming bodies subscribe separately. */
  readonly structure?: boolean;
}

function bodyDelta(prev: Item | undefined, next: Item | undefined): boolean {
  if (
    !prev ||
    !next ||
    prev === next ||
    prev.deferred ||
    next.deferred ||
    prev.completedAt !== undefined ||
    next.completedAt !== undefined
  )
    return false;
  if (prev.type === "assistantMessage" && next.type === "assistantMessage") {
    const last = prev.blocks.at(-1);
    const changed = next.blocks.at(-1);
    return (
      last !== undefined &&
      changed !== undefined &&
      last.type === changed.type &&
      (last.type === "text" ||
        (last.type === "thinking" &&
          changed.type === "thinking" &&
          last.durationMs === changed.durationMs &&
          last.redacted === changed.redacted)) &&
      prev.blocks.length === next.blocks.length &&
      prev.retrying === next.retrying &&
      prev.error === next.error &&
      prev.blocks.every((block, i) => i === prev.blocks.length - 1 || block === next.blocks[i])
    );
  }
  if (prev.type === "toolCall" && next.type === "toolCall")
    return prev.status === "running" && next.status === "running" && prev.phase === next.phase;
  if (prev.type === "executorMessage" && next.type === "executorMessage") return prev.text !== "" && next.text !== "";
  return false;
}

/**
 * Returns the source of a turn's items. The list is a turn's `itemIds`, which is replaced only when the turn
 * gets an item: the same list of the same session gives the same source, and the snapshot keeps its reference
 * until one of the items changes.
 */
export function createItemsSource(
  itemSource: (sessionId: SessionId, id: ItemId) => Source<Item | undefined>,
): (key: TurnItemsKey) => Source<TurnItems> {
  const cache = () => new WeakMap<readonly ItemId[], { sessionId: SessionId; source: Source<TurnItems> }>();
  const all = cache();
  const structures = cache();
  return ({ sessionId, ids, structure }) => {
    const sources = structure ? structures : all;
    const known = sources.get(ids);
    if (known !== undefined && known.sessionId === sessionId) return known.source;
    const parts = ids.map((id) => itemSource(sessionId, id));
    let snapshot: TurnItems = parts.map((part) => part.getSnapshot());
    const listeners = new Set<() => void>();
    let dispose: (() => void)[] = [];
    const refresh = () => {
      let changed = false;
      for (let i = 0; i < parts.length; i++)
        if (parts[i]?.getSnapshot() !== snapshot[i]) {
          changed = true;
          break;
        }
      if (changed) snapshot = parts.map((part) => part.getSnapshot());
    };
    const source: Source<TurnItems> = {
      getSnapshot() {
        if (listeners.size === 0) refresh();
        return snapshot;
      },
      subscribe(listener) {
        if (listeners.size === 0) {
          dispose = parts.map((part, index) =>
            part.subscribe(() => {
              const next = part.getSnapshot();
              if (snapshot[index] === next || (structure && bodyDelta(snapshot[index], next))) return;
              snapshot = snapshot.with(index, next);
              for (const callback of listeners) callback();
            }),
          );
          // Close the gap between the render snapshot and the first subscription.
          refresh();
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (listeners.size !== 0) return;
          for (const off of dispose) off();
          dispose = [];
        };
      },
    };
    sources.set(ids, { sessionId, source });
    return source;
  };
}
