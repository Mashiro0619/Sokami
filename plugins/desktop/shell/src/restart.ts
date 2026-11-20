// The restart of the Host the user asks for from the connection banner, and the state the banner reads about it.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { Source } from "@sokami/store";
import type { ShellViewStore } from "./view-store.ts";

export interface RestartOptions {
  store: ShellViewStore;
  connection: Source<ConnectionState>;
  /** Asks the main process to start the Host again. */
  restart(): Promise<void>;
  logError(message: string, fields: Record<string, unknown>): void;
}

export interface RestartControl {
  /** The handler of the banner's button. Does nothing unless the Host has exited and no restart is pending. */
  request(): void;
  /** Undoes the subscription to the connection. */
  dispose(): void;
}

/** Creates the control. Every new connection snapshot puts the restart state back to `idle`. */
export function createRestartControl({ store, connection, restart, logError }: RestartOptions): RestartControl {
  /** Counts connection snapshots: a rejection that arrives after a newer snapshot is ignored. */
  let generation = 0;
  const off = connection.subscribe(() => {
    generation += 1;
    store.actions.setRestart("idle", null);
  });

  return {
    request() {
      const snapshot = connection.getSnapshot();
      if (snapshot.state !== "disconnected" || snapshot.reason.kind !== "host_exited") return;
      if (store.getSnapshot().restart === "pending") return;
      const asked = generation;
      store.actions.setRestart("pending", null);
      restart().then(
        // What happens next arrives as connection snapshots.
        () => {},
        (error: unknown) => {
          if (asked !== generation || store.getSnapshot().restart !== "pending") return;
          logError("host restart failed", { error });
          store.actions.setRestart("failed", error instanceof Error ? error.message : String(error));
        },
      );
    },
    dispose: off,
  };
}
