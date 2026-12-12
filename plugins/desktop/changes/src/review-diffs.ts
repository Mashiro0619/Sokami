import type { SessionId, TurnId } from "@sokami/contracts";
import type { FileDiff } from "@sokami/host-changes/protocol";
import { createStore } from "@sokami/store";
import type { ReviewTabActions } from "./entries.ts";

export type DiffLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly diff: FileDiff }
  | { readonly status: "error"; readonly message: string };

export interface DiffRequest {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly path: string;
  readonly key: string;
  readonly revision: number;
}

type Cached = { request: DiffRequest; state: DiffLoadState; bytes: number };
type Flight = { request: DiffRequest; controller: AbortController };
const LOADING: DiffLoadState = { status: "loading" };
const MAX_PENDING = 4;
const MAX_ITEMS = 96;
const BYTE_BUDGET = 24 * 1024 * 1024;

function matches(a: DiffRequest | undefined, b: DiffRequest) {
  return a?.revision === b.revision && a.sessionId === b.sessionId && a.turnId === b.turnId && a.path === b.path;
}

/** Upper estimate for UTF-16 strings plus array slots. Count limits also bound the number of tiny records. */
function estimateBytes(state: DiffLoadState) {
  if (state.status === "error") return state.message.length * 2 + 128;
  if (state.status !== "ready" || state.diff.kind !== "text") return 256;
  let bytes = 256;
  for (const hunk of state.diff.hunks) {
    bytes += 128;
    for (const line of hunk.lines) bytes += 32 + line.length * 2;
  }
  return bytes;
}

/** Loading is derived from live operations only. An aborted request cannot leave a permanent loading entry. */
export class ReviewDiffs {
  readonly source = createStore<ReadonlyMap<string, DiffLoadState>>(new Map());
  private readonly load: ReviewTabActions["loadDiff"];
  private readonly limit: number;
  private readonly complete = new Map<string, Cached>();
  private readonly pending = new Map<string, Flight>();
  private wanted = new Map<string, DiffRequest>();
  private bytes = 0;

  constructor(load: ReviewTabActions["loadDiff"], limit = BYTE_BUDGET) {
    this.load = load;
    this.limit = limit;
  }

  update(requests: readonly DiffRequest[]) {
    this.wanted = new Map(requests.map((request) => [request.key, request]));
    for (const [key, flight] of this.pending) {
      if (!matches(this.wanted.get(key), flight.request)) {
        this.pending.delete(key);
        flight.controller.abort();
      }
    }
    for (const request of requests) {
      const cached = this.complete.get(request.key);
      if (cached) {
        this.remove(request.key);
        if (matches(cached.request, request)) this.insert(cached);
      }
    }
    this.pump();
  }

  retry(key: string) {
    this.remove(key);
    this.pump();
  }

  reset() {
    this.complete.clear();
    this.bytes = 0;
    this.update([]);
  }

  private remove(key: string) {
    const cached = this.complete.get(key);
    if (cached) {
      this.complete.delete(key);
      this.bytes -= cached.bytes;
    }
  }

  private insert(cached: Cached) {
    this.complete.set(cached.request.key, cached);
    this.bytes += cached.bytes;
  }

  private settle(flight: Flight, state: DiffLoadState) {
    const { request } = flight;
    // A collapse and immediate re-open can have exactly the same file revision.
    if (this.pending.get(request.key) !== flight) return;
    this.pending.delete(request.key);
    this.insert({ request, state, bytes: estimateBytes(state) });
    this.pump();
  }

  private pump() {
    // Retain all mounted rows, even if a single visible large diff exceeds the background cache allowance.
    for (const key of this.complete.keys()) {
      if (this.complete.size <= MAX_ITEMS && this.bytes <= this.limit) break;
      if (!this.wanted.has(key)) this.remove(key);
    }
    const next = new Map<string, DiffLoadState>();
    for (const [key, request] of this.wanted) {
      const cached = this.complete.get(key);
      if (cached) {
        next.set(key, cached.state);
        continue;
      }
      if (!this.pending.has(key) && this.pending.size < MAX_PENDING) {
        const flight = { request, controller: new AbortController() };
        this.pending.set(key, flight);
        void this.load(request.sessionId, request.turnId, request.path, flight.controller.signal).then(
          (diff) => this.settle(flight, { status: "ready", diff }),
          (error) =>
            this.settle(flight, { status: "error", message: error instanceof Error ? error.message : String(error) }),
        );
      }
      if (this.pending.has(key)) next.set(key, LOADING);
    }
    const previous = this.source.getSnapshot();
    if (previous.size !== next.size || Array.from(next).some(([key, state]) => previous.get(key) !== state))
      this.source.set(next);
  }
}
