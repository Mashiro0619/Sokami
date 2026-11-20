// HostService: ctx.host. Turns the client into a Cordis service whose registrations belong to the calling plugin.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { MethodName, NotificationName, ParamsOf, PayloadOf, ResultOf } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import type { ConnectionState, HostClient } from "./client.ts";

/** `ctx.host`. It exists from the first successful handshake on and is not withdrawn on disconnect. */
export class HostService extends Service {
  /** The connection state; the first snapshot is `{ state: "connected" }`. */
  readonly connection: Source<ConnectionState>;
  private readonly client: HostClient;

  constructor(ctx: Context, client: HostClient) {
    super(ctx, "host");
    this.client = client;
    this.connection = client.connection;
  }

  /**
   * Sends a request to the Host. Never throws synchronously; every failure is an `RpcError`. Not connected means
   * `protocol.connection_closed` without sending. There is no timeout, and requests are not queued or resent.
   */
  request<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    options?: { signal?: AbortSignal },
  ): Promise<ResultOf<M>> {
    // The result is not validated: both ends come from the same build.
    return this.client.request(method, params, options) as Promise<ResultOf<M>>;
  }

  /** Listens for a notification for as long as the calling plugin is loaded; survives reconnects. */
  onNotification<N extends NotificationName>(name: N, listener: (payload: PayloadOf<N>) => void): () => void {
    const client = this.client;
    // `this.ctx` is the caller's context, so the registration is undone when the caller unloads.
    const ctx = this.ctx;
    // The payload is not validated either; the listener's parameter type is the registered payload type.
    const untyped = listener as (payload: unknown) => void;
    return ctx.effect(() => client.onNotification(name, untyped, ctx.fiber.name));
  }

  /** Calls `listener` now if connected, and after every later handshake. Client models load their data in it. */
  onConnected(listener: () => void | Promise<void>): () => void {
    const client = this.client;
    const ctx = this.ctx;
    return ctx.effect(() => client.onConnected(listener, ctx.fiber.name));
  }

  /** The Host plugin ids of the latest successful handshake; kept while disconnected. */
  get plugins(): readonly string[] {
    return this.client.plugins;
  }

  /** Asks the main process to start the Host again. Only effective once the Host has exited. */
  restart(): Promise<void> {
    return this.client.restart();
  }
}
