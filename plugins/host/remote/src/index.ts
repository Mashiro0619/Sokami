// Host plugin `remote`: default-disabled remote WebSocket/WSS JSON-RPC server + static Web UI server.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type RemoteDeviceId, SokamiError } from "@sokami/contracts";
import type {} from "@sokami/host-platform";
import type { RpcCall } from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { RemoteErrorCode, RemoteLimits, RemoteSettingsKey } from "./protocol.ts";
import { isValidBindHost, normalizeAllowedOrigin } from "./security.ts";
import { RemoteService } from "./service.ts";
import { createRemoteDeviceStore } from "./store.ts";

export type { RemoteService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    remote: RemoteService;
  }
}

const allowedOriginSchema = z
  .string()
  .refine((v) => normalizeAllowedOrigin(v) !== null, "must be a valid http(s) origin without path, query, or wildcard");

const bindHostSchema = z
  .string()
  .min(1)
  .max(253)
  .refine((v) => isValidBindHost(v), "must be a valid IPv4, IPv6, or hostname");

const tlsPathSchema = z
  .string()
  .max(1024)
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "must not contain null or newline characters");

const remoteOverridesSchema = z.strictObject({
  enabled: z.boolean().exactOptional(),
  host: bindHostSchema.exactOptional(),
  port: z.number().int().min(0).max(65_535).exactOptional(),
  serveWeb: z.boolean().exactOptional(),
  tlsCertPath: tlsPathSchema.exactOptional(),
  tlsKeyPath: tlsPathSchema.exactOptional(),
  allowedOrigins: z.array(allowedOriginSchema).max(RemoteLimits.maxAllowedOrigins).exactOptional(),
});

export const name = "remote";
export const inject = ["platform", "storage", "settings", "rpc"] as const;
export const Config = z.strictObject({
  /** Optional heartbeat interval override in ms (`0` disables; intended for tests). */
  heartbeatMs: z.number().int().min(0).max(600_000).optional(),
  /** Allow setting `remote.port` to `0` for OS-assigned ephemeral ports (intended for tests). */
  allowEphemeralPort: z.boolean().optional(),
  /**
   * In-memory startup overrides (e.g. headless daemon CLI flags) applied BEFORE the initial bind so there is
   * never a transient plaintext HTTP window and shared SQLite settings are not silently overwritten.
   */
  overrides: remoteOverridesSchema.optional(),
});

const emptyParams = z.strictObject({});
const deviceIdSchema = z
  .string()
  .refine((v): v is RemoteDeviceId => isId("rdv", v), "must be a valid remote device id (rdv_...)");

function assertLocalCaller(call: RpcCall, action: string): void {
  if (call.origin === "remote") {
    throw new SokamiError(
      RemoteErrorCode.forbidden,
      `${action} is only permitted from local desktop or daemon sessions`,
    );
  }
}

export function apply(ctx: Context, config: z.output<typeof Config> = {}): void {
  const { platform, storage, settings, rpc } = ctx;
  storage.migrate("remote", [initial]);

  const minPort = config.allowEphemeralPort === true ? 0 : 1;
  const portSchema = z.number().int().min(minPort).max(65_535);
  const originsSchema = z.array(allowedOriginSchema).max(RemoteLimits.maxAllowedOrigins);

  settings.declare(RemoteSettingsKey.enabled, {
    schema: z.boolean(),
    default: false,
  });
  settings.declare(RemoteSettingsKey.host, {
    schema: bindHostSchema,
    default: "127.0.0.1",
  });
  settings.declare(RemoteSettingsKey.port, {
    schema: portSchema,
    default: RemoteLimits.defaultPort,
  });
  settings.declare(RemoteSettingsKey.serveWeb, {
    schema: z.boolean(),
    default: true,
  });
  settings.declare(RemoteSettingsKey.tlsCertPath, {
    schema: tlsPathSchema,
    default: "",
  });
  settings.declare(RemoteSettingsKey.tlsKeyPath, {
    schema: tlsPathSchema,
    default: "",
  });
  settings.declare(RemoteSettingsKey.allowedOrigins, {
    schema: originsSchema,
    default: [],
  });

  if (config.overrides?.port === 0 && config.allowEphemeralPort !== true) {
    throw new SokamiError(RemoteErrorCode.invalidConfig, "remote port 0 requires allowEphemeralPort");
  }

  const store = createRemoteDeviceStore(storage);
  const service = new RemoteService(ctx, {
    platform,
    settings,
    rpc,
    store,
    logger: ctx.logger,
    ...(config.heartbeatMs !== undefined ? { heartbeatMs: config.heartbeatMs } : {}),
    ...(config.overrides !== undefined ? { overrides: config.overrides } : {}),
  });

  let batchDepth = 0;

  rpc.method("remote/status", {
    params: emptyParams,
    allowRemote: true,
    handler: (_params, call) => ({ status: service.getStatus(call.origin === "remote") }),
  });

  rpc.method("remote/ping", {
    params: emptyParams,
    allowRemote: true,
    handler: () => ({ now: Date.now() }),
  });

  rpc.method("remote/updateConfig", {
    params: z.strictObject({
      enabled: z.boolean().exactOptional(),
      host: bindHostSchema.exactOptional(),
      port: portSchema.exactOptional(),
      serveWeb: z.boolean().exactOptional(),
      tlsCertPath: tlsPathSchema.exactOptional(),
      tlsKeyPath: tlsPathSchema.exactOptional(),
      allowedOrigins: originsSchema.exactOptional(),
    }),
    handler: async (patch, call) => {
      assertLocalCaller(call, "Updating remote server configuration");
      const effective = service.getEffectiveConfig();
      const touchedKeys = Object.keys(patch) as Array<keyof typeof patch>;
      if (touchedKeys.length === 0) {
        await service.scheduleReconcile();
        return { status: service.getStatus(false) };
      }
      // Validate TLS pairing against the resulting effective values before writing anything.
      const nextCert = (patch.tlsCertPath ?? effective.tlsCertPath).trim();
      const nextKey = (patch.tlsKeyPath ?? effective.tlsKeyPath).trim();
      if (nextCert.length > 0 !== nextKey.length > 0) {
        throw new SokamiError(
          RemoteErrorCode.tlsInvalid,
          "Both remote.tlsCertPath and remote.tlsKeyPath must be configured together",
        );
      }

      const prev = {
        enabled: settings.get(RemoteSettingsKey.enabled),
        host: settings.get(RemoteSettingsKey.host),
        port: settings.get(RemoteSettingsKey.port),
        serveWeb: settings.get(RemoteSettingsKey.serveWeb),
        tlsCertPath: settings.get(RemoteSettingsKey.tlsCertPath),
        tlsKeyPath: settings.get(RemoteSettingsKey.tlsKeyPath),
        allowedOrigins: settings.get(RemoteSettingsKey.allowedOrigins),
      };

      // Suppress per-key reconcile triggers during batch write so there is NEVER a transient plaintext window!
      batchDepth += 1;
      try {
        if (patch.tlsCertPath !== undefined) settings.set(RemoteSettingsKey.tlsCertPath, nextCert);
        if (patch.tlsKeyPath !== undefined) settings.set(RemoteSettingsKey.tlsKeyPath, nextKey);
        if (patch.host !== undefined) settings.set(RemoteSettingsKey.host, patch.host.trim());
        if (patch.port !== undefined) settings.set(RemoteSettingsKey.port, patch.port);
        if (patch.serveWeb !== undefined) settings.set(RemoteSettingsKey.serveWeb, patch.serveWeb);
        if (patch.allowedOrigins !== undefined) {
          const normalized = patch.allowedOrigins
            .map((o) => normalizeAllowedOrigin(o))
            .filter((o): o is string => o !== null);
          settings.set(RemoteSettingsKey.allowedOrigins, normalized);
        }
        if (patch.enabled !== undefined) settings.set(RemoteSettingsKey.enabled, patch.enabled);
      } catch (error) {
        // Best-effort rollback on unexpected storage error.
        try {
          settings.set(RemoteSettingsKey.tlsCertPath, prev.tlsCertPath);
          settings.set(RemoteSettingsKey.tlsKeyPath, prev.tlsKeyPath);
          settings.set(RemoteSettingsKey.host, prev.host);
          settings.set(RemoteSettingsKey.port, prev.port);
          settings.set(RemoteSettingsKey.serveWeb, prev.serveWeb);
          settings.set(RemoteSettingsKey.allowedOrigins, [...prev.allowedOrigins]);
          settings.set(RemoteSettingsKey.enabled, prev.enabled);
        } catch {
          // Leave primary error intact.
        }
        throw error;
      } finally {
        batchDepth -= 1;
      }

      service.clearOverrides(touchedKeys);
      await service.scheduleReconcile();
      return { status: service.getStatus(false) };
    },
  });

  rpc.method("remote/createPairingCode", {
    params: z.strictObject({
      ttlSeconds: z
        .number()
        .int()
        .min(RemoteLimits.pairingMinTtlSeconds)
        .max(RemoteLimits.pairingMaxTtlSeconds)
        .exactOptional(),
    }),
    handler: ({ ttlSeconds }, call) => {
      assertLocalCaller(call, "Creating pairing codes");
      return service.createPairingCode(ttlSeconds);
    },
  });

  rpc.method("remote/cancelPairingCode", {
    params: emptyParams,
    handler: (_params, call) => {
      assertLocalCaller(call, "Cancelling pairing codes");
      service.cancelPairingCode();
      return {};
    },
  });

  rpc.method("remote/listDevices", {
    params: z.strictObject({
      includeRevoked: z.boolean().exactOptional(),
    }),
    handler: ({ includeRevoked }, call) => {
      assertLocalCaller(call, "Listing paired devices");
      return { devices: service.listDevices(includeRevoked === true) };
    },
  });

  rpc.method("remote/revokeDevice", {
    params: z.strictObject({
      deviceId: deviceIdSchema,
    }),
    handler: ({ deviceId }, call) => {
      assertLocalCaller(call, "Revoking devices");
      return service.revokeDevice(deviceId);
    },
  });

  rpc.method("remote/revokeAll", {
    params: emptyParams,
    handler: (_params, call) => {
      assertLocalCaller(call, "Revoking all devices");
      return service.revokeAll();
    },
  });

  const triggerReconcile = (): void => {
    if (batchDepth > 0) return;
    void service.scheduleReconcile().catch(() => {});
  };
  settings.watch(RemoteSettingsKey.enabled, triggerReconcile);
  settings.watch(RemoteSettingsKey.host, triggerReconcile);
  settings.watch(RemoteSettingsKey.port, triggerReconcile);
  settings.watch(RemoteSettingsKey.serveWeb, triggerReconcile);
  settings.watch(RemoteSettingsKey.tlsCertPath, triggerReconcile);
  settings.watch(RemoteSettingsKey.tlsKeyPath, triggerReconcile);
  settings.watch(RemoteSettingsKey.allowedOrigins, triggerReconcile);

  ctx.effect(() => {
    void service.scheduleReconcile().catch(() => {});
    return () => service.shutdown();
  });
}
