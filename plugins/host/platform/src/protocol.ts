// The Host plugin's contract with the platform: messages on the platform connection, types and constants only.

/** Single active background item reported by the Host to the desktop shell (tray tooltip & close guard). */
export interface HostActivityItem {
  readonly kind: "turn" | "background_job" | "terminal" | "plugin_install";
  readonly label: string;
}

/** Aggregated background activity summary owned by Host `platform`. */
export interface HostActivitySummary {
  readonly runningTurns: number;
  readonly backgroundJobs: number;
  readonly runningTerminals: number;
  readonly pluginInstalls: number;
  readonly items: readonly HostActivityItem[];
}

export const EMPTY_HOST_ACTIVITY: HostActivitySummary = {
  runningTurns: 0,
  backgroundJobs: 0,
  runningTerminals: 0,
  pluginInstalls: 0,
  items: [],
};

export interface PlatformSelfIdentity {
  readonly pids: readonly number[];
  readonly hwnds: readonly string[];
}

/** The compiler can read the manifest's sources but cannot choose where to publish them. */
export interface PluginCompileRequest {
  readonly id: string;
  readonly directory: string;
  readonly hostEntry: string | null;
  readonly desktopEntry: string | null;
  readonly styles: readonly string[];
}

export interface PluginCompileOutput {
  readonly host?: { code: string; hash: string; warnings: readonly string[] };
  readonly desktop?: { factoryCode: string; cssCode: string; hash: string; warnings: readonly string[] };
}

export type PluginCompileReply = { ok: true; output: PluginCompileOutput } | { ok: false; error: string };

/** Requests the Host sends to the platform. */
export interface PlatformRequests {
  "platform/plugin/compile": { params: PluginCompileRequest; result: PluginCompileReply };
  "platform/credential/encrypt": { params: { plaintext: string }; result: { ciphertext: string } };
  "platform/credential/decrypt": { params: { ciphertext: string }; result: { plaintext: string; reencrypt: boolean } };
  "platform/browser/call": { params: { action: string; params: Record<string, unknown> }; result: unknown };
  "platform/windows/selfIdentity": { params: Record<string, never>; result: PlatformSelfIdentity };
}

/** Requests the platform sends to the Host. */
export interface HostRequests {
  "host/shutdown": { params: Record<string, never>; result: Record<string, never> };
  "host/activity": { params: Record<string, never>; result: HostActivitySummary };
}

/** Why external plugins were disabled for the current run. */
export type SafeModeReason = "cli" | "manual" | "crash_guard";

/** Notifications the Host sends to the platform. */
export interface PlatformNotifications {
  "host/startFailed": StartFailure;
  "host/bootStable": Record<string, never>;
  "host/activityChanged": HostActivitySummary;
}

/** Notifications the platform sends to the Host. */
export interface HostNotifications {
  "platform/browser/event": { event: string; payload: unknown };
}

/** Why the Host did not start: the user patch is invalid, or assembly ended in failure. */
export interface StartFailure {
  kind: "profile" | "assembly";
  /** One English sentence summarising the failure. */
  message: string;
  /** `profile` only: where the patch is wrong, e.g. `host.sessions.config.autoTitle`. */
  path?: string;
  /** `assembly` only: the plugins that failed to start; `code` is the `code` of a `SokamiError`. */
  failed?: { id: string; code?: string; message: string }[];
  /** `assembly` only: the plugins still waiting, with the services each one lacks. */
  waiting?: { id: string; missing: string[] }[];
}

/** `code` values of the `SokamiError` thrown by `ctx.platform`. */
export const PlatformErrorCode = {
  encryptionUnavailable: "platform.encryption_unavailable",
  decryptFailed: "platform.decrypt_failed",
  unavailable: "platform.unavailable",
  browserUnavailable: "platform.browser_unavailable",
  browserBlocked: "platform.browser_blocked",
  browserNotFound: "platform.browser_not_found",
  browserTimeout: "platform.browser_timeout",
  browserFailed: "platform.browser_failed",
} as const;
export type PlatformErrorCode = (typeof PlatformErrorCode)[keyof typeof PlatformErrorCode];
