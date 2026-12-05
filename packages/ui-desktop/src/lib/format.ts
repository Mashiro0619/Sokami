// Shared pure UI formatting and cycle-safe tree helpers consumed across desktop plugins.

function nonNegFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Compact token count: `517` / `12.2K` / `517K` / `2.8M` / `1.2B`. */
export function formatCompactTokens(value: number): string {
  const safe = Math.max(0, Math.round(nonNegFinite(value)));
  if (safe < 1_000) return String(safe);
  const scale = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
  if (safe < 999_500) {
    const text = scale(safe / 1_000);
    return text === "1000" ? "1M" : `${text}K`;
  }
  if (safe < 999_500_000) {
    const text = scale(safe / 1_000_000);
    return text === "1000" ? "1B" : `${text}M`;
  }
  return `${scale(safe / 1_000_000_000)}B`;
}

/** Exact integer token count with thousands separator (e.g. `2,842,190`). */
export function formatExactTokens(value: number): string {
  const digits = String(Math.max(0, Math.round(nonNegFinite(value))));
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join(",");
}

/**
 * Walks up `parentSessionId` links with cycle protection to locate the root session owning a conversation family.
 * On a malformed cycle (e.g. `A -> B -> A` starting at `A`), returns the first repeated node (`A`).
 */
export function resolveRootSessionId<TId extends string>(
  sessionId: TId | null,
  sessions: readonly { readonly id: TId; readonly parentSessionId?: TId | undefined }[],
): TId | null {
  if (sessionId === null) return null;
  const byId = new Map<TId, TId | undefined>();
  for (const s of sessions) byId.set(s.id, s.parentSessionId);
  const visited = new Set<TId>();
  let cursor: TId = sessionId;
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const parentId = byId.get(cursor);
    if (parentId === undefined || !byId.has(parentId)) break;
    cursor = parentId;
  }
  return cursor;
}
