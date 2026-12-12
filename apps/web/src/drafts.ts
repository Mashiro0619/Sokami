import type { SessionId } from "@sokami/contracts";
import type { DraftQuote, DraftRecord, UserAttachment } from "@sokami/host-sessions/protocol";
import { businessCode } from "@sokami/rpc";
import type { SokamiRemoteClient } from "./rpc-client.ts";

export type DraftKey = SessionId | `new:${string}`;
export interface WebDraft {
  readonly text: string;
  readonly attachments: UserAttachment[];
  readonly quotes: DraftQuote[];
  readonly revision: number | null;
  readonly dirty: boolean;
  readonly conflict?: DraftRecord;
}
const empty: WebDraft = { text: "", attachments: [], quotes: [], revision: null, dirty: false };

export function webDraftText(draft: WebDraft) {
  return [...draft.quotes.map((q) => q.markdown.trim()), draft.text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd()]
    .filter(Boolean)
    .join("\n\n");
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const isSession = (key: DraftKey): key is SessionId => !key.startsWith("new:");

export function createWebDrafts(origin: string, storage: () => DraftStorage, warn: (error: unknown) => void) {
  const data = new Map<DraftKey, WebDraft>();
  const listeners = new Set<() => void>();
  const timers = new Map<DraftKey, ReturnType<typeof setTimeout>>();
  const writing = new Set<SessionId>();
  const reading = new Map<SessionId, number>();
  let sequence = 0;
  let client: Pick<SokamiRemoteClient, "request"> | null = null;
  const keyFor = (key: DraftKey) => `sokami.web.draft:${origin}:${key}`;
  function replace(key: DraftKey, draft: WebDraft) {
    data.set(key, draft);
    try {
      if (draft.dirty && (isSession(key) || draft.text || draft.attachments.length || draft.quotes.length)) {
        storage().setItem(keyFor(key), JSON.stringify({ ...draft, conflict: undefined }));
      } else storage().removeItem(keyFor(key));
    } catch (error) {
      warn(error);
    }
    for (const listener of listeners) listener();
  }
  function read(key: DraftKey): WebDraft {
    if (!data.has(key)) {
      let value = empty;
      try {
        const raw = storage().getItem(keyFor(key));
        if (raw !== null) {
          const saved = JSON.parse(raw) as WebDraft;
          if (
            typeof saved.text === "string" &&
            Array.isArray(saved.attachments) &&
            (saved.quotes === undefined ||
              (Array.isArray(saved.quotes) && saved.quotes.every((q) => typeof q?.markdown === "string"))) &&
            (saved.revision === null || Number.isSafeInteger(saved.revision))
          )
            value = { ...saved, quotes: saved.quotes ?? [], dirty: true };
        }
      } catch (error) {
        queueMicrotask(() => warn(error));
      }
      data.set(key, value);
    }
    return data.get(key) ?? empty;
  }
  function cancelTimer(key: DraftKey) {
    clearTimeout(timers.get(key));
    timers.delete(key);
  }
  async function save(key: DraftKey): Promise<void> {
    cancelTimer(key);
    const local = read(key);
    const peer = client;
    if (!peer || !isSession(key) || !local.dirty || local.conflict || local.revision === null || writing.has(key))
      return;
    writing.add(key);
    try {
      const { revision } = await peer.request("draft/set", {
        target: { kind: "session", sessionId: key },
        text: local.text,
        attachments: local.attachments,
        quotes: local.quotes,
        expectedRevision: local.revision,
      });
      if (peer !== client || !data.has(key)) return;
      const latest = read(key);
      if (revision < (latest.revision ?? 0) || latest.conflict) return;
      replace(key, { ...latest, revision, dirty: latest !== local });
    } catch (error) {
      if (peer !== client || !data.has(key)) return;
      if (businessCode(error) === "draft.conflict") void refresh(key);
      else warn(error);
      return;
    } finally {
      if (client === peer) writing.delete(key);
    }
    if (read(key).dirty) void save(key);
  }
  async function refresh(key: SessionId) {
    const peer = client;
    if (!peer) return;
    const seq = ++sequence;
    reading.set(key, seq);
    try {
      const remote = await peer.request("draft/get", { target: { kind: "session", sessionId: key } });
      if (peer !== client || reading.get(key) !== seq) return;
      const local = read(key);
      if (remote.revision < (local.revision ?? 0)) return;
      const attachments = remote.attachments ?? [];
      const quotes = remote.quotes ?? [];
      const matches =
        local.text === remote.text &&
        JSON.stringify(local.quotes) === JSON.stringify(quotes) &&
        local.attachments.length === attachments.length &&
        local.attachments.every((a, i) => a.resourceId === attachments[i]?.resourceId);
      if (!local.dirty || matches)
        replace(key, { text: remote.text, attachments, quotes, revision: remote.revision, dirty: false });
      else if (remote.revision === (local.revision ?? 0)) {
        replace(key, { ...local, revision: remote.revision });
        void save(key);
      } else replace(key, { ...local, conflict: remote });
    } catch (error) {
      if (peer === client && reading.get(key) === seq) warn(error);
    } finally {
      if (reading.get(key) === seq) reading.delete(key);
    }
  }
  return {
    origin,
    warn,
    read,
    refresh,
    save,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect(peer: typeof client) {
      client = peer;
      reading.clear();
      writing.clear();
      for (const key of timers.keys()) cancelTimer(key);
      if (peer) for (const [key, draft] of data) if (isSession(key) && draft.dirty) void refresh(key);
    },
    updated(key: SessionId, revision: number) {
      if (!data.has(key) || revision <= (read(key).revision ?? 0)) return;
      if (writing.has(key) && revision === (read(key).revision ?? 0) + 1) return;
      void refresh(key);
    },
    edit(key: DraftKey, text: string) {
      replace(key, { ...read(key), text, dirty: true });
      cancelTimer(key);
      if (isSession(key))
        timers.set(
          key,
          setTimeout(() => void save(key), 500),
        );
    },
    removeQuote(key: DraftKey, id: string) {
      const previous = read(key);
      replace(key, { ...previous, quotes: previous.quotes.filter((q) => q.id !== id), dirty: true });
      void save(key);
    },
    attach(key: DraftKey, attachment: UserAttachment) {
      const previous = read(key);
      replace(key, { ...previous, attachments: [...previous.attachments, attachment], dirty: true });
      void save(key);
    },
    removeAttachment(key: DraftKey, id: UserAttachment["resourceId"]) {
      const previous = read(key);
      replace(key, {
        ...previous,
        attachments: previous.attachments.filter((item) => item.resourceId !== id),
        dirty: true,
      });
      void save(key);
    },
    resolve(key: DraftKey, choice: "local" | "remote") {
      const { conflict, ...local } = read(key);
      if (!conflict) return;
      if (choice === "remote")
        replace(key, {
          text: conflict.text,
          attachments: conflict.attachments ?? [],
          quotes: conflict.quotes ?? [],
          revision: conflict.revision,
          dirty: false,
        });
      else {
        replace(key, { ...local, revision: conflict.revision, dirty: true });
        void save(key);
      }
    },
    sent(key: DraftKey, sent: WebDraft) {
      const current = read(key);
      if (
        current.conflict ||
        current.text !== sent.text ||
        current.attachments !== sent.attachments ||
        current.quotes !== sent.quotes
      )
        return;
      replace(key, { ...empty, dirty: isSession(key), revision: current.revision });
      void save(key);
    },
    remove(key: SessionId) {
      reading.delete(key);
      cancelTimer(key);
      replace(key, empty);
      data.delete(key);
    },
  };
}
