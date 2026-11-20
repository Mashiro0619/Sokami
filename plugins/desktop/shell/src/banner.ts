// What the connection banner shows for each connection snapshot and restart state.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { ShellMessageKey } from "./locales/zh-CN.ts";
import type { RestartState } from "./view-store.ts";

/** One row of the banner's table. */
export interface Banner {
  /** `error`: something is broken. `progress`: the connection is being made again. */
  readonly tone: "error" | "progress";
  readonly title: ShellMessageKey;
  readonly body: ShellMessageKey | null;
  /** Raw text for the details, as it came. */
  readonly detail: string | null;
  /** The Host's exit code, shown as a line of the details. */
  readonly exitCode: number | null;
  readonly action: "restart" | "reload" | null;
  /** The restart was asked for and has not settled: the button is disabled. */
  readonly busy: boolean;
}

/** Returns what to show, or `null` while connected. */
export function bannerOf(
  connection: ConnectionState,
  restart: RestartState,
  restartError: string | null,
): Banner | null {
  if (connection.state === "connected") return null;
  if (connection.state === "reconnecting") {
    return {
      tone: "progress",
      title: "shell.connection.reconnecting",
      body: null,
      detail: null,
      exitCode: null,
      action: null,
      busy: false,
    };
  }
  const { reason } = connection;
  if (reason.kind === "connection_closed") {
    return {
      tone: "error",
      title: "shell.connection.closedTitle",
      body: "shell.connection.closedBody",
      detail: null,
      exitCode: null,
      action: "reload",
      busy: false,
    };
  }
  if (reason.kind === "handshake_failed") {
    return {
      tone: "error",
      title: "shell.connection.handshakeFailedTitle",
      body: "shell.connection.handshakeFailedBody",
      detail: reason.code === undefined ? reason.message : `${reason.code}\n${reason.message}`,
      exitCode: null,
      action: "reload",
      busy: false,
    };
  }
  if (restart === "failed") {
    return {
      tone: "error",
      title: "shell.connection.restartFailedTitle",
      body: "shell.connection.restartFailedBody",
      detail: restartError,
      exitCode: null,
      action: "restart",
      busy: false,
    };
  }
  const started = reason.failure === undefined;
  return {
    tone: "error",
    title: started ? "shell.connection.hostExitedTitle" : "shell.connection.startFailedTitle",
    body: started ? "shell.connection.hostExitedBody" : "shell.connection.startFailedBody",
    detail: reason.failure?.message ?? null,
    exitCode: reason.code,
    action: "restart",
    busy: restart === "pending",
  };
}
