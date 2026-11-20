// Receives the GUI connection's port, which the preload forwards to the page as a window message.

/** The message the preload posts together with the port. */
const HOST_PORT_MESSAGE = "sokami:host-port";

/** Calls `onPort` for every port the preload forwards to `target`. Returns the function that stops listening. */
export function listenForHostPort(target: Window, onPort: (port: MessagePort) => void): () => void {
  const listener = (event: MessageEvent): void => {
    if (event.origin !== target.location.origin) return;
    if (event.source !== target) return;
    if (event.data !== HOST_PORT_MESSAGE) return;
    const [port] = event.ports;
    if (port === undefined || event.ports.length !== 1) return;
    onPort(port);
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}
