// Minimal structural typings for `ws` (8.23.0) so `@sokami/host-remote` does not require `@types/ws`.

declare module "ws" {
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";
  import type { WebSocketServerLike } from "@sokami/rpc/node";

  export interface WebSocketServerOptions {
    readonly noServer?: boolean;
    readonly maxPayload?: number;
    readonly perMessageDeflate?: boolean;
    readonly clientTracking?: boolean;
    readonly handleProtocols?: (protocols: Set<string>, request: IncomingMessage) => string | false;
  }

  export class WebSocketServer {
    constructor(options?: WebSocketServerOptions);
    handleUpgrade(
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (client: WebSocketServerLike, request: IncomingMessage) => void,
    ): void;
    close(callback?: (err?: Error) => void): void;
  }
}
