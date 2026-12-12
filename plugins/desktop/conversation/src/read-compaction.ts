import type { ParamsOf, ResultOf, SessionId } from "@sokami/contracts";
import type { CompactionEntry } from "@sokami/host-sessions/protocol";

export type ReadCompaction = (
  params: ParamsOf<"session/readCompaction">,
) => Promise<ResultOf<"session/readCompaction">>;

export async function readFullCompaction(
  read: ReadCompaction,
  sessionId: SessionId,
  entry: CompactionEntry,
  signal: AbortSignal,
): Promise<CompactionEntry> {
  let offset = 0;
  const parts: string[] = [];
  for (;;) {
    signal.throwIfAborted();
    const { chunk, nextOffset } = await read({ sessionId, itemId: entry.id, version: entry.afterSeq, offset });
    signal.throwIfAborted();
    if (!chunk) throw new Error("Missing checkpoint data");
    parts.push(chunk);
    if (nextOffset === null) break;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new Error("Invalid checkpoint cursor");
    offset = nextOffset;
  }
  const full = JSON.parse(parts.join("")) as CompactionEntry;
  if (
    full?.id !== entry.id ||
    full.afterSeq !== entry.afterSeq ||
    full.deferred ||
    full.afterTurnId !== entry.afterTurnId
  )
    throw new Error("Checkpoint changed");
  return full;
}
