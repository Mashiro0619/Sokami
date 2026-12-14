// The platform end of the platform connection: encrypts and decrypts credentials, receives host/startFailed
// and asks the Host to shut down.

import type {
  HostActivitySummary,
  PlatformErrorCode,
  PlatformRequests,
  StartFailure,
} from "@sokami/host-platform/protocol";
import { type Connection, isDisconnectedError, isRpcError, RPC_CODE, RpcError, type Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { z } from "zod";
import type { MainLog } from "./log.ts";

const activitySummarySchema: z.ZodType<HostActivitySummary> = z.strictObject({
  runningTurns: z.number().int().min(0),
  backgroundJobs: z.number().int().min(0),
  runningTerminals: z.number().int().min(0),
  pluginInstalls: z.number().int().min(0),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(["turn", "background_job", "terminal", "plugin_install"]),
        label: z.string().max(200),
      }),
    )
    .max(20),
});

const startFailureSchema: z.ZodType<StartFailure> = z.strictObject({
  kind: z.enum(["profile", "assembly"]),
  message: z.string(),
  path: z.string().exactOptional(),
  failed: z
    .array(z.strictObject({ id: z.string(), code: z.string().exactOptional(), message: z.string() }))
    .exactOptional(),
  waiting: z.array(z.strictObject({ id: z.string(), missing: z.array(z.string()) })).exactOptional(),
});

/** The part of Electron's `safeStorage` the platform end uses. */
export interface CredentialCrypto {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plaintext: string): Promise<Uint8Array>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/** The longest plaintext of one credential, in characters. */
export const MAX_PLAINTEXT_LENGTH = 65536;

/** The longest base64 ciphertext, in characters. */
export const MAX_CIPHERTEXT_LENGTH = 1048576;

type Params<M extends keyof PlatformRequests> = PlatformRequests[M]["params"];
type Result<M extends keyof PlatformRequests> = PlatformRequests[M]["result"];

const encryptSchema: z.ZodType<Params<"platform/credential/encrypt">> = z.strictObject({
  plaintext: z.string().min(1).max(MAX_PLAINTEXT_LENGTH),
});

const decryptSchema: z.ZodType<Params<"platform/credential/decrypt">> = z.strictObject({
  ciphertext: z.base64().min(1).max(MAX_CIPHERTEXT_LENGTH),
});

const browserCallSchema = z.strictObject({
  action: z.string().min(1).max(64),
  params: z.record(z.string(), z.unknown()),
});

function failure(code: PlatformErrorCode, message: string): RpcError {
  return new RpcError(RPC_CODE.application, message, { code });
}

function invalidParams(): RpcError {
  return new RpcError(RPC_CODE.invalidParams, "Invalid params");
}

/** The main process's handle on one Host's platform connection. */
export interface PlatformEnd {
  /** Sends `host/shutdown` and settles when the Host answered or the connection ended; never rejects. */
  requestShutdown(): Promise<void>;
  /** Pushes a `platform/browser/event` notification to the Host. */
  notifyBrowserEvent(event: string, payload: unknown): void;
  close(): void;
}

export interface PlatformEndOptions {
  log: MainLog;
  /** Electron's `safeStorage`; tests pass a fake. */
  crypto: CredentialCrypto;
  /** One private compiler per request. */
  compilePlugin?(params: unknown, signal?: AbortSignal): Promise<Result<"platform/plugin/compile">>;
  onBrowserCall?(action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Optional handler returning Sokami's own PIDs and top-level window HWNDs for anti-self-click. */
  onSelfIdentity?(): { readonly pids: readonly number[]; readonly hwnds: readonly string[] };
  /** Called at most once per Host; `undefined` when the report did not have the expected shape. */
  onStartFailed(failure: StartFailure | undefined): void;
  /** Called at most once per Host when `host/bootStable` arrives after external plugin boot finishes. */
  onBootStable?(): void;
  /** Called whenever the Host emits `host/activityChanged`. */
  onActivityChanged?(summary: HostActivitySummary): void;
}

/** Opens the connection on the port the main process kept. There is no handshake: both ends are one build. */
export function createPlatformEnd(transport: Transport, options: PlatformEndOptions): PlatformEnd {
  const { log, crypto, onStartFailed, onBootStable } = options;
  let reported = false;
  let stableReported = false;

  // Stateless: nothing is kept, and neither plaintext nor ciphertext reaches the log.
  async function encrypt(raw: unknown): Promise<Result<"platform/credential/encrypt">> {
    const parsed = encryptSchema.safeParse(raw);
    if (!parsed.success) throw invalidParams();
    try {
      if (await crypto.isAsyncEncryptionAvailable()) {
        const encrypted = await crypto.encryptStringAsync(parsed.data.plaintext);
        return { ciphertext: Buffer.from(encrypted).toString("base64") };
      }
    } catch {
      // Reported below: the error of a failed encryption carries nothing the Host could act on.
    }
    throw failure("platform.encryption_unavailable", "Encryption is not available");
  }

  async function decrypt(raw: unknown): Promise<Result<"platform/credential/decrypt">> {
    const parsed = decryptSchema.safeParse(raw);
    if (!parsed.success) throw invalidParams();
    let available: boolean;
    try {
      available = await crypto.isAsyncEncryptionAvailable();
    } catch {
      available = false;
    }
    if (!available) throw failure("platform.encryption_unavailable", "Encryption is not available");
    try {
      const { result, shouldReEncrypt } = await crypto.decryptStringAsync(
        Buffer.from(parsed.data.ciphertext, "base64"),
      );
      return { plaintext: result, reencrypt: shouldReEncrypt };
    } catch {
      throw failure("platform.decrypt_failed", "The credential cannot be decrypted");
    }
  }

  async function browserCall(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    if (options.onBrowserCall === undefined) {
      throw failure("platform.browser_unavailable", "Built-in browser is not available");
    }
    const parsed = browserCallSchema.safeParse(raw);
    if (!parsed.success) throw invalidParams();
    try {
      return await options.onBrowserCall(parsed.data.action, parsed.data.params, signal);
    } catch (error) {
      if (isRpcError(error)) throw error;
      const errCode = (error as { code?: unknown } | null)?.code;
      const validCode: PlatformErrorCode =
        errCode === "platform.browser_unavailable" ||
        errCode === "platform.browser_blocked" ||
        errCode === "platform.browser_not_found" ||
        errCode === "platform.browser_timeout" ||
        errCode === "platform.browser_failed"
          ? errCode
          : "platform.browser_failed";
      throw failure(validCode, error instanceof Error ? error.message : String(error));
    }
  }

  async function handle(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (method === "platform/plugin/compile" && options.compilePlugin) return options.compilePlugin(params, signal);
    const run =
      method === "platform/credential/encrypt"
        ? () => encrypt(params)
        : method === "platform/credential/decrypt"
          ? () => decrypt(params)
          : method === "platform/browser/call"
            ? () => browserCall(params, signal)
            : method === "platform/windows/selfIdentity"
              ? () => Promise.resolve(options.onSelfIdentity?.() ?? { pids: [process.pid], hwnds: [] })
              : undefined;
    if (run === undefined) throw new RpcError(RPC_CODE.methodNotFound, "Method not found");
    try {
      return await run();
    } catch (error) {
      const code = isRpcError(error) ? (error.data?.code ?? "invalid_params") : "internal";
      log.warn("host", "platform request failed", { method, code });
      throw error;
    }
  }

  const connection: Connection = createConnection(transport, {
    onRequest: (method, params, signal) => handle(method, params, signal),
    onNotification(method, params) {
      if (method === "host/activityChanged") {
        const parsed = activitySummarySchema.safeParse(params);
        if (parsed.success) options.onActivityChanged?.(parsed.data);
        else log.warn("host", "invalid host/activityChanged payload", { issues: parsed.error.issues.length });
        return;
      }
      if (method === "host/bootStable") {
        if (!stableReported) {
          stableReported = true;
          onBootStable?.();
        }
        return;
      }
      if (method !== "host/startFailed" || reported) return;
      reported = true;
      const parsed = startFailureSchema.safeParse(params);
      if (parsed.success) {
        onStartFailed(parsed.data);
        return;
      }
      log.error("host", "host start failure report invalid", {
        issues: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
      });
      onStartFailed(undefined);
    },
  });
  return {
    requestShutdown: () =>
      connection.request("host/shutdown", {}).then(
        () => {},
        (error: unknown) => {
          if (isDisconnectedError(error)) log.warn("host", "host connection closed before shutdown acknowledgement");
          else log.error("host", "host shutdown failed", { error });
        },
      ),
    notifyBrowserEvent(event, payload) {
      try {
        connection.notify("platform/browser/event", { event, payload });
      } catch {
        // Ignore when connection is already closing.
      }
    },
    close: () => connection.close(),
  };
}
