// PlatformService: directory paths and credential encryption, carried out by the platform over its connection.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError, SokamiError } from "@sokami/contracts";
import { type Connection, isRpcError, RPC_CODE } from "@sokami/rpc";
import {
  type HostActivityItem,
  type HostActivitySummary,
  PlatformErrorCode,
  type PlatformRequests,
  type PlatformSelfIdentity,
  type SafeModeReason,
} from "./protocol.ts";
import { createHostScheduler, type HostScheduler } from "./scheduler.ts";

/** Provider registered by a Host plugin to report live background activity counts. */
export type HostActivityProvider = () => Partial<HostActivitySummary>;

/** How long a request to the platform may take. A protocol constant, not configuration. */
export const PLATFORM_REQUEST_TIMEOUT_MS = 10_000;
/** Default timeout for built-in browser automation calls (page navigation / DOM waits). */
export const PLATFORM_BROWSER_TIMEOUT_MS = 35_000;
/** Upper bound for built-in browser call timeout. */
export const PLATFORM_BROWSER_MAX_TIMEOUT_MS = 90_000;

/** Absolute paths of the application data root and its directories. */
export interface PlatformPaths {
  readonly root: string;
  readonly data: string;
  readonly credentials: string;
  readonly logs: string;
  readonly plugins: string;
  /** Optional directory containing official bundled external plugins (e.g. `extensions/`). */
  readonly bundledExtensions?: string;
  /** Optional directory containing the built lightweight Web UI (`apps/web/dist` or `resources/web`). */
  readonly webRoot?: string;
}

/** What the service needs from `apply`. */
export interface PlatformState {
  readonly appVersion: string;
  readonly paths: PlatformPaths;
  readonly disablePlugins: boolean;
  readonly safeModeReason?: SafeModeReason;
  readonly supportsBrowser?: boolean;
  readonly connection: Connection;
  /** The plugin's own logger: service methods run with the caller's context. */
  readonly logger: Context["logger"];
  /** Listeners notified when the platform emits `platform/browser/event`. */
  readonly browserEventListeners?: Set<{
    readonly listener: (event: string, payload: unknown) => void;
    readonly owner: string;
  }>;
  /** Registered background activity providers aggregated for `host/activity` and `host/activityChanged`. */
  readonly activityProviders?: Map<string, HostActivityProvider>;
  /** Shared getter/notifier populated by `apply`. */
  readonly collectActivity?: () => HostActivitySummary;
  readonly emitActivityChanged?: () => void;
  /** Cooperative cross-service foreground-priority scheduler shared across Host plugins. */
  readonly scheduler?: HostScheduler;
  /** Called during Host two-phase shutdown so platform marks shutdown expected and cancels background tasks. */
  readonly onPrepareShutdown?: () => void;
}

const PASSED_THROUGH: ReadonlySet<string> = new Set([
  PlatformErrorCode.encryptionUnavailable,
  PlatformErrorCode.decryptFailed,
  PlatformErrorCode.browserUnavailable,
  PlatformErrorCode.browserBlocked,
  PlatformErrorCode.browserNotFound,
  PlatformErrorCode.browserTimeout,
  PlatformErrorCode.browserFailed,
]);

/** `ctx.platform`. */
export class PlatformService extends Service {
  private readonly state: PlatformState;
  private bootStableSent = false;
  private readonly bootStableListeners = new Set<() => void>();

  /** The application version string of this Host build. */
  readonly appVersion: string;
  /** True when external plugins must stay unloaded for this run (safe mode). */
  readonly disablePlugins: boolean;
  /** Why safe mode is active, when `disablePlugins` is true. */
  readonly safeModeReason: SafeModeReason | undefined;
  /** True when the hosting platform exposes Electron's built-in isolated browser (`false` in headless daemon). */
  readonly supportsBrowser: boolean;
  /** Cooperative cross-service foreground-priority scheduler for Host background tasks. */
  readonly scheduler: HostScheduler;

  constructor(ctx: Context, state: PlatformState) {
    super(ctx, "platform");
    this.state = state;
    this.appVersion = state.appVersion;
    this.disablePlugins = state.disablePlugins;
    this.safeModeReason = state.safeModeReason;
    this.supportsBrowser = state.supportsBrowser !== false;
    this.scheduler = state.scheduler ?? createHostScheduler();
  }

  /** The application directories. Their owners create them on first use. */
  paths(): PlatformPaths {
    return this.state.paths;
  }

  /**
   * Two-phase shutdown preparation (F-P1-02): marks shutdown in progress so subsequent platform
   * transport closure is not logged as an unexpected disconnect error, and disposes the shared
   * background scheduler so pending background jobs receive their abort signal while the platform
   * connection stays open to answer `host/shutdown`.
   */
  prepareShutdown(): void {
    this.scheduler.dispose();
    this.state.onPrepareShutdown?.();
  }

  /** Registers a callback invoked once when Host startup reaches `bootStable` (fires immediately if already sent). */
  onBootStable(listener: () => void): () => void {
    if (this.bootStableSent) {
      try {
        listener();
      } catch (error) {
        this.state.logger.warn("bootStable listener threw", { error });
      }
      return () => {};
    }
    this.bootStableListeners.add(listener);
    return () => {
      this.bootStableListeners.delete(listener);
    };
  }

  /** Notifies the platform once that startup (including external plugin boot) finished without crashing. */
  notifyBootStable(): void {
    if (this.bootStableSent) return;
    this.bootStableSent = true;
    for (const listener of [...this.bootStableListeners]) {
      try {
        listener();
      } catch (error) {
        this.state.logger.warn("bootStable listener threw", { error });
      }
    }
    this.bootStableListeners.clear();
    this.state.connection.notify("host/bootStable", {});
  }

  /** One compilation per child process. The launcher has a shorter deadline to reap the child. */
  async compilePlugin(input: PlatformRequests["platform/plugin/compile"]["params"]) {
    const result = await this.request("platform/plugin/compile", input, 65_000);
    if (!result.ok) throw new Error(result.error);
    return result.output;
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

  /** Forwards one isolated built-in browser action to the platform shell (returns `browser_unavailable` in headless hosts). */
  async browserCall<T = unknown>(
    action: string,
    params: Record<string, unknown> = {},
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<T> {
    const rawTimeout = options?.timeoutMs;
    const requested =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : PLATFORM_BROWSER_TIMEOUT_MS;
    const timeoutMs = Math.max(1_000, Math.min(PLATFORM_BROWSER_MAX_TIMEOUT_MS, Math.round(requested)));
    try {
      return (await this.request(
        "platform/browser/call",
        { action, params },
        timeoutMs,
        options?.signal,
        PlatformErrorCode.browserTimeout,
      )) as T;
    } catch (error) {
      if (isSokamiError(error) && error.code === PlatformErrorCode.unavailable) {
        const cause = error.cause;
        if (isRpcError(cause) && cause.code === RPC_CODE.methodNotFound) {
          throw new SokamiError(
            PlatformErrorCode.browserUnavailable,
            "Built-in browser is not available on this platform",
          );
        }
        if (isRpcError(cause) && cause.code === RPC_CODE.invalidParams) {
          throw new SokamiError(PlatformErrorCode.browserFailed, "Invalid browser request parameters", { cause });
        }
      }
      throw error;
    }
  }

  /** Queries Sokami's own desktop process PIDs and top-level window HWNDs (used for hard anti-self-click). */
  async getSelfWindowIdentity(): Promise<PlatformSelfIdentity> {
    try {
      const res = await this.request("platform/windows/selfIdentity", {}, 3_000);
      const pids = Array.from(new Set([...res.pids, process.pid]));
      return { pids, hwnds: res.hwnds };
    } catch {
      return { pids: [process.pid], hwnds: [] };
    }
  }

  /** Subscribes to `platform/browser/event` notifications from the desktop shell. Automatically disposed with caller ctx. */
  onBrowserEvent(listener: (event: string, payload: unknown) => void): () => void {
    const listeners = this.state.browserEventListeners;
    if (listeners === undefined) return () => {};
    const callerCtx = this.ctx;
    return callerCtx.effect(() => {
      const entry = { listener, owner: callerCtx.fiber.name };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    });
  }

  /** Registers a background activity provider (`sessions`, `tool-shell`, `terminals`, `plugin-manager`). Disposed with caller ctx. */
  registerActivityProvider(id: string, provider: HostActivityProvider): () => void {
    const providers = this.state.activityProviders;
    if (providers === undefined) return () => {};
    const key = `${this.ctx.fiber.name}:${id}`;
    return this.ctx.effect(() => {
      providers.set(key, provider);
      this.state.emitActivityChanged?.();
      return () => {
        if (providers.get(key) === provider) {
          providers.delete(key);
          this.state.emitActivityChanged?.();
        }
      };
    });
  }

  /** Pushes `host/activityChanged` over the platform connection when the aggregated summary changed. */
  notifyActivityChanged(): void {
    this.state.emitActivityChanged?.();
  }

  /** Returns the current aggregated background activity snapshot. */
  getActivity(): HostActivitySummary {
    return (
      this.state.collectActivity?.() ?? {
        runningTurns: 0,
        backgroundJobs: 0,
        runningTerminals: 0,
        pluginInstalls: 0,
        items: [] as readonly HostActivityItem[],
      }
    );
  }

  private async request<M extends keyof PlatformRequests>(
    method: M,
    params: PlatformRequests[M]["params"],
    timeoutMs: number = PLATFORM_REQUEST_TIMEOUT_MS,
    callerSignal?: AbortSignal,
    timeoutCode: PlatformErrorCode = PlatformErrorCode.unavailable,
  ): Promise<PlatformRequests[M]["result"]> {
    const { connection, logger } = this.state;
    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let rejectAbort!: (err: Error) => void;
    const abortRace = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onCallerAbort = (): void => {
      callerAborted = true;
      controller.abort();
      rejectAbort(new SokamiError(timeoutCode, "platform request was cancelled"));
    };
    if (callerSignal?.aborted === true) {
      throw new SokamiError(timeoutCode, "platform request was cancelled");
    }
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectAbort(new SokamiError(timeoutCode, "platform did not respond in time"));
    }, timeoutMs);
    const reqPromise = connection.request(method, params, { signal: controller.signal });
    // Prevent unhandled rejection when `abortRace` wins and the unresponsive peer later rejects/closes.
    reqPromise.catch(() => {});
    try {
      // Both ends are built together, so the result is trusted like any typed call.
      return (await Promise.race([reqPromise, abortRace])) as PlatformRequests[M]["result"];
    } catch (error) {
      const failure =
        timedOut || callerAborted
          ? new SokamiError(
              timeoutCode,
              timedOut ? "platform did not respond in time" : "platform request was cancelled",
              { cause: error },
            )
          : toPlatformError(error);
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
      callerSignal?.removeEventListener("abort", onCallerAbort);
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
