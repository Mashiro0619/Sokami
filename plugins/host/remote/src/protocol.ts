// Contract of `@sokami/host-remote`: remote WebSocket/WSS RPC server, device pairing, revocation, and Web UI serving.
// Pure types and constants only — browser-safe for Desktop/Web `import type`.

import type { RemoteDeviceId } from "@sokami/contracts";

/** One paired remote device record. Never carries the plaintext token or token hash. */
export interface RemoteDevice {
  readonly id: RemoteDeviceId;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  readonly lastIp: string | null;
  readonly activeConnections: number;
  readonly revokedAt: number | null;
}

/** One classified listening URL displayed to the user for remote pairing or browser access. */
export interface RemoteAccessUrl {
  readonly url: string;
  readonly wsUrl: string;
  readonly kind: "loopback" | "tailscale" | "lan" | "custom";
}

/** Metadata of a currently active single-use pairing code (never exposes the full secret code again). */
export interface ActivePairingCodeInfo {
  readonly expiresAt: number;
  /** Masked prefix hint for correlation (e.g. `"AB••-••••"`). */
  readonly hint: string;
}

/** Live snapshot of the remote Host server state. */
export interface RemoteStatus {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly tls: boolean;
  readonly host: string;
  /** Actual bound port (`0` when not listening). */
  readonly port: number;
  /** Configured port setting. */
  readonly configuredPort: number;
  readonly serveWeb: boolean;
  readonly webAvailable: boolean;
  readonly urls: readonly string[];
  readonly endpoints: readonly RemoteAccessUrl[];
  readonly activeConnections: number;
  readonly pairedDeviceCount: number;
  readonly nonLoopbackWithoutTls: boolean;
  readonly lastError: string | null;
  readonly activePairingCode: ActivePairingCodeInfo | null;
}

/** Returned once when issuing a single-use pairing code. */
export interface RemotePairingCodeResult {
  readonly code: string;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly urls: readonly string[];
}

/** WebSocket subprotocol name negotiated on `/ws`. */
export const REMOTE_WS_PROTOCOL = "sokami-rpc";
/** Custom WebSocket close code sent when a device's bearer token is revoked. */
export const REMOTE_WS_CLOSE_REVOKED = 4001;

/** Setting keys owned by `@sokami/host-remote`. */
export const RemoteSettingsKey = {
  enabled: "remote.enabled",
  host: "remote.host",
  port: "remote.port",
  serveWeb: "remote.serveWeb",
  tlsCertPath: "remote.tlsCertPath",
  tlsKeyPath: "remote.tlsKeyPath",
  allowedOrigins: "remote.allowedOrigins",
} as const;
export type RemoteSettingsKey = (typeof RemoteSettingsKey)[keyof typeof RemoteSettingsKey];

/** Partial atomic configuration update applied before a single server reconcile. */
export interface RemoteConfigPatch {
  readonly enabled?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly serveWeb?: boolean;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly allowedOrigins?: string[];
}

/** Error codes thrown by `@sokami/host-remote`. */
export const RemoteErrorCode = {
  notRunning: "remote.not_running",
  deviceNotFound: "remote.device_not_found",
  tlsInvalid: "remote.tls_invalid",
  bindFailed: "remote.bind_failed",
  invalidConfig: "remote.invalid_config",
  rateLimited: "remote.rate_limited",
  forbidden: "remote.forbidden",
} as const;
export type RemoteErrorCode = (typeof RemoteErrorCode)[keyof typeof RemoteErrorCode];

export const RemoteLimits = {
  defaultPort: 7420,
  deviceNameMaxLength: 80,
  pairingMinTtlSeconds: 60,
  pairingDefaultTtlSeconds: 300,
  pairingMaxTtlSeconds: 600,
  maxAllowedOrigins: 32,
  maxConnectionsGlobal: 32,
  maxConnectionsPerDevice: 8,
  wsTicketTtlSeconds: 30,
  wsTicketMaxPending: 256,
  tokenIdleTtlDays: 90,
} as const;

declare module "@sokami/contracts" {
  interface SettingValues {
    "remote.enabled": boolean;
    "remote.host": string;
    "remote.port": number;
    "remote.serveWeb": boolean;
    "remote.tlsCertPath": string;
    "remote.tlsKeyPath": string;
    "remote.allowedOrigins": string[];
  }

  interface Methods {
    "remote/status": {
      params: Record<string, never>;
      result: { readonly status: RemoteStatus };
    };
    "remote/updateConfig": {
      params: RemoteConfigPatch;
      result: { readonly status: RemoteStatus };
    };
    "remote/createPairingCode": {
      params: { readonly ttlSeconds?: number };
      result: RemotePairingCodeResult;
    };
    "remote/cancelPairingCode": {
      params: Record<string, never>;
      result: Record<string, never>;
    };
    "remote/listDevices": {
      params: { readonly includeRevoked?: boolean };
      result: { readonly devices: RemoteDevice[] };
    };
    "remote/revokeDevice": {
      params: { readonly deviceId: RemoteDeviceId };
      result: { readonly device: RemoteDevice; readonly disconnected: number };
    };
    "remote/revokeAll": {
      params: Record<string, never>;
      result: { readonly revokedCount: number; readonly disconnected: number };
    };
    "remote/ping": {
      params: Record<string, never>;
      result: { readonly now: number };
    };
  }

  interface Notifications {
    "remote/updated": {
      readonly status: RemoteStatus;
    };
  }
}
