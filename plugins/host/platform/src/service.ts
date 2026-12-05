// PlatformService: directory paths and credential encryption, carried out by the platform over its connection.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError, SokamiError } from "@sokami/contracts";
import { type Connection, isRpcError, RPC_CODE } from "@sokami/rpc";
import { PlatformErrorCode, type PlatformRequests, type SafeModeReason } from "./protocol.ts";

/** How long a request to the platform may take. A protocol constant, not configuration. */
export const PLATFORM_REQUEST_TIMEOUT_MS = 10_000;

/** Absolute paths of the application data root and its directories. */
export interface PlatformPaths {
  readonly root: string;
  readonly data: string;
  readonly credentials: string;
  readonly logs: string;
  readonly plugins: string;
  /** Optional directory containing official bundled external plugins (e.g. `extensions/`). */
  readonly bundledExtensions?: string;
}

/** What the service needs from `apply`. */
export interface PlatformState {
  readonly appVersion: string;
  readonly paths: PlatformPaths;
  readonly disablePlugins: boolean;
  readonly safeModeReason?: SafeModeReason;
  readonly connection: Connection;
  /** The plugin's own logger: service methods run with the caller's context. */
  readonly logger: Context["logger"];
}

const PASSED_THROUGH: ReadonlySet<string> = new Set([
  PlatformErrorCode.encryptionUnavailable,
  PlatformErrorCode.decryptFailed,
]);

/** `ctx.platform`. */
export class PlatformService extends Service {
  private readonly state: PlatformState;
  private bootStableSent = false;

  /** The application version string of this Host build. */
  readonly appVersion: string;
  /** True when external plugins must stay unloaded for this run (safe mode). */
  readonly disablePlugins: boolean;
  /** Why safe mode is active, when `disablePlugins` is true. */
  readonly safeModeReason: SafeModeReason | undefined;

  constructor(ctx: Context, state: PlatformState) {
    super(ctx, "platform");
    this.state = state;
    this.appVersion = state.appVersion;
    this.disablePlugins = state.disablePlugins;
    this.safeModeReason = state.safeModeReason;
  }

  /** The application directories. Their owners create them on first use. */
  paths(): PlatformPaths {
    return this.state.paths;
  }

  /** Notifies the platform once that startup (including external plugin boot) finished without crashing. */
  notifyBootStable(): void {
    if (this.bootStableSent) return;
    this.bootStableSent = true;
    this.state.connection.notify("host/bootStable", {});
  }

  /** Asks the platform to encrypt `plaintext`; resolves to base64 ciphertext. */
  async encrypt(plaintext: string): Promise<string> {
    const result = await this.request("platform/credential/encrypt", { plaintext });
    return result.ciphertext;
  }

  /** Asks the platform to decrypt base64 `ciphertext`. `reencrypt` means the platform's key has changed. */
  decrypt(ciphertext: string): Promise<{ plaintext: string; reencrypt: boolean }> {
    return this.request("platform/credential/decrypt", { ciphertext });
  }

  private async request<M extends keyof PlatformRequests>(
    method: M,
    params: PlatformRequests[M]["params"],
  ): Promise<PlatformRequests[M]["result"]> {
    const { connection, logger } = this.state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SokamiError(PlatformErrorCode.unavailable, "platform did not respond in time"));
      }, PLATFORM_REQUEST_TIMEOUT_MS);
    });
    try {
      // Both ends are built together, so the result is trusted like any typed call.
      return (await Promise.race([connection.request(method, params), timeout])) as PlatformRequests[M]["result"];
    } catch (error) {
      const failure = toPlatformError(error);
      // Neither plaintext nor ciphertext may reach the log: only the method and the code.
      const fields = { method, code: failure.code };
      if (isRpcError(error) && error.code === RPC_CODE.invalidParams) {
        logger.error("platform rejected request params", fields);
      } else {
        logger.warn("platform request failed", fields);
      }
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }
}

function toPlatformError(error: unknown): SokamiError {
  if (isSokamiError(error)) return error;
  const code = isRpcError(error) && error.code === RPC_CODE.application ? error.data?.code : undefined;
  if (code !== undefined && PASSED_THROUGH.has(code)) {
    return new SokamiError(code, error instanceof Error ? error.message : code);
  }
  return new SokamiError(PlatformErrorCode.unavailable, "platform is unavailable", { cause: error });
}
