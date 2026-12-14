// Host plugin `rpc`: every GUI connection on the Host side. Provides ctx.rpc.

import type { Context } from "@deepseek-ai/cordis";
import type { Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { type ConnectionId, type ConnectionOrigin, RpcHub } from "./hub.ts";
import { RpcService } from "./service.ts";

export type { ConnectionId, ConnectionOrigin, RpcCall } from "./hub.ts";
export type { MethodDefinition, RpcService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    rpc: RpcService;
  }
  interface Events {
    "rpc/disconnected"(connection: ConnectionId, origin: ConnectionOrigin): void;
  }
}

/** The runtime object the Host entry hands over when it mounts this plugin. */
export interface RpcLink {
  /** `host.version` of the handshake response. */
  readonly appVersion: string;
  /** Called once per GUI connection; transports that arrived earlier are delivered on registration. */
  onClient(listener: (transport: Transport) => void): () => void;
  /** Fulfils with the ids of the ready plugins when assembly succeeds; never settles otherwise. */
  readonly started: Promise<readonly string[]>;
  /** Aborted when the Host starts to exit. */
  readonly closing: AbortSignal;
  /** Optional hook bracketing interactive foreground RPC calls so background Host jobs can yield. */
  readonly onForegroundCall?: (method: string) => (() => void) | undefined;
}

export const name = "rpc";

/** Starts accepting GUI connections and provides the service. */
export function apply(ctx: Context, link: RpcLink): void {
  const hub = new RpcHub({
    appVersion: link.appVersion,
    started: link.started,
    closing: link.closing,
    logger: ctx.logger,
    onDisconnected: (connection, origin) => ctx.emit("rpc/disconnected", connection, origin),
    ...(link.onForegroundCall !== undefined ? { onForegroundCall: link.onForegroundCall } : {}),
  });
  ctx.effect(() => {
    const off = link.onClient((transport) => {
      hub.attach((options) => createConnection(transport, options));
    });
    // One cleanup, in order: stop accepting connections, then close the ones that exist.
    return async () => {
      off();
      await hub.closeAll();
    };
  });
  new RpcService(ctx, hub);
}
