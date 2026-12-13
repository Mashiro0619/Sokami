import type { TurnId } from "@sokami/contracts";
import type { Item } from "@sokami/host-sessions/protocol";
import type { TurnView } from "./types.ts";

/** A subscription delta replaces complete changed turns, never the unchanged prefix. */
export function mergeChangedTurns(current: readonly TurnView[], changes: TurnView[]): readonly TurnView[] {
  if (changes.length === 0) return current;
  const replacements = new Map(changes.map((turn) => [turn.id, turn]));
  const retried = new Set(changes.flatMap((turn) => (turn.retryOf ? [turn.retryOf] : [])));
  const next = current.map((turn) => {
    const change = replacements.get(turn.id);
    if (change) replacements.delete(turn.id);
    const updated = change ?? turn;
    return !updated.superseded && (turn.superseded || retried.has(turn.id))
      ? { ...updated, superseded: true }
      : updated;
  });
  return next.concat([...replacements.values()]);
}

/** A page may end in the middle of the oldest loaded turn. Keep the live suffix and its fresher turn status. */
export function prependTurns(current: readonly TurnView[], older: TurnView[]): readonly TurnView[] {
  if (older.length === 0) return current;
  const lookup = new Map(older.map((turn) => [turn.id, turn]));
  const retried = new Set<TurnId>();
  const suffix = current.map((turn) => {
    if (turn.retryOf) retried.add(turn.retryOf);
    const overlap = lookup.get(turn.id);
    if (!overlap) return turn;
    lookup.delete(turn.id);
    const ids = new Set(turn.itemIds);
    const prefix = overlap.itemIds.filter((id) => !ids.has(id));
    if (prefix.length === 0 && overlap.partialStart === turn.partialStart) return turn;
    // The outer edges are authoritative even when a page contains only markers.
    const { partialStart: _joined, ...suffix } = turn;
    return {
      ...suffix,
      ...(overlap.partialStart && { partialStart: true as const }),
      itemIds: [...prefix, ...turn.itemIds],
    };
  });
  return [...lookup.values()]
    .map((turn) => (retried.has(turn.id) ? { ...turn, superseded: true } : turn))
    .concat(suffix);
}

export function mergeMarkers<T>(
  older: readonly T[] | undefined,
  current: readonly T[] | undefined,
  key: (entry: T) => string | number,
): readonly T[] | undefined {
  if (!older?.length) return current;
  if (!current?.length) return older;
  const ids = new Set(current.map(key));
  return [...older.filter((item) => !ids.has(key(item))), ...current];
}

export async function readDeferredItem(
  preview: Item,
  read: (offset: number) => Promise<{ chunk: string; nextOffset: number | null }>,
  valid: () => boolean,
): Promise<Item | undefined> {
  let offset = 0;
  const chunks: string[] = [];
  for (;;) {
    const { chunk, nextOffset } = await read(offset);
    if (!valid()) return;
    chunks.push(chunk);
    if (nextOffset === null) break;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || chunk.length === 0)
      throw new Error("Invalid item page cursor");
    offset = nextOffset;
  }
  const full = JSON.parse(chunks.join("")) as Item;
  if (full?.id !== preview.id || full.type !== preview.type || full.deferred !== undefined)
    throw new Error("Mismatched item response");
  return full;
}
