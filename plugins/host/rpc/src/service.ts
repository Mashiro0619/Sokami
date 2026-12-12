// RpcService: the typed ctx.rpc facade over the hub. Registrations belong to the plugin that makes them.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { MethodName, NotificationName, ParamsOf, PayloadOf, ResultOf } from "@sokami/contracts";
import type { Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import type { z } from "zod";
import { type ConnectionId, type ConnectionOrigin, type RpcCall, type RpcHub, toParamIssues } from "./hub.ts";

/** How a Host plugin defines one RPC method: a strict params schema and the handler. */
export interface MethodDefinition<M extends MethodName> {
  params: z.ZodType<ParamsOf<M>>;
  /** Whether authenticated remote connections (`origin === "remote"`) may call this method. Defaults to `false`. */
  allowRemote?: boolean;
  /** Keep it synchronous when it can be: a non-promise result is written out without any await around it. */
  handler: (params: ParamsOf<M>, call: RpcCall) => ResultOf<M> | Promise<ResultOf<M>>;
}

/** `ctx.rpc`. */
export class RpcService extends Service {
  private readonly hub: RpcHub;

  constructor(ctx: Context, hub: RpcHub) {
    super(ctx, "rpc");
    this.hub = hub;
  }

  /** Registers a method for as long as the calling plugin is loaded. Throws when the name is taken. */
  method<M extends MethodName>(name: M, definition: MethodDefinition<M>): () => void {
    const hub = this.hub;
    // `this.ctx` is the caller's context, so the registration is undone when the caller unloads.
    return this.ctx.effect(() =>
      hub.register(
        name,
        (raw) => {
          const parsed = definition.params.safeParse(raw);
          if (!parsed.success) return { ok: false, issues: toParamIssues(parsed.error) };
          return { ok: true, run: (call) => definition.handler(parsed.data, call) };
        },
        { allowRemote: definition.allowRemote === true },
      ),
    );
  }

  /** Sends a notification to every connection that completed the handshake. Written out before it returns. */
  notify<N extends NotificationName>(name: N, payload: PayloadOf<N>): void {
    this.hub.notify(name, payload);
  }

  /** Sends a notification only to initialized connections matching `origin` (`"local"` or `"remote"`). */
  notifyOrigin<N extends NotificationName>(origin: ConnectionOrigin, name: N, payload: PayloadOf<N>): void {
    this.hub.notify(name, payload, origin);
  }

  /** Sends a notification to the connections subscribed to `topic`. */
  notifyTopic<N extends NotificationName>(topic: string, name: N, payload: PayloadOf<N>): void {
    this.hub.notifyTopic(topic, name, payload);
  }

  /** Subscribes a connection to `topic`; `true` when the subscription is new. */
  trackTopic(connection: ConnectionId, topic: string, methods: ReadonlySet<NotificationName>): number {
    return this.hub.trackTopic(connection, topic, methods);
  }

  subscribe(connection: ConnectionId, topic: string): boolean {
    return this.hub.subscribe(connection, topic);
  }

  /** Removes a subscription; `true` when there was one. */
  unsubscribe(connection: ConnectionId, topic: string): boolean {
    return this.hub.unsubscribe(connection, topic);
  }

  /** Removes every connection's subscription to `topic`. Called by the owner when the object is deleted. */
  clearTopic(topic: string): void {
    this.hub.clearTopic(topic);
  }

  /** Attaches an authenticated external GUI transport (e.g. remote WebSocket) to the shared RPC hub as `"remote"`. */
  attachClient(transport: Transport, origin: ConnectionOrigin = "remote"): ConnectionId {
    return this.hub.attach((options) => createConnection(transport, options), origin);
  }

  /** Disconnects a single client connection by id. */
  disconnectClient(connection: ConnectionId): boolean {
    return this.hub.disconnect(connection);
  }
}
