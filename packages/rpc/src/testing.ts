// Test-only entry: a connected pair of in-process transports that behaves like real ports.

import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { Transport } from "./index.ts";
import { type PortLike, portTransport } from "./node.ts";

/**
 * Returns two transports connected to each other: messages are structured-cloned, delivered
 * asynchronously and in order, and closing one end closes the other. Close both connections at the
 * end of a test, otherwise the open ports keep the process alive.
 */
export function memoryTransportPair(): [Transport, Transport] {
  const [port1, port2] = memoryPortPair();
  return [portTransport(port1), portTransport(port2)];
}

/**
 * Returns the two connected ports themselves, for code under test that creates its own channel and
 * wraps the ports. Neither port is started.
 */
export function memoryPortPair(): [PortLike, PortLike] {
  const { port1, port2 } = new MessageChannel();
  return [adapt(port1), adapt(port2)];
}

// worker_threads ports deliver the bare value; MessagePortMain and PortLike deliver `{ data }`.
function adapt(port: MessagePort): PortLike {
  const wrappers = new Map<(event: { data: unknown }) => void, (data: unknown) => void>();
  return {
    on(event: "message" | "close", listener: ((event: { data: unknown }) => void) | (() => void)) {
      if (event === "close") {
        port.on("close", listener as () => void);
        return;
      }
      const wrapper = (data: unknown): void => listener({ data });
      wrappers.set(listener, wrapper);
      port.on("message", wrapper);
    },
    off(_event, listener) {
      const wrapper = wrappers.get(listener);
      if (wrapper !== undefined) {
        wrappers.delete(listener);
        port.off("message", wrapper);
      }
    },
    postMessage: (message) => port.postMessage(message),
    start: () => port.start(),
    close: () => port.close(),
  };
}
