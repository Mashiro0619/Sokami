import type { SessionId } from "@sokami/contracts";
import type { DraftQuote, DraftRecord, UserAttachment } from "@sokami/host-sessions/protocol";
import { businessCode, isRpcError } from "@sokami/rpc";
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

const freshEmpty = (): WebDraft => ({ text: "", attachments: [], quotes: [], revision: null, dirty: false });

export function webDraftText(draft: WebDraft) {
  return [...draft.quotes.map((q) => q.markdown.trim()), draft.text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd()]
    .filter(Boolean)
    .join("\n\n");
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const isSession = (key: DraftKey): key is SessionId => !key.startsWith("new:");

function isAttachment(value: unknown): value is UserAttachment {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<UserAttachment>;
  return (
    typeof item.resourceId === "string" &&
    (item.kind === "image" || item.kind === "paste" || item.kind === "file") &&
    (item.filename === null || typeof item.filename === "string") &&
    typeof item.mimeType === "string" &&
    typeof item.sizeBytes === "number" &&
    Number.isFinite(item.sizeBytes) &&
    item.sizeBytes >= 0
  );
}

function isQuote(value: unknown): value is DraftQuote {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<DraftQuote>;
  return typeof item.id === "string" && typeof item.markdown === "string";
}

function cloneQuote(quote: DraftQuote): DraftQuote {
  return quote.review ? { ...quote, review: { ...quote.review } } : { ...quote };
}

function parseDraftRecord(raw: unknown): DraftRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<DraftRecord>;
  if (
    typeof item.text !== "string" ||
    typeof item.revision !== "number" ||
    !Number.isSafeInteger(item.revision) ||
    item.revision < 0 ||
    (item.attachments !== undefined && (!Array.isArray(item.attachments) || !item.attachments.every(isAttachment))) ||
    (item.quotes !== undefined && (!Array.isArray(item.quotes) || !item.quotes.every(isQuote)))
  ) {
    return null;
  }
  const attachments = item.attachments ? item.attachments.map((a) => ({ ...a })) : [];
  const quotes = item.quotes ? item.quotes.map(cloneQuote) : [];
  return {
    text: item.text,
    revision: item.revision,
    ...(attachments.length ? { attachments } : {}),
    ...(quotes.length ? { quotes } : {}),
  };
}

function sameAttachments(a: readonly UserAttachment[], b: readonly UserAttachment[]): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => item.resourceId === b[i]?.resourceId));
}

function sameQuotes(a: readonly DraftQuote[], b: readonly DraftQuote[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((q, i) => {
        const p = b[i];
        return (
          q === p ||
          (!!p &&
            q.id === p.id &&
            q.kind === p.kind &&
            q.label === p.label &&
            q.detail === p.detail &&
            q.markdown === p.markdown &&
            q.filePath === p.filePath &&
            q.startLine === p.startLine &&
            q.endLine === p.endLine &&
            q.review?.sessionId === p.review?.sessionId &&
            q.review?.turnId === p.review?.turnId &&
            q.review?.display === p.review?.display &&
            q.review?.side === p.review?.side &&
            q.review?.commentOffset === p.review?.commentOffset)
        );
      }))
  );
}

function sameContent(
  a: Pick<WebDraft, "text" | "attachments" | "quotes">,
  b: Pick<WebDraft, "text" | "attachments" | "quotes">,
): boolean {
  return a.text === b.text && sameAttachments(a.attachments, b.attachments) && sameQuotes(a.quotes, b.quotes);
}

const knownRevision = (draft: WebDraft) => Math.max(draft.revision ?? 0, draft.conflict?.revision ?? 0);

export function createWebDrafts(origin: string, storage: () => DraftStorage, warn: (error: unknown) => void) {
  const data = new Map<DraftKey, WebDraft>();
  // Our own autosave preserves the captured input. An edit or a new remote
  // revision changes its identity, even if the content is identical.
  const lineages = new WeakMap<WebDraft, number>();
  const listeners = new Set<() => void>();
  const timers = new Map<DraftKey, ReturnType<typeof setTimeout>>();
  const writing = new Map<SessionId, number>();
  const reading = new Map<SessionId, number>();
  const pendingRevision = new Map<SessionId, number>();
  const refreshAfterWrite = new Set<SessionId>();
  const saveAfterRead = new Set<SessionId>();
  let sequence = 0;
  let connection = 0;
  let nextLineage = 0;
  let client: Pick<SokamiRemoteClient, "request"> | null = null;
  const keyFor = (key: DraftKey) => `sokami.web.draft:${origin}:${key}`;

  function replace(key: DraftKey, draft: WebDraft, lineage = ++nextLineage) {
    lineages.set(draft, lineage);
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
      let value = freshEmpty();
      try {
        const raw = storage().getItem(keyFor(key));
        if (raw !== null) {
          const saved = JSON.parse(raw) as Partial<WebDraft> | null;
          if (
            saved &&
            typeof saved === "object" &&
            typeof saved.text === "string" &&
            Array.isArray(saved.attachments) &&
            saved.attachments.every(isAttachment) &&
            (saved.quotes === undefined || (Array.isArray(saved.quotes) && saved.quotes.every(isQuote))) &&
            (saved.revision === null ||
              (typeof saved.revision === "number" && Number.isSafeInteger(saved.revision) && saved.revision >= 0))
          ) {
            value = {
              text: saved.text,
              attachments: saved.attachments,
              quotes: saved.quotes ?? [],
              revision: saved.revision,
              dirty: true,
            };
          }
        }
      } catch (error) {
        queueMicrotask(() => warn(error));
      }
      lineages.set(value, ++nextLineage);
      data.set(key, value);
    }
    return data.get(key) ?? freshEmpty();
  }

  function cancelTimer(key: DraftKey) {
    clearTimeout(timers.get(key));
    timers.delete(key);
  }

  function reconcile(key: SessionId, remote: DraftRecord): boolean {
    const local = read(key);
    const known = Math.max(knownRevision(local), pendingRevision.get(key) ?? 0);
    if (remote.revision < known) return false;
    pendingRevision.delete(key);
    const attachments = remote.attachments ?? [];
    const quotes = remote.quotes ?? [];
    const remoteDraft = { text: remote.text, attachments, quotes };
    const matches = sameContent(local, remoteDraft);
    const remoteHasContent = Boolean(remote.text || attachments.length || quotes.length);
    if (!local.dirty || matches) {
      const sameRev = local.revision !== null && remote.revision === local.revision && !local.conflict;
      const preserveLineage = sameRev && matches ? lineages.get(local) : undefined;
      if (!local.dirty && !local.conflict && sameRev && matches) return true;
      cancelTimer(key);
      replace(
        key,
        { text: remote.text, attachments, quotes, revision: remote.revision, dirty: false },
        preserveLineage,
      );
      return true;
    }
    const canAutoSave =
      !local.conflict &&
      (local.revision !== null ? remote.revision === local.revision : remote.revision === 0 && !remoteHasContent);
    if (canAutoSave) {
      if (local.revision !== remote.revision) {
        replace(key, { ...local, revision: remote.revision }, lineages.get(local));
      }
      return true;
    }
    cancelTimer(key);
    const sameConflict =
      local.conflict !== undefined &&
      local.conflict.revision === remote.revision &&
      sameContent(
        {
          text: local.conflict.text,
          attachments: local.conflict.attachments ?? [],
          quotes: local.conflict.quotes ?? [],
        },
        remoteDraft,
      );
    if (!sameConflict) {
      replace(key, { ...local, conflict: remote }, lineages.get(local));
    }
    return true;
  }

  async function save(key: DraftKey): Promise<void> {
    cancelTimer(key);
    const local = read(key);
    const peer = client;
    if (!peer || !isSession(key) || !local.dirty || local.conflict || local.revision === null || writing.has(key))
      return;
    if (reading.has(key)) {
      saveAfterRead.add(key);
      return;
    }
    const epoch = connection;
    const token = ++sequence;
    writing.set(key, token);
    let succeeded = false;
    let needRefresh = false;
    try {
      const { revision } = await peer.request("draft/set", {
        target: { kind: "session", sessionId: key },
        text: local.text,
        attachments: local.attachments.map((a) => ({ ...a })),
        quotes: local.quotes.map(cloneQuote),
        expectedRevision: local.revision,
      });
      if (epoch !== connection || writing.get(key) !== token || !data.has(key)) return;
      writing.delete(key);
      const latest = read(key);
      if (latest.conflict || latest.revision !== local.revision) return;
      if (!Number.isSafeInteger(revision) || revision <= local.revision) {
        warn(new Error("Invalid draft revision"));
        return;
      }
      const stillDirty = latest !== local && !sameContent(latest, local);
      if (!stillDirty) cancelTimer(key);
      replace(key, { ...latest, revision, dirty: stillDirty }, lineages.get(latest));
      if ((pendingRevision.get(key) ?? 0) <= revision) pendingRevision.delete(key);
      else needRefresh = true;
      succeeded = true;
    } catch (error) {
      if (epoch !== connection || writing.get(key) !== token || !data.has(key)) return;
      writing.delete(key);
      if (businessCode(error) === "draft.conflict") {
        const details = isRpcError(error) ? error.data?.details : undefined;
        const current = parseDraftRecord(details?.current);
        const latest = read(key);
        if (current && current.revision > (latest.revision ?? 0) && reconcile(key, current)) {
          needRefresh = (pendingRevision.get(key) ?? 0) > current.revision;
        } else {
          needRefresh = true;
        }
      } else {
        warn(error);
        needRefresh = (pendingRevision.get(key) ?? 0) > knownRevision(read(key));
      }
    } finally {
      if (epoch === connection && writing.get(key) === token) writing.delete(key);
    }
    if (epoch !== connection || !data.has(key) || writing.has(key) || reading.has(key)) return;
    if (refreshAfterWrite.delete(key) || needRefresh) {
      void refresh(key);
      return;
    }
    if (succeeded) {
      const current = read(key);
      if (current.dirty && !current.conflict && current.revision !== null) void save(key);
    }
  }

  async function refresh(key: SessionId): Promise<void> {
    const peer = client;
    if (!peer) return;
    if (writing.has(key)) {
      refreshAfterWrite.add(key);
      return;
    }
    const epoch = connection;
    const seq = ++sequence;
    reading.set(key, seq);
    try {
      const raw = await peer.request("draft/get", { target: { kind: "session", sessionId: key } });
      if (epoch !== connection || reading.get(key) !== seq) return;
      reading.delete(key);
      const remote = parseDraftRecord(raw);
      if (!remote) {
        saveAfterRead.delete(key);
        warn(new Error("Invalid draft record"));
        return;
      }
      const applied = reconcile(key, remote);
      if (epoch !== connection || !data.has(key)) return;
      const shouldSave = saveAfterRead.delete(key);
      if (writing.has(key) || reading.has(key)) return;
      const latest = read(key);
      if (latest.dirty && !latest.conflict && latest.revision !== null && (applied || shouldSave)) {
        void save(key);
      }
    } catch (error) {
      if (epoch === connection && reading.get(key) === seq) {
        reading.delete(key);
        saveAfterRead.delete(key);
        warn(error);
      }
    } finally {
      if (epoch === connection && reading.get(key) === seq) reading.delete(key);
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
      connection++;
      client = peer;
      reading.clear();
      writing.clear();
      pendingRevision.clear();
      refreshAfterWrite.clear();
      saveAfterRead.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (peer) {
        for (const [key, draft] of data) {
          if (isSession(key) && (draft.dirty || draft.conflict)) void refresh(key);
        }
      }
    },
    updated(key: SessionId, revision: number) {
      if (!data.has(key) || !Number.isSafeInteger(revision)) return;
      if (revision <= knownRevision(read(key))) return;
      const announced = pendingRevision.get(key) ?? 0;
      if (revision < announced || (revision === announced && (reading.has(key) || writing.has(key)))) return;
      pendingRevision.set(key, revision);
      if (writing.has(key)) return;
      void refresh(key);
    },
    edit(key: DraftKey, text: string) {
      const previous = read(key);
      if (previous.text === text) return;
      replace(key, { ...previous, text, dirty: true });
      cancelTimer(key);
      if (isSession(key) && client && !previous.conflict && previous.revision !== null)
        timers.set(
          key,
          setTimeout(() => void save(key), 500),
        );
    },
    removeQuote(key: DraftKey, id: string) {
      const previous = read(key);
      const quotes = previous.quotes.filter((q) => q.id !== id);
      if (quotes.length === previous.quotes.length) return;
      replace(key, { ...previous, quotes, dirty: true });
      void save(key);
    },
    attach(key: DraftKey, attachment: UserAttachment) {
      const previous = read(key);
      if (previous.attachments.some((item) => item.resourceId === attachment.resourceId)) return;
      replace(key, { ...previous, attachments: [...previous.attachments, { ...attachment }], dirty: true });
      void save(key);
    },
    removeAttachment(key: DraftKey, id: UserAttachment["resourceId"]) {
      const previous = read(key);
      const attachments = previous.attachments.filter((item) => item.resourceId !== id);
      if (attachments.length === previous.attachments.length) return;
      replace(key, { ...previous, attachments, dirty: true });
      void save(key);
    },
    resolve(key: DraftKey, choice: "local" | "remote") {
      const { conflict, ...local } = read(key);
      if (!conflict) return;
      cancelTimer(key);
      if (choice === "remote") {
        replace(key, {
          text: conflict.text,
          attachments: conflict.attachments ? conflict.attachments.map((a) => ({ ...a })) : [],
          quotes: conflict.quotes ? conflict.quotes.map(cloneQuote) : [],
          revision: conflict.revision,
          dirty: false,
        });
        if (
          isSession(key) &&
          client &&
          !reading.has(key) &&
          !writing.has(key) &&
          (pendingRevision.get(key) ?? 0) > conflict.revision
        ) {
          void refresh(key);
        }
      } else {
        replace(key, { ...local, revision: conflict.revision, dirty: true });
        void save(key);
      }
    },
    sent(key: DraftKey, sent: WebDraft) {
      const current = read(key);
      if (current.conflict || !sameContent(current, sent)) return;
      const sentLineage = lineages.get(sent);
      const currentLineage = lineages.get(current);
      if (sentLineage !== undefined && currentLineage !== undefined) {
        if (sentLineage !== currentLineage) return;
      } else if (current.revision !== sent.revision) {
        return;
      }
      cancelTimer(key);
      replace(key, { ...freshEmpty(), dirty: isSession(key), revision: current.revision });
      void save(key);
    },
    remove(key: SessionId) {
      reading.delete(key);
      writing.delete(key);
      pendingRevision.delete(key);
      refreshAfterWrite.delete(key);
      saveAfterRead.delete(key);
      cancelTimer(key);
      replace(key, freshEmpty());
      data.delete(key);
    },
  };
}
