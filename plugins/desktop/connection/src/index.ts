// Desktop plugin `connection`: the page's end of the GUI connection. Provides ctx.host.

import type { Context } from "@deepseek-ai/cordis";
import { createConnection, portTransport } from "@sokami/rpc/browser";
import { type ConnectionBridge, createClient } from "./client.ts";
import { listenForHostPort } from "./port.ts";
import { HostService } from "./service.ts";

export type { ConnectionBridge, ConnectionState, DisconnectReason, HostStatus } from "./client.ts";
export type { HostService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    host: HostService;
  }
}

/** The runtime object the renderer entry hands over when it mounts this plugin. */
export interface ConnectionLink {
  /** Sent to the Host as `client.version` in the handshake. */
  readonly appVersion: string;
  /** `window.sokami.host`. */
  readonly bridge: ConnectionBridge;
}

export const name = "connection";

/** Connects and shakes hands; provides the service once that succeeded, and throws when it fails. */
export async function apply(ctx: Context, link: ConnectionLink): Promise<void> {
  const logger = ctx.logger;
  const client = createClient({
    appVersion: link.appVersion,
    bridge: link.bridge,
    onTransport: (listener) =>
      listenForHostPort(window, (port) => {
        const transport = portTransport(port);
        if (!listener(transport)) {
          // The Host exited between connect() and the arrival of this port.
          transport.close();
          logger.debug("unexpected host port");
        }
      }),
    createConnection,
    logger,
  });
  // One cleanup for the three resources: both listeners first, then the connection, waiting for it to end.
  ctx.effect(() => () => client.dispose());
  await client.ready;
  new HostService(ctx, client);
}
