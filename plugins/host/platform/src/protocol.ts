// The Host plugin's contract with the platform: messages on the platform connection, types and constants only.

/** Requests the Host sends to the platform. */
export interface PlatformRequests {
  "platform/credential/encrypt": { params: { plaintext: string }; result: { ciphertext: string } };
  "platform/credential/decrypt": { params: { ciphertext: string }; result: { plaintext: string; reencrypt: boolean } };
}

/** Requests the platform sends to the Host. */
export interface HostRequests {
  "host/shutdown": { params: Record<string, never>; result: Record<string, never> };
}

/** Why external plugins were disabled for the current run. */
export type SafeModeReason = "cli" | "manual" | "crash_guard";

/** Notifications the Host sends to the platform. */
export interface PlatformNotifications {
  "host/startFailed": StartFailure;
  "host/bootStable": Record<string, never>;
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
} as const;
export type PlatformErrorCode = (typeof PlatformErrorCode)[keyof typeof PlatformErrorCode];
