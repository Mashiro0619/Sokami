// The forwarding queue: collects warnings and errors and sends them to the Host in batches over `log/write`.

import type { LogEntry } from "@sokami/host-logger/protocol";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";

/** How many entries one `log/write` carries at most; equal to the Host's limit. */
export const BATCH_SIZE = 50;

/** How long the forwarder waits between deciding to send a batch and sending it. */
export const BATCH_INTERVAL_MS = 1000;

/** How many entries the queue holds, the batch in flight included. */
export const QUEUE_CAPACITY = 200;

/** The part of `ctx.host` the forwarder uses. */
export interface ForwarderHost {
  request(method: "log/write", params: { entries: LogEntry[] }): Promise<unknown>;
  readonly connection: { getSnapshot(): { state: string } };
  /** The Host plugin ids of the latest handshake. */
  readonly plugins: readonly string[];
}

export interface ForwarderOptions {
  host: ForwarderHost;
  /** Starts a timer and returns the function that cancels it. */
  setTimer(run: () => void, ms: number): () => void;
  /** Prints a failed `log/write` that is not a closed connection. It must not go through `ctx.logger`. */
  printFailure(error: unknown): void;
}

export interface Forwarder {
  /** Queues one entry. Dropped when the Host has no `logger`, counted and dropped when the queue is full. */
  push(entry: LogEntry): void;
  /** To be called from `ctx.host.onConnected`: decides whether to forward at all, then sends at once. */
  connected(): void;
  /** Cancels the timer and, while connected, sends what is left batch by batch; the rest is dropped on a failure. */
  flush(): Promise<void>;
}

type Outcome = "sent" | "kept" | "failed";

/** Creates the forwarder. Entries pushed before the first `connected()` are kept and go out with it. */
export function createForwarder(options: ForwarderOptions): Forwarder {
  const { host, setTimer, printFailure } = options;
  const queue: LogEntry[] = [];
  let dropped = 0;
  let cancel: (() => void) | undefined;
  // The request in flight; it settles after its batch has been dealt with and never rejects.
  let inFlight: Promise<void> | undefined;
  // Until the first handshake is looked at, entries are kept: the Host most likely has a `logger`.
  let forwarding = true;
  let stopped = false;

  function isConnected(): boolean {
    return host.connection.getSnapshot().state === "connected";
  }

  function cancelTimer(): void {
    cancel?.();
    cancel = undefined;
  }

  function schedule(): void {
    if (stopped || cancel !== undefined || inFlight !== undefined || queue.length === 0 || !isConnected()) return;
    cancel = setTimer(() => {
      cancel = undefined;
      send();
    }, BATCH_INTERVAL_MS);
  }

  // Sends the head of the queue. The batch stays in the queue until the Host has answered.
  function send(): Promise<Outcome> | undefined {
    if (inFlight !== undefined || queue.length === 0 || !isConnected()) return undefined;
    const batch = queue.slice(0, BATCH_SIZE);
    const done = host.request("log/write", { entries: batch }).then(
      (): Outcome => {
        remove(batch);
        return "sent";
      },
      (error: unknown): Outcome => {
        // A closed connection keeps the batch for the next handshake; anything else would fail again.
        if (businessCode(error) === CONNECTION_CLOSED) return "kept";
        remove(batch);
        printFailure(error);
        return "failed";
      },
    );
    inFlight = done.then(() => {
      inFlight = undefined;
      // Does nothing while disconnected: a kept batch waits for the next handshake.
      schedule();
    });
    return done;
  }

  // The queue may have been emptied while the request was in flight: only remove what is still at its head.
  function remove(batch: readonly LogEntry[]): void {
    if (queue[0] === batch[0]) queue.splice(0, batch.length);
  }

  return {
    push(entry) {
      if (stopped || !forwarding) return;
      if (queue.length >= QUEUE_CAPACITY) {
        // The entries that arrived first stay: the earliest of a burst usually point at the cause.
        dropped += 1;
        return;
      }
      if (dropped > 0) {
        queue.push({
          ts: entry.ts,
          level: "warn",
          name: "logger",
          msg: "log queue overflowed",
          fields: { dropped },
        });
        dropped = 0;
      }
      if (queue.length >= QUEUE_CAPACITY) dropped += 1;
      else queue.push(entry);
      schedule();
    },
    connected() {
      if (stopped) return;
      forwarding = host.plugins.includes("logger");
      if (!forwarding) {
        // The Host has no `log/write`: nothing queued can ever be delivered.
        cancelTimer();
        queue.length = 0;
        dropped = 0;
        return;
      }
      cancelTimer();
      send();
    },
    async flush() {
      stopped = true;
      cancelTimer();
      await inFlight;
      while (queue.length > 0) {
        const outcome = await send();
        await inFlight;
        // Not connected, kept after a closed connection, or refused: the rest is given up.
        if (outcome !== "sent") break;
      }
      queue.length = 0;
    },
  };
}
