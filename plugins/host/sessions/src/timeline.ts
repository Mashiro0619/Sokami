import { type ParamsOf, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { type CompactionEntry, type SessionContent, SessionErrorCode, type SessionMarker } from "./protocol.ts";

// Timeline rows share the same sequence space as turns and items. Never serialize
// all old summaries into the head of every write and every remote response.
type Timeline = Pick<SessionContent, "compactions" | "markers">;
export interface TimelineHead
  extends Omit<SessionContent, "turns" | "seq" | "markers" | "compactions" | "timelineUnchanged"> {
  timelineSeq?: number;
}

export function previewCompaction(entry: CompactionEntry, json = JSON.stringify(entry)): CompactionEntry {
  if (Buffer.byteLength(json) <= 4096) return entry;
  const { error, ...rest } = entry;
  const excerpt = (s: string) => s.slice(0, 192).replace(/[\uD800-\uDBFF]$/, "");
  return {
    ...rest,
    summary: excerpt(entry.summary),
    readFiles: [],
    modifiedFiles: [],
    ...(error ? { error: excerpt(error) } : {}),
    deferred: true,
  };
}

/** Oversize change notifications re-open the bounded subscription instead of flooding all sockets. */
export function notificationTimeline({ markers, compactions }: Timeline) {
  const result = {
    ...(markers ? { markers } : {}),
    ...(compactions ? { compactions: compactions.map((c) => previewCompaction(c)) } : {}),
  };
  return Buffer.byteLength(JSON.stringify(result)) > 128 * 1024 ? { resync: true as const } : result;
}

export function createTimeline(storage: StorageService) {
  const clear = storage.prepare("DELETE FROM sessions_history_timeline WHERE session_id=?");
  const insert = storage.prepare(
    "INSERT INTO sessions_history_timeline(session_id,seq,turn_id,item_id,entry_json,full_json) VALUES(?,?,?,?,?,?)",
  );
  const list = storage.prepare(
    "SELECT seq,item_id,entry_json FROM sessions_history_timeline WHERE session_id=? AND seq<? ORDER BY seq DESC",
  );
  const upcoming = storage.prepare(
    "SELECT seq,item_id,entry_json FROM sessions_history_timeline WHERE session_id=? AND seq>? ORDER BY seq",
  );
  const sessionMarkers = storage.prepare(
    "SELECT entry_json FROM sessions_history_timeline WHERE session_id=? AND item_id IS NULL ORDER BY seq",
  );
  function markerNotification(id: SessionId) {
    const markers: SessionMarker[] = [];
    let bytes = 0;
    for (const row of sessionMarkers.iterate(id)) {
      const json = String(row.entry_json);
      bytes += Buffer.byteLength(json) + 1;
      if (bytes > 128 * 1024) return { markers: [], resync: true as const };
      markers.push(JSON.parse(json));
    }
    return { markers };
  }
  const switches = storage.prepare(
    "SELECT seq,entry_json FROM sessions_history_timeline WHERE session_id=? AND turn_id=? AND item_id IS NULL",
  );
  const normalize = storage.prepare("UPDATE sessions_history_timeline SET entry_json=? WHERE session_id=? AND seq=?");
  const read = storage.prepare(
    "SELECT substr(full_json,?,?) AS chunk FROM sessions_history_timeline WHERE session_id=? AND seq=? AND item_id=?",
  );
  function replace(id: SessionId, seq: number, metadata: Timeline & TimelineHead): TimelineHead {
    const { compactions, markers, ...rest } = metadata;
    clear.run(id);
    for (const marker of markers ?? []) insert.run(id, marker.seq, marker.turnId, null, JSON.stringify(marker), null);
    for (const entry of compactions ?? []) {
      const json = JSON.stringify(entry);
      const short = previewCompaction(entry, json);
      insert.run(
        id,
        entry.afterSeq,
        entry.afterTurnId,
        entry.id,
        short === entry ? json : JSON.stringify(short),
        short === entry ? null : json,
      );
    }
    return compactions?.length || markers?.length ? { ...rest, timelineSeq: seq } : rest;
  }
  function settle(id: SessionId, turn: TurnId, lastItem: unknown) {
    let changed = false;
    if (!lastItem) return false;
    for (const row of switches.all(id, turn)) {
      const marker = JSON.parse(String(row.entry_json)) as SessionMarker;
      if (marker.afterItemId !== lastItem) continue;
      normalize.run(JSON.stringify({ ...marker, afterItemId: null }), id, Number(row.seq));
      changed = true;
    }
    return changed;
  }

  function* entries(id: SessionId, boundary: number, direction: "older" | "newer") {
    const statement = direction === "older" ? list : upcoming;
    for (const row of statement.iterate(id, boundary)) {
      const json = String(row.entry_json);
      yield { seq: Number(row.seq), json, checkpoint: row.item_id !== null, bytes: Buffer.byteLength(json) + 1 };
    }
  }

  function readCompaction({ sessionId, itemId, version, offset }: ParamsOf<"session/readCompaction">) {
    const size = 16384;
    const data = read.get(offset + 1, size + 1, sessionId, version, itemId)?.chunk;
    if (typeof data !== "string" || !data)
      throw new SokamiError(SessionErrorCode.historyStale, "The compaction checkpoint has changed");
    const codepoints = Array.from(data);
    return codepoints.length > size
      ? { chunk: codepoints.slice(0, size).join(""), nextOffset: offset + size }
      : { chunk: data, nextOffset: null };
  }
  return { replace, settle, entries, readCompaction, markerNotification };
}
