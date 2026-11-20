// The startup flow's verdict: which row of the startup failure table applies, as a pure function of what the entry knows.

import { redact } from "@sokami/contracts";
import type { HostStatus } from "@sokami/desktop-connection";
import type { AssemblyResult } from "@sokami/profile-desktop";
import { codeKey, type StringKey } from "./strings.ts";

/** How long the entry waits for assembly to have a result. */
export const STARTUP_TIMEOUT_MS = 30_000;

/** How long the startup view stays blank before its two lines appear. */
export const STARTUP_TEXT_DELAY_MS = 300;

/** The longest details text the main process accepts in a report. */
export const REPORT_DETAILS_LIMIT = 65_536;

/** The longest reason the main process accepts in a report. */
export const REPORT_REASON_LIMIT = 500;

const LOG_TAIL = 50;

/** One buffered log record of the page's Cordis context. */
export interface LogLine {
  level: "warn" | "error";
  name: string;
  msg: string;
}

/** The state of the `root` slot, with the entries `reportUndeclared()` returned when assembly finished. */
export interface RootReport {
  state: "empty" | "pending" | "mounted" | "failed";
  /** What the root component threw; only with `failed`. */
  error?: unknown;
  undeclared: readonly { slot: string; entry: string | null; plugin: string }[];
}

/** Everything the entry knows at one moment. Fields are `undefined` until the flow reaches them. */
export interface StartupInput {
  appVersion: string;
  /** The latest state of the Host process. */
  hostStatus: HostStatus | undefined;
  /** The text of a patch error the entry met itself: `profilePatch()` rejected, or `resolveProfile` threw. */
  patchError: string | undefined;
  assembly: AssemblyResult | undefined;
  /** Ids of the assembled entries, in order. */
  mounted: readonly string[];
  /** Whether the context has a `slots` service; only meaningful once assembly succeeded. */
  hasSlots: boolean;
  /** What `slots` says about the `root` slot; `undefined` until assembly succeeded with a `slots` service. */
  root: RootReport | undefined;
  /** Whether `ctx.host` exists, that is, the handshake has completed. */
  handshakeDone: boolean;
  timedOut: boolean;
  /** An exception of the entry's own flow that is none of the above. */
  entryError: unknown;
  /** The page's buffered warnings and errors, oldest first; empty before the context exists. */
  log: readonly LogLine[];
}

/** What the startup failure view shows. */
export interface StartupFailure {
  reason: { key: StringKey; params?: Record<string, string> };
  /** Raw text for developers and bug reports: redacted, not translated. */
  details: string;
  actions: readonly ("retry" | "openLogs")[];
  /**
   * Whether "retry" must first end the Host and start a new one: the Host runs but does not answer, so
   * reloading the page would only wait for the same process again.
   */
  restartHost: boolean;
}

const RETRY_AND_LOGS = ["retry", "openLogs"] as const;
const LOGS_ONLY = ["openLogs"] as const;

function property(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** The business code of an error: `code` of a `SokamiError`, `data.code` of an error answer from the Host. */
export function errorCode(error: unknown): string | undefined {
  const own = property(error, "code");
  if (typeof own === "string") return own;
  const remote = property(property(error, "data"), "code");
  return typeof remote === "string" ? remote : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stackOf(error: unknown): string {
  return error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
}

function describeStatus(status: HostStatus | undefined): string {
  if (status === undefined) return "unknown";
  return status.state === "exited" ? `exited (exit code: ${status.code ?? "none"})` : status.state;
}

function waitingLine(entry: { id: string; missing: readonly string[] }): string {
  return `waiting: ${entry.id} (missing: ${entry.missing.join(", ")})`;
}

type Verdict = Omit<StartupFailure, "details" | "restartHost"> & { lines: string[]; restartHost?: true };

function verdict(input: StartupInput): Verdict | undefined {
  const { hostStatus, assembly } = input;

  // 1. The Host process: its own report first, then an exit without one.
  if (hostStatus?.state === "exited") {
    const { failure, code } = hostStatus;
    if (failure?.kind === "profile") {
      return { reason: { key: "failure.profile" }, lines: [failure.message], actions: LOGS_ONLY };
    }
    if (failure?.kind === "assembly") {
      const failed = failure.failed ?? [];
      const waiting = failure.waiting ?? [];
      const first = failed[0];
      const known = codeKey(first?.code);
      return {
        reason:
          first === undefined
            ? { key: "failure.hostWaiting" }
            : known !== undefined
              ? { key: known }
              : { key: "failure.hostPlugin", params: { id: first.id, message: first.message } },
        lines: [
          failure.message,
          ...failed.map((entry) =>
            entry.code === undefined
              ? `failed: ${entry.id} ${entry.message}`
              : `failed: ${entry.id} [${entry.code}] ${entry.message}`,
          ),
          ...waiting.map(waitingLine),
          `exit code: ${code ?? "none"}`,
        ],
        actions: RETRY_AND_LOGS,
      };
    }
    // Once assembly has succeeded, an exit of the Host is no longer a startup failure.
    if (assembly?.ok !== true) {
      return {
        reason: { key: "failure.hostNotStarted" },
        lines: ["host exited before handshake", `exit code: ${code ?? "none"}`],
        actions: RETRY_AND_LOGS,
      };
    }
  }

  // 2. A patch error the entry met itself.
  if (input.patchError !== undefined) {
    return { reason: { key: "failure.profile" }, lines: [input.patchError], actions: LOGS_ONLY };
  }

  // 3. The result of assembly.
  if (assembly !== undefined && !assembly.ok) {
    const connection = assembly.failed.find((entry) => entry.id === "connection");
    if (connection !== undefined && errorCode(connection.error) === "protocol.version_mismatch") {
      const details = property(property(connection.error, "data"), "details");
      return {
        reason: { key: "failure.versionMismatch" },
        lines: [
          messageOf(connection.error),
          `host protocol version: ${String(property(details, "hostProtocolVersion") ?? "unknown")}`,
          `client protocol version: ${String(property(details, "clientProtocolVersion") ?? "unknown")}`,
        ],
        actions: RETRY_AND_LOGS,
      };
    }
    const first = assembly.failed[0];
    const known = first === undefined ? undefined : codeKey(errorCode(first.error));
    return {
      reason:
        first === undefined
          ? { key: "failure.desktopWaiting" }
          : known !== undefined
            ? { key: known }
            : { key: "failure.desktopPlugin", params: { id: first.id, message: messageOf(first.error) } },
      lines: [
        ...assembly.failed.map((entry) => `failed: ${entry.id} ${stackOf(entry.error)}`),
        ...assembly.waiting.map(waitingLine),
      ],
      actions: RETRY_AND_LOGS,
    };
  }
  if (assembly?.ok === true && !input.hasSlots) {
    return {
      reason: { key: "failure.rootEmpty" },
      lines: ["slots plugin is not loaded", `mounted: ${input.mounted.join(", ")}`],
      actions: LOGS_ONLY,
    };
  }
  const root = assembly?.ok === true ? input.root : undefined;
  if (root?.state === "empty") {
    return {
      reason: { key: "failure.rootEmpty" },
      lines: [
        "root slot has no entry",
        ...root.undeclared.map(
          ({ slot, entry, plugin }) => `undeclared: ${entry === null ? slot : `${slot} ${entry}`} (plugin: ${plugin})`,
        ),
        `mounted: ${input.mounted.join(", ")}`,
      ],
      actions: LOGS_ONLY,
    };
  }
  if (root?.state === "failed") {
    return { reason: { key: "failure.rootFailed" }, lines: [stackOf(root.error)], actions: RETRY_AND_LOGS };
  }

  // 4. The time limit: no result of assembly, or a root component that never committed.
  if (input.timedOut && (assembly === undefined || root?.state === "pending")) {
    return {
      reason: { key: input.handshakeDone ? "failure.desktopNoResult" : "failure.hostNoResponse" },
      lines: [
        assembly === undefined
          ? `no assembly result after ${STARTUP_TIMEOUT_MS} ms`
          : `root slot still pending after ${STARTUP_TIMEOUT_MS} ms`,
        `handshake: ${input.handshakeDone ? "done" : "pending"}`,
        `host status: ${describeStatus(hostStatus)}`,
      ],
      actions: RETRY_AND_LOGS,
      // With the handshake done the Host is fine and a reload is enough; without it the Host is what hangs.
      ...(input.handshakeDone ? {} : { restartHost: true as const }),
    };
  }

  // 5. The entry's own exception.
  if (input.entryError !== undefined) {
    return { reason: { key: "failure.entryError" }, lines: [stackOf(input.entryError)], actions: RETRY_AND_LOGS };
  }
  return undefined;
}

/**
 * Decides whether startup has failed and what the failure view shows. When several rows of the table apply, the
 * topmost wins: the Host's state, the entry's own patch error, the result of assembly, the time limit, the entry's
 * own exception. Returns `undefined` while there is nothing to show.
 */
export function decideStartup(input: StartupInput): StartupFailure | undefined {
  const found = verdict(input);
  if (found === undefined) return undefined;
  const lines = [...found.lines];
  if (input.log.length > 0) {
    lines.push("--- renderer log ---");
    for (const line of input.log.slice(-LOG_TAIL)) lines.push(`${line.level} ${line.name}: ${line.msg}`);
  }
  lines.push(`Sokami ${input.appVersion}`);
  return {
    reason: found.reason,
    details: String(redact(lines.join("\n"))),
    actions: found.actions,
    restartHost: found.restartHost === true,
  };
}

/** Cuts a report to what the main process accepts: the end of the details is kept, the start of the reason. */
export function toReport(reason: string, details: string): { reason: string; details: string } {
  return { reason: reason.slice(0, REPORT_REASON_LIMIT), details: details.slice(-REPORT_DETAILS_LIMIT) };
}
