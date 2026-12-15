import type { ItemId, PayloadOf, SessionId, TurnId } from "@sokami/contracts";
import type { Item, ItemDelta, SessionContent } from "@sokami/host-sessions/protocol";
import { businessCode } from "@sokami/rpc";
import type { SokamiRemoteClient } from "./rpc-client.ts";
import { applyItemUpsert, applyTurnCompleted, applyTurnStarted, reduceSingleItem } from "./session-reducer.ts";

type Peer = Pick<SokamiRemoteClient, "request">;
type Method = "turn/started" | "turn/completed" | "item/started" | "item/completed" | "item/delta";
type Change = { [K in Method]: { method: K; data: PayloadOf<K> } }[Method];
type Entry = SessionContent["turns"][number];
type Listener = () => void;
type Schedule = (fn: Listener) => () => void;

const nextFrame: Schedule = (fn) => {
  const id = requestAnimationFrame(fn);
  return () => cancelAnimationFrame(id);
};

/** Pages can overlap inside a turn. Keep newer item versions and the original call order. */
function joinTurns(older: Entry[], newer: Entry[]) {
  const byId = new Map(older.map((entry) => [entry.turn.id, entry]));
  for (const entry of newer) {
    const first = byId.get(entry.turn.id);
    if (!first) {
      byId.set(entry.turn.id, entry);
      continue;
    }
    const items = new Map(first.items.map((item) => [item.id, item]));
    for (const item of entry.items) items.set(item.id, item);
    byId.set(entry.turn.id, {
      turn: entry.turn,
      items: [...items.values()],
      ...(first.partialStart ? { partialStart: true } : {}),
      ...(entry.partialEnd ? { partialEnd: true } : {}),
    });
  }
  return [...byId.values()];
}

function mergeTimeline<T>(older: T[] | undefined, moreRecent: T[] | undefined, identity: (e: T) => string | number) {
  if (!older?.length) return moreRecent;
  if (!moreRecent?.length) return older;
  const keep = new Set(moreRecent.map(identity));
  return [...older.filter((e) => !keep.has(identity(e))), ...moreRecent];
}

export function prependPage(current: SessionContent, page: SessionContent): SessionContent {
  const { olderCursor: _old, turnOffset: _offset, ...rest } = current;
  const compactions = mergeTimeline(page.compactions, current.compactions, (c) => c.id);
  const markers = mergeTimeline(page.markers, current.markers, (m) => m.seq);
  return {
    ...rest,
    turns: joinTurns(page.turns, current.turns),
    ...(page.turnOffset ? { turnOffset: page.turnOffset } : {}),
    ...(compactions ? { compactions } : {}),
    ...(markers ? { markers } : {}),
    ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
  };
}

function mergeIncrement(current: SessionContent, delta: SessionContent): SessionContent {
  const { todos: _old, compactions, markers, ...rest } = current;
  const { timelineUnchanged, ...updated } = delta;
  // A delta replaces complete turns. Combining its items as a newer page would
  // put the missing beginning of a previously split turn after its suffix.
  const replacements = delta.turns.length ? new Map(current.turns.map((entry) => [entry.turn.id, entry])) : null;
  for (const entry of delta.turns) replacements?.set(entry.turn.id, entry);
  return {
    ...rest,
    ...(timelineUnchanged && compactions ? { compactions } : {}),
    ...(timelineUnchanged && markers ? { markers } : {}),
    ...updated,
    turns: replacements ? [...replacements.values()] : current.turns,
  };
}

function mergeDelta(previous: ItemDelta | undefined, next: ItemDelta): ItemDelta | undefined {
  if (previous?.type === "text.delta" && next.type === "text.delta" && previous.index === next.index)
    return { ...next, text: previous.text + next.text };
  if (previous?.type === "thinking.delta" && next.type === "thinking.delta" && previous.index === next.index)
    return { ...next, text: previous.text + next.text };
  if (previous?.type === "tool.delta" && next.type === "tool.delta")
    return { ...next, text: previous.text + next.text };
  if (previous?.type === "executor.text" && next.type === "executor.text")
    return { ...next, text: previous.text + next.text };
  if (previous?.type === "executor.thinking" && next.type === "executor.thinking")
    return { ...next, text: previous.text + next.text };
  return undefined;
}

interface Snapshot {
  content: SessionContent | null;
  error: string | null;
  loading: boolean;
}
const empty: Snapshot = { content: null, error: null, loading: false };
const CACHE_BUDGET = 16 * 1024 * 1024;
const PAGE_RESERVE = 256 * 1024;
const SESSION_LIMIT = 8;

/** One foreground subscription. The shell sees structural changes only. Streaming updates go to the matching item. */
export class SessionTimeline {
  private current: Snapshot = empty;
  private listeners = new Set<Listener>();
  private active = new Map<ItemId, Item>();
  private itemListeners = new Map<ItemId, Set<Listener>>();
  private pending = new Map<ItemId, ItemDelta[]>();
  private cancelFrame: (() => void) | undefined;
  private schedule: Schedule;
  private peer: Peer | null = null;
  private id: SessionId | null = null;
  private generation = 0;
  private cursor = 0;
  private buffer: Change[] | null = null;
  private overflow = false;
  private resyncs = 0;
  private reading = false;
  private liveTurn: TurnId | null = null;
  private liveItems = new Map<ItemId, Item>();
  private readonly recent = new Map<SessionId, { content: SessionContent; weight: number }>();
  private weight = 0;
  constructor(schedule: Schedule = nextFrame) {
    this.schedule = schedule;
  }
  getSnapshot = () => this.current;
  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  observe(id: ItemId, listener: Listener) {
    const listeners = this.itemListeners.get(id) ?? new Set();
    this.itemListeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.itemListeners.delete(id);
    };
  }
  live(item: Item): Item {
    return this.active.get(item.id) ?? item;
  }
  private publish(next: Snapshot) {
    this.current = next;
    for (const listener of this.listeners) listener();
  }
  private resetPending() {
    this.cancelFrame?.();
    this.cancelFrame = undefined;
    this.pending.clear();
    this.buffer = null;
    this.reading = false;
    this.overflow = false;
  }
  disconnect() {
    ++this.generation;
    this.peer = null;
    this.resetPending();
    if (this.current.loading) this.publish({ ...this.current, loading: false });
  }
  /** Keep immutable, completed histories for quick return. Reserve a full remote page for each read.
   * Incoming complete items count too, while frame-level deltas never trigger a history scan. */
  reset(remember = true) {
    const { content } = this.current;
    if (remember && this.id && content && !this.liveTurn && !this.current.loading && this.weight <= CACHE_BUDGET) {
      this.recent.set(this.id, { content, weight: this.weight });
      let total = 0;
      for (const entry of this.recent.values()) total += entry.weight;
      for (const [key, entry] of this.recent) {
        if (total <= CACHE_BUDGET && this.recent.size <= SESSION_LIMIT) break;
        total -= entry.weight;
        this.recent.delete(key);
      }
    }
    this.weight = 0;
    this.disconnect();
    this.liveTurn = null;
    this.liveItems.clear();
    this.active.clear();
    this.id = null;
    this.publish(empty);
  }
  clear() {
    this.recent.clear();
    this.reset(false);
  }
  remove(id: SessionId) {
    this.recent.delete(id);
    if (id === this.id) this.reset(false);
  }
  async open(peer: Peer, id: SessionId, fresh = false): Promise<boolean> {
    if (this.id !== id) {
      this.reset();
      const cached = this.recent.get(id);
      this.recent.delete(id);
      if (!fresh && cached) {
        this.current = { content: cached.content, loading: true, error: null };
        this.weight = cached.weight;
      }
    }
    this.peer = peer;
    this.id = id;
    this.resyncs = 0;
    return this.subscribeSession(fresh);
  }
  private async resync(): Promise<boolean> {
    // A persistent mismatch must surface a retry action, not create an endless subscribe loop.
    if (++this.resyncs > 2) {
      this.resetPending();
      this.publish({ content: null, error: "session.history_stale", loading: false });
      return false;
    }
    return this.subscribeSession(true);
  }
  private async subscribeSession(fresh: boolean): Promise<boolean> {
    const peer = this.peer;
    const id = this.id;
    if (!peer || !id) return false;
    const generation = ++this.generation;
    this.resetPending();
    this.buffer = [];
    const previous = this.current.content;
    const incremental = !fresh && !!previous && !this.current.error && !this.liveTurn;
    this.publish({ content: previous, error: null, loading: true });
    try {
      const response = await peer.request("session/subscribe", {
        sessionId: id,
        ...(incremental ? { afterSeq: previous.seq } : {}),
      });
      if (this.generation !== generation) return false;
      if (this.overflow) return this.resync();
      const content = incremental ? mergeIncrement(previous, response) : response;
      this.weight = incremental ? this.weight + (response.turns.length ? PAGE_RESERVE : 0) : PAGE_RESERVE;
      this.cursor = response.subscriptionCursor ?? 0;
      const replay = this.buffer;
      this.buffer = null;
      this.active.clear();
      const turn = content.turns.at(-1);
      this.liveTurn = turn?.turn.status === "running" ? turn.turn.id : null;
      this.liveItems = new Map(this.liveTurn && turn ? turn.items.map((item) => [item.id, item]) : []);
      this.current = { content, error: null, loading: false };
      for (const event of replay) {
        if (!this.apply(event)) return this.resync();
      }
      this.resyncs = 0;
      this.publish(this.current);
      return true;
    } catch (error) {
      if (this.generation !== generation) return false;
      this.buffer = null;
      if (incremental && businessCode(error) === "session.history_stale") return this.resync();
      this.publish({ content: null, error: error instanceof Error ? error.message : String(error), loading: false });
      return false;
    }
  }
  rewound(id: SessionId) {
    this.recent.delete(id);
    if (id !== this.id || !this.peer) return;
    this.publish(empty);
    void this.resync();
  }
  notify(event: Change) {
    if (event.data.sessionId !== this.id || !this.peer) return;
    if (this.buffer) {
      if (this.buffer.length < 2048) this.buffer.push(event);
      else this.overflow = true;
      return;
    }
    if (!this.current.content) return;
    const before = this.current;
    if (!this.apply(event)) {
      void this.resync();
      return;
    }
    if (before !== this.current) this.publish(this.current);
  }
  private apply(event: Change): boolean {
    const content = this.current.content;
    if (!content) return false;
    const cursor = event.data.subscriptionCursor;
    if (cursor !== undefined) {
      if (cursor <= this.cursor) return true;
      if (cursor !== this.cursor + 1) return false;
      this.cursor = cursor;
    }
    if (event.method === "item/delta") {
      const { turnId, itemId, delta } = event.data;
      if (this.liveTurn !== turnId || !this.liveItems.has(itemId)) return false;
      const queue = this.pending.get(itemId) ?? [];
      const combined = mergeDelta(queue.at(-1), delta);
      if (combined) queue[queue.length - 1] = combined;
      else queue.push(delta);
      this.pending.set(itemId, queue);
      if (queue.length >= 256 || (combined && "text" in combined && combined.text.length >= 65536)) this.flush();
      else this.cancelFrame ??= this.schedule(() => this.flush());
      return true;
    }
    const allowSameSeq = event.method === "item/completed";
    if (allowSameSeq ? event.data.seq < content.seq : event.data.seq <= content.seq) return true;
    let next: SessionContent;
    if (event.method === "turn/started") {
      const { turn, seq } = event.data;
      next = applyTurnStarted(content, seq, turn);
      this.liveTurn = turn.id;
      this.liveItems.clear();
    } else if (event.method === "turn/completed") {
      const { turn, seq } = event.data;
      this.flush();
      next = applyTurnCompleted(content, seq, turn);
      if (this.active.size) {
        const entry = next.turns.at(-1);
        if (entry?.turn.id === turn.id) {
          const turns = next.turns.slice();
          turns[turns.length - 1] = { ...entry, items: entry.items.map((item) => this.live(item)) };
          next = { ...next, turns };
        }
        this.active.clear();
      }
      if (this.liveTurn === turn.id) {
        this.liveTurn = null;
        this.liveItems.clear();
      }
    } else {
      const { seq, turnId, item } = event.data;
      // Account for standalone item notifications without serializing a collapsed tool body.
      if (this.weight <= CACHE_BUDGET) this.weight += PAGE_RESERVE;
      this.pending.delete(item.id);
      this.active.delete(item.id);
      if (this.liveTurn === turnId) this.liveItems.set(item.id, item);
      next = applyItemUpsert(content, seq, turnId, item);
    }
    this.current = { ...this.current, content: next };
    return true;
  }
  private flush() {
    this.cancelFrame?.();
    this.cancelFrame = undefined;
    for (const [id, deltas] of this.pending) {
      const base = this.active.get(id) ?? this.liveItems.get(id);
      if (!base) continue;
      const updated = deltas.reduce(reduceSingleItem, base);
      if (base === updated) continue;
      this.active.set(id, updated);
      for (const notify of this.itemListeners.get(id) ?? []) notify();
    }
    this.pending.clear();
  }
  async older(beforeCommit: () => void) {
    const peer = this.peer;
    const sessionId = this.id;
    const cursor = this.current.content?.olderCursor;
    if (!sessionId || !peer || !cursor || this.reading || this.buffer) return;
    const generation = this.generation;
    this.reading = true;
    try {
      const page = await peer.request("session/readPage", { sessionId, cursor });
      if (this.generation !== generation || !this.current.content) return;
      this.weight += PAGE_RESERVE;
      beforeCommit();
      this.publish({ ...this.current, content: prependPage(this.current.content, page) });
    } catch (error) {
      if (this.generation !== generation) return;
      if (businessCode(error) === "session.history_stale") {
        await this.resync();
        return;
      }
      throw error;
    } finally {
      if (this.generation === generation) this.reading = false;
    }
  }
  async readItem(turnId: TurnId, item: Item, signal: AbortSignal): Promise<Item | null> {
    const sessionId = this.id;
    const peer = this.peer;
    if (!sessionId || !peer || !item.deferred) return null;
    const generation = this.generation;
    const parts: string[] = [];
    let offset = 0;
    try {
      while (!signal.aborted) {
        const page = await peer.request("session/readItem", {
          sessionId,
          turnId,
          itemId: item.id,
          version: item.deferred.version,
          offset,
        });
        if (signal.aborted || generation !== this.generation) return null;
        parts.push(page.chunk);
        if (page.nextOffset === null) {
          const value = JSON.parse(parts.join("")) as Item;
          if (value.id !== item.id || value.type !== item.type || value.deferred) return null;
          return value;
        }
        if (page.nextOffset <= offset) return null;
        offset = page.nextOffset;
      }
    } catch (error) {
      if (!signal.aborted && generation === this.generation && businessCode(error) === "session.history_stale")
        await this.resync();
      else throw error;
    }
    return null;
  }
}
