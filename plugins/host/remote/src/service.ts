// RemoteService: owns the optional HTTP/HTTPS + WebSocket JSON-RPC server, single-use pairing codes,
// dual IP/global rate limiting, active device socket tracking, immediate revocation teardown, and static Web UI.

import {
  closeSync,
  createReadStream,
  existsSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { type Context, Service } from "@deepseek-ai/cordis";
import { PROTOCOL_VERSION, type RemoteDeviceId, SokamiError } from "@sokami/contracts";
import type { PlatformService } from "@sokami/host-platform";
import type { ConnectionId, RpcService } from "@sokami/host-rpc";
import type { SettingsService } from "@sokami/host-settings";
import { type WebSocketServerLike, wsServerTransport } from "@sokami/rpc/node";
import { WebSocketServer } from "ws";
import { z } from "zod";
import {
  REMOTE_WS_CLOSE_REVOKED,
  REMOTE_WS_PROTOCOL,
  type RemoteAccessUrl,
  type RemoteDevice,
  RemoteErrorCode,
  RemoteLimits,
  type RemotePairingCodeResult,
  RemoteSettingsKey,
  type RemoteStatus,
} from "./protocol.ts";
import {
  applySecurityHeaders,
  type BoundServerIdentity,
  discoverAccessUrls,
  extractAuthorizationBearer,
  extractWsAuth,
  generateBearerToken,
  generatePairingCode,
  generateWsTicket,
  isHostHeaderTrusted,
  isLoopbackHost,
  isOriginAllowed,
  isValidBindHost,
  normalizeAllowedOrigin,
  normalizePairingCode,
  normalizeRemoteIp,
  parseOriginFormUrl,
  rateLimitKeyForIp,
  resolveStaticFile,
  SlidingWindowLimiter,
  sanitizeDeviceName,
  sha256Hex,
  timingSafeHexEqual,
} from "./security.ts";
import type { RemoteDeviceStore } from "./store.ts";

const PAIR_BODY_MAX_BYTES = 4096;
const PAIR_BODY_TIMEOUT_MS = 5_000;
const PAIR_MAX_CONCURRENT = 16;
const PAIR_MAX_CONCURRENT_PER_IP = 2;
const TLS_FILE_MAX_BYTES = 1024 * 1024;
const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const SERVER_MAX_CONNECTIONS = 128;
const PAIR_WINDOW_MS = 5 * 60 * 1000;
const PAIR_MAX_FAILURES_PER_IP = 5;
const PAIR_MAX_FAILURES_GLOBAL = 20;
const WS_AUTH_WINDOW_MS = 60 * 1000;
const WS_AUTH_MAX_FAILURES_PER_IP = 15;
const WS_TICKET_TTL_MS = RemoteLimits.wsTicketTtlSeconds * 1000;
const WS_TICKET_MAX_PENDING = RemoteLimits.wsTicketMaxPending;
const REVOKE_TERMINATE_GRACE_MS = 2000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DUMMY_CODE_HASH = sha256Hex("00000000");

const pairBodySchema = z.strictObject({
  code: z.string().min(1).max(64),
  deviceName: z.string().min(1).max(160),
});

interface PendingPairingCode {
  readonly hash: string;
  readonly hint: string;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveWsClient {
  readonly deviceId: RemoteDeviceId;
  readonly connectionId: ConnectionId;
  readonly socket: WebSocketServerLike;
  readonly ip: string;
}

interface ServerConfigSnapshot {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly serveWeb: boolean;
  readonly tlsCertPath: string;
  readonly tlsKeyPath: string;
  readonly allowedOrigins: readonly string[];
}

export interface RemoteConfigOverrides {
  enabled?: boolean | undefined;
  host?: string | undefined;
  port?: number | undefined;
  serveWeb?: boolean | undefined;
  tlsCertPath?: string | undefined;
  tlsKeyPath?: string | undefined;
  allowedOrigins?: readonly string[] | undefined;
}

export interface RemoteServiceDeps {
  readonly platform: PlatformService;
  readonly settings: SettingsService;
  readonly rpc: RpcService;
  readonly store: RemoteDeviceStore;
  readonly logger: Context["logger"];
  readonly heartbeatMs?: number;
  readonly overrides?: RemoteConfigOverrides;
  readonly now?: () => number;
}

function writeHttpRejection(socket: Duplex, status: number, text: string, extraHeaders?: Record<string, string>): void {
  if (socket.destroyed || !socket.writable) return;
  const lines = [
    `HTTP/1.1 ${status} ${text}`,
    "Connection: close",
    "Content-Type: text/plain; charset=utf-8",
    "X-Content-Type-Options: nosniff",
    "Cache-Control: no-store",
  ];
  if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      lines.push(`${k}: ${v}`);
    }
  }
  const body = `${text}\n`;
  lines.push(`Content-Length: ${Buffer.byteLength(body, "utf8")}`, "", body);
  try {
    socket.end(lines.join("\r\n"));
  } catch {
    socket.destroy();
  }
}

interface BodyReadError extends Error {
  status: number;
  overflow?: boolean;
}

function makeBodyError(message: string, status: number, overflow = false): BodyReadError {
  const err = new Error(message) as BodyReadError;
  err.status = status;
  if (overflow) err.overflow = true;
  return err;
}

function readJsonBody(req: IncomingMessage, maxBytes: number, timeoutMs = PAIR_BODY_TIMEOUT_MS): Promise<unknown> {
  const rawLength = req.headers["content-length"];
  if (rawLength !== undefined) {
    const declared = Number(rawLength);
    if (!Number.isFinite(declared) || declared < 0) {
      return Promise.reject(makeBodyError("Invalid Content-Length header", 400));
    }
    if (declared > maxBytes) {
      req.pause();
      return Promise.reject(makeBodyError("Request body too large", 413, true));
    }
  }

  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };
    const fail = (err: BodyReadError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    timer = setTimeout(() => {
      req.pause();
      fail(makeBodyError("Request body timed out", 408, true));
    }, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        // Pause immediately instead of draining unbounded attacker payload bytes.
        req.pause();
        fail(makeBodyError("Request body too large", 413, true));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const text = Buffer.concat(chunks, total).toString("utf8");
        resolvePromise(JSON.parse(text));
      } catch {
        reject(makeBodyError("Invalid JSON body", 400));
      }
    };
    const onError = (err: Error): void => {
      fail(makeBodyError(err.message, 400));
    };
    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(makeBodyError("Client closed connection before sending request body", 400));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function readPemBounded(
  pathStr: string,
  label: string,
  checkPrivateKeyMode = false,
): { readonly data: Buffer; readonly sigPart: string } {
  const trimmed = pathStr.trim();
  // Resolve symlinks (e.g. Let's Encrypt / Certbot `/etc/letsencrypt/live/* -> ../../archive/*`),
  // then open the resolved real path with O_NOFOLLOW to close TOCTOU symlink swaps.
  let realPath: string;
  try {
    realPath = realpathSync.native(trimmed);
  } catch {
    throw new SokamiError(RemoteErrorCode.tlsInvalid, `TLS ${label} file not found: ${trimmed}`);
  }
  let fd: number;
  try {
    fd = openSync(realPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    throw new SokamiError(
      RemoteErrorCode.tlsInvalid,
      `Unable to open TLS ${label} file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new SokamiError(RemoteErrorCode.tlsInvalid, `TLS ${label} path must be a regular file: ${trimmed}`);
    }
    if (checkPrivateKeyMode && process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new SokamiError(
        RemoteErrorCode.tlsInvalid,
        `TLS ${label} file permissions are too permissive (expected 0600 or stricter): ${trimmed}`,
      );
    }
    if (st.size <= 0 || st.size > TLS_FILE_MAX_BYTES) {
      throw new SokamiError(RemoteErrorCode.tlsInvalid, `TLS ${label} file is empty or exceeds 1 MiB`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { data: buf.subarray(0, offset), sigPart: `${realPath}@${st.mtimeMs}` };
  } finally {
    closeSync(fd);
  }
}

function readTlsMaterial(
  certPath: string,
  keyPath: string,
): { readonly cert: Buffer; readonly key: Buffer; readonly sig: string } | null {
  const hasCert = certPath.trim().length > 0;
  const hasKey = keyPath.trim().length > 0;
  if (!hasCert && !hasKey) return null;
  if (!hasCert || !hasKey) {
    throw new SokamiError(
      RemoteErrorCode.tlsInvalid,
      "Both remote.tlsCertPath and remote.tlsKeyPath must be configured together",
    );
  }
  const cert = readPemBounded(certPath, "certificate", false);
  const key = readPemBounded(keyPath, "private key", true);
  return { cert: cert.data, key: key.data, sig: `${cert.sigPart}|${key.sigPart}` };
}

function tlsMtimeSig(certPath: string, keyPath: string): string {
  if (certPath.length === 0 && keyPath.length === 0) return "";
  try {
    const certReal = realpathSync.native(certPath);
    const keyReal = realpathSync.native(keyPath);
    const cs = statSync(certReal);
    const ks = statSync(keyReal);
    return `${certReal}@${cs.mtimeMs}|${keyReal}@${ks.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function resolveWebRootReal(candidate: string | undefined): string | null {
  if (candidate === undefined || candidate.trim().length === 0) return null;
  try {
    if (!existsSync(candidate)) return null;
    const real = realpathSync.native(candidate);
    const indexPath = resolveStaticFile(real, "/index.html", "text/html");
    return indexPath !== null ? real : null;
  } catch {
    return null;
  }
}

function stripStatusForRemote(status: RemoteStatus): RemoteStatus {
  return {
    ...status,
    host: "",
    urls: [],
    endpoints: [],
    lastError: status.lastError !== null ? "Remote server error (inspect local Host logs)" : null,
    activePairingCode: null,
  };
}

export class RemoteService extends Service {
  private readonly deps: RemoteServiceDeps;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private readonly pairIpLimiter: SlidingWindowLimiter;
  private readonly pairGlobalLimiter: SlidingWindowLimiter;
  private readonly wsAuthIpLimiter: SlidingWindowLimiter;
  private readonly overrides: RemoteConfigOverrides;

  private server: HttpServer | HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private listeningTls = false;
  private boundHost = "127.0.0.1";
  private boundPort = 0;
  private lastError: string | null = null;
  private activeBindKey: string | null = null;
  private currentConfig: ServerConfigSnapshot;
  private webRootReal: string | null;
  private pairing: PendingPairingCode | null = null;
  private readonly activeByDevice = new Map<RemoteDeviceId, Set<ActiveWsClient>>();
  private readonly wsTickets = new Map<string, { readonly deviceId: RemoteDeviceId; readonly expiresAt: number }>();
  private totalActive = 0;
  private inFlightPairs = 0;
  private readonly inFlightPairsByIp = new Map<string, number>();
  private readonly inFlightWsUpgradesByIp = new Map<string, number>();
  private disposed = false;
  private reconcileChain: Promise<void> = Promise.resolve();

  constructor(ctx: Context, deps: RemoteServiceDeps) {
    super(ctx, "remote");
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.overrides = deps.overrides !== undefined ? { ...deps.overrides } : {};
    this.pairIpLimiter = new SlidingWindowLimiter(PAIR_MAX_FAILURES_PER_IP, PAIR_WINDOW_MS, this.now);
    this.pairGlobalLimiter = new SlidingWindowLimiter(PAIR_MAX_FAILURES_GLOBAL, PAIR_WINDOW_MS, this.now);
    this.wsAuthIpLimiter = new SlidingWindowLimiter(WS_AUTH_MAX_FAILURES_PER_IP, WS_AUTH_WINDOW_MS, this.now);
    this.currentConfig = this.readConfig();
    this.webRootReal = resolveWebRootReal(deps.platform.paths().webRoot);
  }

  /** Returns the current effective config merging saved settings with any in-memory startup overrides. */
  getEffectiveConfig(): ServerConfigSnapshot {
    return this.readConfig();
  }

  /** Clears specific in-memory overrides when an explicit local `remote/updateConfig` writes those keys. */
  clearOverrides(keys: readonly (keyof RemoteConfigOverrides)[]): void {
    for (const key of keys) {
      delete this.overrides[key];
    }
  }

  /** Serializes server start / restart / stop transitions; catches internally so it never emits unhandledRejection. */
  scheduleReconcile(): Promise<void> {
    const task = this.reconcileChain
      .catch(() => {})
      .then(() => this.reconcileNow())
      .catch((error: unknown) => {
        if (this.disposed) return;
        this.lastError = error instanceof Error ? error.message : String(error);
        this.deps.logger.error("remote reconcile failed unexpectedly", { error: this.lastError });
        this.emitUpdated();
      });
    this.reconcileChain = task;
    return task;
  }

  /** Stops the HTTP/HTTPS listener, closes all live remote WebSocket connections, and clears pairing codes. */
  async shutdown(): Promise<void> {
    this.disposed = true;
    this.clearPairingCode(false);
    await this.reconcileChain.catch(() => {});
    await this.stopServer(1001, "Host shutting down");
    this.pairIpLimiter.clear();
    this.pairGlobalLimiter.clear();
    this.wsAuthIpLimiter.clear();
    this.wsTickets.clear();
    this.inFlightPairsByIp.clear();
    this.inFlightWsUpgradesByIp.clear();
  }

  /** Returns the current public status snapshot of the remote server (`forRemote` strips pairing code hints). */
  getStatus(forRemote = false): RemoteStatus {
    const cfg = this.readConfig();
    this.currentConfig = cfg;
    const listening = this.server !== null && this.boundPort > 0;
    const endpoints: RemoteAccessUrl[] = listening
      ? discoverAccessUrls(this.boundHost, this.boundPort, this.listeningTls)
      : [];
    const activePairingCode =
      this.pairing !== null && this.pairing.expiresAt > this.now()
        ? { expiresAt: this.pairing.expiresAt, hint: this.pairing.hint }
        : null;
    if (this.pairing !== null && activePairingCode === null) {
      this.clearPairingCode(false);
    }
    const tlsConfigured = cfg.tlsCertPath.length > 0 && cfg.tlsKeyPath.length > 0;
    // When listening, report strictly from the *active* bound socket & TLS mode so a pending TLS edit never hides plaintext!
    const nonLoopbackWithoutTls = listening
      ? !isLoopbackHost(this.boundHost) && !this.listeningTls
      : cfg.enabled && !isLoopbackHost(cfg.host) && !tlsConfigured;

    const status: RemoteStatus = {
      enabled: cfg.enabled,
      listening,
      tls: listening ? this.listeningTls : false,
      host: listening ? this.boundHost : cfg.host,
      port: listening ? this.boundPort : 0,
      configuredPort: cfg.port,
      serveWeb: cfg.serveWeb,
      webAvailable: this.webRootReal !== null,
      urls: endpoints.map((e) => e.url),
      endpoints,
      activeConnections: this.totalActive,
      pairedDeviceCount: this.deps.store.countActive(),
      nonLoopbackWithoutTls,
      lastError: this.lastError,
      activePairingCode,
    };
    return forRemote ? stripStatusForRemote(status) : status;
  }

  /** Issues one single-use CSPRNG pairing code (replaces any prior unconsumed code). */
  createPairingCode(ttlSeconds: number = RemoteLimits.pairingDefaultTtlSeconds): RemotePairingCodeResult {
    const status = this.getStatus();
    if (!status.listening) {
      throw new SokamiError(RemoteErrorCode.notRunning, "Remote server is not listening");
    }
    // Never let remote brute-force failures lock out the local operator from minting a fresh code;
    // reset the global counter for the newly issued single-use code (per-IP attacker lockouts stay enforced).
    this.pairGlobalLimiter.reset("global");
    const rawSec = Number.isFinite(ttlSeconds) ? Math.trunc(ttlSeconds) : RemoteLimits.pairingDefaultTtlSeconds;
    const clampedSec = Math.max(RemoteLimits.pairingMinTtlSeconds, Math.min(RemoteLimits.pairingMaxTtlSeconds, rawSec));
    const ttlMs = clampedSec * 1000;
    const generated = generatePairingCode();
    const expiresAt = this.now() + ttlMs;

    this.clearPairingCode(false);
    const timer = setTimeout(() => {
      if (this.pairing?.hash === generated.hash) {
        this.pairing = null;
        this.emitUpdated();
      }
    }, ttlMs);
    timer.unref?.();

    this.pairing = {
      hash: generated.hash,
      hint: generated.hint,
      expiresAt,
      timer,
    };
    this.deps.logger.info("remote pairing code issued", { ttlSeconds: clampedSec });
    this.emitUpdated();
    return {
      code: generated.code,
      expiresAt,
      ttlMs,
      urls: status.urls,
    };
  }

  /** Cancels any active unconsumed pairing code. */
  cancelPairingCode(): void {
    this.clearPairingCode(true);
  }

  /** Lists paired devices annotated with live active WebSocket connection counts. */
  listDevices(includeRevoked = false): RemoteDevice[] {
    return this.deps.store.list(includeRevoked).map((device) => ({
      ...device,
      activeConnections: this.activeByDevice.get(device.id)?.size ?? 0,
    }));
  }

  /** Revokes one paired device and immediately disconnects all of its active WebSocket sessions. */
  revokeDevice(deviceId: RemoteDeviceId): { readonly device: RemoteDevice; readonly disconnected: number } {
    const revoked = this.deps.store.revoke(deviceId);
    if (revoked === null) {
      throw new SokamiError(RemoteErrorCode.deviceNotFound, `Remote device not found: ${deviceId}`);
    }
    const disconnected = this.disconnectDeviceSockets(deviceId, REMOTE_WS_CLOSE_REVOKED, "Device revoked");
    this.purgeWsTicketsForDevice(deviceId);
    this.deps.logger.info("remote device revoked", { deviceId, disconnected });
    this.emitUpdated();
    return { device: { ...revoked, activeConnections: 0 }, disconnected };
  }

  /** Revokes every active paired device and disconnects all open remote WebSocket sessions. */
  revokeAll(): { readonly revokedCount: number; readonly disconnected: number } {
    const ids = this.deps.store.revokeAll();
    const allIds = new Set<RemoteDeviceId>([...ids, ...this.activeByDevice.keys()]);
    let disconnected = 0;
    for (const id of allIds) {
      disconnected += this.disconnectDeviceSockets(id, REMOTE_WS_CLOSE_REVOKED, "All devices revoked");
    }
    this.clearPairingCode(false);
    this.wsTickets.clear();
    this.deps.logger.info("all remote devices revoked", { revokedCount: ids.length, disconnected });
    this.emitUpdated();
    return { revokedCount: ids.length, disconnected };
  }

  private serverIdentity(tls: boolean): BoundServerIdentity {
    return { bindHost: this.boundHost, boundPort: this.boundPort, tls };
  }

  private readConfig(): ServerConfigSnapshot {
    const s = this.deps.settings;
    const o = this.overrides;
    const rawOrigins = o.allowedOrigins ?? s.get(RemoteSettingsKey.allowedOrigins);
    const allowedOrigins = rawOrigins
      .map((entry) => normalizeAllowedOrigin(entry))
      .filter((entry): entry is string => entry !== null);
    return {
      enabled: o.enabled ?? s.get(RemoteSettingsKey.enabled),
      host: (o.host ?? s.get(RemoteSettingsKey.host)).trim(),
      port: o.port ?? s.get(RemoteSettingsKey.port),
      serveWeb: o.serveWeb ?? s.get(RemoteSettingsKey.serveWeb),
      tlsCertPath: (o.tlsCertPath ?? s.get(RemoteSettingsKey.tlsCertPath)).trim(),
      tlsKeyPath: (o.tlsKeyPath ?? s.get(RemoteSettingsKey.tlsKeyPath)).trim(),
      allowedOrigins,
    };
  }

  private async reconcileNow(): Promise<void> {
    if (this.disposed) return;
    const cfg = this.readConfig();
    this.currentConfig = cfg;
    this.webRootReal = resolveWebRootReal(this.deps.platform.paths().webRoot);

    if (!cfg.enabled) {
      this.lastError = null;
      this.clearPairingCode(false);
      await this.stopServer(1001, "Remote server disabled");
      this.emitUpdated();
      return;
    }

    if (!isValidBindHost(cfg.host)) {
      this.clearPairingCode(false);
      await this.stopServer(1001, "Invalid remote host configuration");
      this.lastError = `Invalid bind host: ${cfg.host}`;
      this.deps.logger.warn("remote server invalid bind host", { host: cfg.host });
      this.emitUpdated();
      return;
    }

    const pemSig = tlsMtimeSig(cfg.tlsCertPath, cfg.tlsKeyPath);
    const bindKey = JSON.stringify([cfg.host, cfg.port, cfg.tlsCertPath, cfg.tlsKeyPath, pemSig]);
    if (this.server !== null && this.activeBindKey === bindKey) {
      this.emitUpdated();
      return;
    }

    // Clear unconsumed pairing code across listener address/TLS changes.
    this.clearPairingCode(false);
    await this.stopServer(1001, "Remote server restarting");
    if (this.disposed) return;

    let tlsMaterial: { readonly cert: Buffer; readonly key: Buffer; readonly sig: string } | null = null;
    try {
      tlsMaterial = readTlsMaterial(cfg.tlsCertPath, cfg.tlsKeyPath);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.deps.logger.error("remote TLS configuration invalid; refusing to start plain HTTP", {
        error: this.lastError,
      });
      this.emitUpdated();
      return;
    }

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
      clientTracking: false,
      handleProtocols: (protocols) => (protocols.has(REMOTE_WS_PROTOCOL) ? REMOTE_WS_PROTOCOL : false),
    });

    let server: HttpServer | HttpsServer | null = null;
    try {
      const isTls = tlsMaterial !== null;
      // Inside try/catch: `createHttpsServer` synchronously invokes `tls.createSecureContext` and throws on bad PEM!
      server =
        tlsMaterial !== null
          ? createHttpsServer({ cert: tlsMaterial.cert, key: tlsMaterial.key, minVersion: "TLSv1.2" }, (req, res) =>
              this.handleHttp(req, res, true),
            )
          : createHttpServer((req, res) => this.handleHttp(req, res, false));

      server.maxConnections = SERVER_MAX_CONNECTIONS;
      server.requestTimeout = 30_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 15_000;
      server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head, wss, isTls));

      const listenHost = cfg.host.startsWith("[") && cfg.host.endsWith("]") ? cfg.host.slice(1, -1) : cfg.host;
      const activeServer = server;
      const bound = await new Promise<AddressInfo>((resolvePromise, reject) => {
        const onError = (err: Error): void => {
          activeServer.off("listening", onListening);
          reject(err);
        };
        const onListening = (): void => {
          activeServer.off("error", onError);
          const addr = activeServer.address();
          if (addr === null || typeof addr === "string") {
            reject(new Error("Unexpected server address type"));
            return;
          }
          // Assign active listener identity synchronously before yielding to the microtask queue
          // so immediate connections never race against `boundPort === 0` or `this.wss !== wss`.
          if (!this.disposed) {
            this.server = activeServer;
            this.wss = wss;
            this.listeningTls = isTls;
            this.boundHost = listenHost;
            this.boundPort = addr.port;
            this.activeBindKey = JSON.stringify([
              cfg.host,
              cfg.port,
              cfg.tlsCertPath,
              cfg.tlsKeyPath,
              tlsMaterial?.sig ?? "",
            ]);
            this.lastError = null;
          }
          resolvePromise(addr);
        };
        activeServer.once("error", onError);
        activeServer.once("listening", onListening);
        activeServer.listen({ host: listenHost, port: cfg.port });
      });

      if (this.disposed) {
        if (this.server === activeServer) {
          this.server = null;
          this.wss = null;
          this.listeningTls = false;
          this.boundPort = 0;
          this.activeBindKey = null;
        }
        await new Promise<void>((r) => {
          activeServer.close(() => r());
          activeServer.closeIdleConnections?.();
          activeServer.closeAllConnections?.();
        });
        wss.close();
        return;
      }

      activeServer.on("error", (err) => {
        this.deps.logger.warn("remote server runtime error", { error: err.message });
      });

      this.deps.logger.info("remote server listening", {
        host: listenHost,
        port: bound.port,
        tls: isTls,
        serveWeb: cfg.serveWeb && this.webRootReal !== null,
      });
      if (!isLoopbackHost(listenHost) && !isTls) {
        this.deps.logger.warn("remote server bound to non-loopback address without TLS", {
          host: listenHost,
          port: bound.port,
        });
      }
    } catch (error) {
      wss.close();
      if (server !== null) {
        try {
          server.close();
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        } catch {
          // Not bound.
        }
      }
      this.lastError = error instanceof Error ? error.message : String(error);
      this.deps.logger.error("remote server failed to start", {
        host: cfg.host,
        port: cfg.port,
        error: this.lastError,
      });
    } finally {
      // Zero out private key buffer once OpenSSL SecureContext has consumed it (or on error).
      tlsMaterial?.key.fill(0);
    }
    this.emitUpdated();
  }

  private async stopServer(code: number, reason: string): Promise<void> {
    const server = this.server;
    const wss = this.wss;
    this.server = null;
    this.wss = null;
    this.listeningTls = false;
    this.boundPort = 0;
    this.activeBindKey = null;

    for (const deviceId of [...this.activeByDevice.keys()]) {
      this.disconnectDeviceSockets(deviceId, code, reason);
    }
    this.wsTickets.clear();

    if (wss !== null) {
      await new Promise<void>((r) => wss.close(() => r()));
    }
    if (server !== null) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
  }

  private clearPairingCode(notify: boolean): void {
    if (this.pairing === null) return;
    clearTimeout(this.pairing.timer);
    this.pairing = null;
    if (notify) this.emitUpdated();
  }

  private disconnectDeviceSockets(deviceId: RemoteDeviceId, code: number, reason: string): number {
    const set = this.activeByDevice.get(deviceId);
    if (set === undefined || set.size === 0) return 0;
    const list = [...set];
    this.activeByDevice.delete(deviceId);
    this.totalActive = Math.max(0, this.totalActive - list.length);
    for (const entry of list) {
      const sock = entry.socket;
      const graceTimer = setTimeout(() => {
        if (sock.readyState !== 3) {
          try {
            sock.terminate();
          } catch {
            // Already gone.
          }
        }
      }, REVOKE_TERMINATE_GRACE_MS);
      graceTimer.unref?.();
      const clearGrace = (): void => {
        clearTimeout(graceTimer);
        sock.off("close", clearGrace);
      };
      sock.on("close", clearGrace);

      try {
        if (sock.readyState === 1 || sock.readyState === 0) {
          sock.close(code, reason);
        } else {
          clearGrace();
          sock.terminate();
        }
      } catch {
        clearGrace();
        try {
          sock.terminate();
        } catch {
          // Already gone.
        }
      }
      this.deps.rpc.disconnectClient(entry.connectionId);
    }
    return list.length;
  }

  private applyCorsIfAllowed(req: IncomingMessage, res: ServerResponse, tls: boolean): boolean {
    const origin = req.headers.origin;
    const secFetchSite = req.headers["sec-fetch-site"];
    if (
      !isOriginAllowed(
        origin,
        req.headers.host,
        this.serverIdentity(tls),
        this.currentConfig.allowedOrigins,
        secFetchSite,
      )
    ) {
      return false;
    }
    if (origin !== undefined) {
      const normalized = normalizeAllowedOrigin(origin);
      if (normalized !== null) {
        res.setHeader("Access-Control-Allow-Origin", normalized);
        res.setHeader("Access-Control-Expose-Headers", "Retry-After");
        res.setHeader("Vary", "Origin");
      }
    }
    return true;
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    tls: boolean,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.destroyed || res.writableEnded) return;
    applySecurityHeaders(res, tls, "no-store");
    const body = JSON.stringify(payload);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(Buffer.byteLength(body, "utf8")));
    if (extraHeaders !== undefined) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    res.statusCode = status;
    res.end(body);
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse, tls: boolean): void {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = parseOriginFormUrl(req.url, tls);
    if (parsedUrl === null) {
      this.sendJson(res, 400, tls, { error: "invalid_url" });
      return;
    }
    const pathname = parsedUrl.pathname;

    if (pathname === "/api/health") {
      if (!this.applyCorsIfAllowed(req, res, tls)) {
        this.sendJson(res, 403, tls, { error: "origin_not_allowed" });
        return;
      }
      if (method === "OPTIONS") {
        applySecurityHeaders(res, tls, "no-store");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        res.setHeader("Access-Control-Max-Age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        this.sendJson(res, 405, tls, { error: "method_not_allowed" });
        return;
      }
      const body = JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION });
      applySecurityHeaders(res, tls, "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(Buffer.byteLength(body, "utf8")));
      res.statusCode = 200;
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    if (pathname === "/api/auth-check") {
      if (!this.applyCorsIfAllowed(req, res, tls)) {
        this.sendJson(res, 403, tls, { error: "origin_not_allowed" });
        return;
      }
      if (method === "OPTIONS") {
        applySecurityHeaders(res, tls, "no-store");
        res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization");
        res.setHeader("Access-Control-Max-Age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method !== "GET") {
        this.sendJson(res, 405, tls, { error: "method_not_allowed" });
        return;
      }
      this.handleAuthCheck(req, res, tls);
      return;
    }

    if (pathname === "/api/ws-ticket") {
      if (!this.applyCorsIfAllowed(req, res, tls)) {
        this.sendJson(res, 403, tls, { error: "origin_not_allowed" });
        return;
      }
      if (method === "OPTIONS") {
        applySecurityHeaders(res, tls, "no-store");
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization");
        res.setHeader("Access-Control-Max-Age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method !== "POST") {
        this.sendJson(res, 405, tls, { error: "method_not_allowed" });
        return;
      }
      this.handleWsTicketRequest(req, res, tls);
      return;
    }

    if (pathname === "/api/pair") {
      if (!this.applyCorsIfAllowed(req, res, tls)) {
        this.sendJson(res, 403, tls, { error: "origin_not_allowed" });
        return;
      }
      if (method === "OPTIONS") {
        applySecurityHeaders(res, tls, "no-store");
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Max-Age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method !== "POST") {
        this.sendJson(res, 405, tls, { error: "method_not_allowed" });
        return;
      }
      void this.handlePairRequest(req, res, tls).catch((error: unknown) => {
        this.deps.logger.error("remote /api/pair handler failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent && !res.destroyed) {
          this.sendJson(res, 500, tls, { error: "internal_error" });
        } else {
          res.destroy();
        }
      });
      return;
    }

    if (pathname === "/ws") {
      this.sendJson(res, 426, tls, { error: "upgrade_required" }, { Upgrade: "websocket" });
      return;
    }

    if (pathname.startsWith("/api/") || pathname === "/api") {
      this.sendJson(res, 404, tls, { error: "not_found" });
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      applySecurityHeaders(res, tls, "no-store");
      res.statusCode = 405;
      res.end("Method Not Allowed\n");
      return;
    }

    if (!isHostHeaderTrusted(req.headers.host, this.serverIdentity(tls), this.currentConfig.allowedOrigins)) {
      applySecurityHeaders(res, tls, "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.statusCode = 403;
      res.end("Forbidden\n");
      return;
    }

    // Dedicated opaque-origin HTML artifact sandbox document for `apps/web` iframes.
    // Served even when `serveWeb: false` (e.g. reverse-proxied Web builds sharing the Host origin)
    // with its own `sandbox allow-scripts allow-forms` + zero-network CSP header so inline
    // artifact scripts execute safely in a `null` origin without relaxing the parent Web app's CSP.
    if (pathname === "/sandbox/artifact.html") {
      const html =
        '<!doctype html><html><head><meta charset="utf-8"></head><body><script>' +
        'window.addEventListener("message",function onMsg(e){' +
        'if(e.source!==window.parent||e.origin==="null"||!e.data||e.data.type!=="sokami:render-artifact"||typeof e.data.html!=="string")return;' +
        'window.removeEventListener("message",onMsg);' +
        'window.name="";' +
        "document.open();document.write(e.data.html);document.close();" +
        "});" +
        'try{window.parent.postMessage({type:"sokami:artifact-ready"},"*");}catch(_){}' +
        "</script></body></html>";
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      res.setHeader(
        "Content-Security-Policy",
        [
          "sandbox allow-scripts allow-forms",
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          "img-src data: blob:",
          "font-src data:",
          "media-src data: blob:",
          "connect-src 'none'",
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'self'",
        ].join("; "),
      );
      if (tls) {
        res.setHeader("Strict-Transport-Security", "max-age=31536000");
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", String(Buffer.byteLength(html, "utf8")));
      res.statusCode = 200;
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (!this.currentConfig.serveWeb || this.webRootReal === null) {
      applySecurityHeaders(res, tls, "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.statusCode = 404;
      res.end("Not Found\n");
      return;
    }

    const resolved = resolveStaticFile(this.webRootReal, pathname, req.headers.accept);
    if (resolved === null) {
      applySecurityHeaders(res, tls, "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.statusCode = 404;
      res.end("Not Found\n");
      return;
    }

    applySecurityHeaders(res, tls, resolved.cacheControl);
    res.setHeader("Content-Type", resolved.contentType);
    res.setHeader("Content-Length", String(resolved.size));
    res.statusCode = 200;
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(resolved.filePath);
    const onResClose = (): void => {
      if (!res.writableEnded) {
        stream.destroy();
      }
    };
    res.once("close", onResClose);
    stream.on("error", () => {
      res.off("close", onResClose);
      if (!res.headersSent && !res.destroyed) {
        applySecurityHeaders(res, tls, "no-store");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.removeHeader("Content-Length");
        res.statusCode = 404;
        res.end("Not Found\n");
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  private handleAuthCheck(req: IncomingMessage, res: ServerResponse, tls: boolean): void {
    const ip = normalizeRemoteIp(req.socket.remoteAddress);
    const bucket = rateLimitKeyForIp(ip);
    const retryAfter = this.wsAuthIpLimiter.retryAfterSeconds(bucket);
    if (retryAfter > 0) {
      this.sendJson(
        res,
        429,
        tls,
        { ok: false, error: "rate_limited", retryAfterSeconds: retryAfter },
        { "Retry-After": String(retryAfter) },
      );
      return;
    }
    const token = extractAuthorizationBearer(req.headers);
    if (token === null || token === "invalid") {
      this.wsAuthIpLimiter.recordFailure(bucket);
      this.sendJson(res, 401, tls, { ok: false, error: "unauthorized" });
      return;
    }
    const device = this.deps.store.findActiveByTokenHash(sha256Hex(token));
    if (device === null) {
      this.wsAuthIpLimiter.recordFailure(bucket);
      this.sendJson(res, 401, tls, { ok: false, error: "unauthorized" });
      return;
    }
    const deviceCount = this.activeByDevice.get(device.id)?.size ?? 0;
    if (this.totalActive >= RemoteLimits.maxConnectionsGlobal || deviceCount >= RemoteLimits.maxConnectionsPerDevice) {
      this.sendJson(res, 503, tls, { ok: false, error: "too_many_connections" });
      return;
    }
    this.sendJson(res, 200, tls, { ok: true, deviceId: device.id });
  }

  private pruneExpiredWsTickets(currentMs: number): void {
    for (const [hash, entry] of this.wsTickets) {
      if (entry.expiresAt <= currentMs) {
        this.wsTickets.delete(hash);
      }
    }
  }

  private purgeWsTicketsForDevice(deviceId: RemoteDeviceId): void {
    for (const [hash, entry] of this.wsTickets) {
      if (entry.deviceId === deviceId) {
        this.wsTickets.delete(hash);
      }
    }
  }

  private issueWsTicket(deviceId: RemoteDeviceId): { readonly ticket: string; readonly expiresAt: number } {
    const currentMs = this.now();
    this.pruneExpiredWsTickets(currentMs);
    while (this.wsTickets.size >= WS_TICKET_MAX_PENDING) {
      const oldest = this.wsTickets.keys().next().value;
      if (oldest === undefined) break;
      this.wsTickets.delete(oldest);
    }
    const ticket = generateWsTicket();
    const expiresAt = currentMs + WS_TICKET_TTL_MS;
    this.wsTickets.set(sha256Hex(ticket), { deviceId, expiresAt });
    return { ticket, expiresAt };
  }

  private consumeWsTicket(ticket: string): RemoteDeviceId | null {
    const currentMs = this.now();
    const hash = sha256Hex(ticket);
    const entry = this.wsTickets.get(hash);
    if (entry === undefined) return null;
    // Always delete on first lookup (single-use even if expired).
    this.wsTickets.delete(hash);
    if (entry.expiresAt <= currentMs) return null;
    return entry.deviceId;
  }

  private handleWsTicketRequest(req: IncomingMessage, res: ServerResponse, tls: boolean): void {
    const ip = normalizeRemoteIp(req.socket.remoteAddress);
    const bucket = rateLimitKeyForIp(ip);
    const retryAfter = this.wsAuthIpLimiter.retryAfterSeconds(bucket);
    if (retryAfter > 0) {
      this.sendJson(
        res,
        429,
        tls,
        { ok: false, error: "rate_limited", retryAfterSeconds: retryAfter },
        { "Retry-After": String(retryAfter) },
      );
      return;
    }
    const token = extractAuthorizationBearer(req.headers);
    if (token === null || token === "invalid") {
      this.wsAuthIpLimiter.recordFailure(bucket);
      this.sendJson(res, 401, tls, { ok: false, error: "unauthorized" });
      return;
    }
    const device = this.deps.store.findActiveByTokenHash(sha256Hex(token));
    if (device === null) {
      this.wsAuthIpLimiter.recordFailure(bucket);
      this.sendJson(res, 401, tls, { ok: false, error: "unauthorized" });
      return;
    }
    const deviceCount = this.activeByDevice.get(device.id)?.size ?? 0;
    if (this.totalActive >= RemoteLimits.maxConnectionsGlobal || deviceCount >= RemoteLimits.maxConnectionsPerDevice) {
      this.sendJson(res, 503, tls, { ok: false, error: "too_many_connections" });
      return;
    }
    const issued = this.issueWsTicket(device.id);
    this.sendJson(res, 200, tls, { ok: true, ticket: issued.ticket, expiresAt: issued.expiresAt });
  }

  private async handlePairRequest(req: IncomingMessage, res: ServerResponse, tls: boolean): Promise<void> {
    const ip = normalizeRemoteIp(req.socket.remoteAddress);
    const bucket = rateLimitKeyForIp(ip);
    const perIpActive = this.inFlightPairsByIp.get(bucket) ?? 0;
    if (this.inFlightPairs >= PAIR_MAX_CONCURRENT || perIpActive >= PAIR_MAX_CONCURRENT_PER_IP) {
      this.sendJson(
        res,
        perIpActive >= PAIR_MAX_CONCURRENT_PER_IP ? 429 : 503,
        tls,
        {
          error: perIpActive >= PAIR_MAX_CONCURRENT_PER_IP ? "too_many_concurrent_requests" : "server_busy",
          retryAfterSeconds: 2,
        },
        { "Retry-After": "2" },
      );
      return;
    }
    this.inFlightPairs += 1;
    this.inFlightPairsByIp.set(bucket, perIpActive + 1);
    try {
      const checkLimit = (): boolean => {
        const retryAfter = Math.max(
          this.pairGlobalLimiter.retryAfterSeconds("global"),
          this.pairIpLimiter.retryAfterSeconds(bucket),
        );
        if (retryAfter > 0) {
          this.sendJson(
            res,
            429,
            tls,
            { error: "rate_limited", retryAfterSeconds: retryAfter },
            { "Retry-After": String(retryAfter) },
          );
          return false;
        }
        return true;
      };

      if (!checkLimit()) return;

      const contentType = req.headers["content-type"] ?? "";
      if (!/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
        this.sendJson(res, 415, tls, { error: "unsupported_media_type" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, PAIR_BODY_MAX_BYTES, PAIR_BODY_TIMEOUT_MS);
      } catch (error) {
        const bodyErr = error as Partial<BodyReadError> | null;
        const status = bodyErr?.status ?? 400;
        const shouldClose = bodyErr?.overflow === true || status === 413 || status === 408;
        const errorCode = status === 413 ? "payload_too_large" : status === 408 ? "request_timeout" : "invalid_json";
        this.sendJson(res, status, tls, { error: errorCode }, shouldClose ? { Connection: "close" } : undefined);
        if (shouldClose) {
          res.once("finish", () => req.socket.destroy());
        }
        return;
      }

      if (this.disposed || res.destroyed || res.writableEnded) return;
      // Re-check rate limits synchronously AFTER awaiting body to block concurrent slow-body TOCTOU bursts!
      if (!checkLimit()) return;

      const parsed = pairBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        this.pairIpLimiter.recordFailure(bucket);
        this.sendJson(res, 400, tls, { error: "invalid_params" });
        return;
      }

      const deviceName = sanitizeDeviceName(parsed.data.deviceName, RemoteLimits.deviceNameMaxLength);
      if (deviceName === null) {
        this.pairIpLimiter.recordFailure(bucket);
        this.sendJson(res, 400, tls, { error: "invalid_device_name" });
        return;
      }

      const normalizedCode = normalizePairingCode(parsed.data.code);
      const recordFail = (): void => {
        this.pairIpLimiter.recordFailure(bucket);
        const globalCount = this.pairGlobalLimiter.recordFailure("global");
        if (globalCount >= PAIR_MAX_FAILURES_GLOBAL && this.pairing !== null) {
          this.deps.logger.warn("remote pairing code invalidated after global brute-force threshold", { globalCount });
          this.clearPairingCode(true);
        }
      };

      const active = this.pairing;
      const isExpired = active !== null && active.expiresAt <= this.now();
      if (isExpired) {
        this.clearPairingCode(true);
      }
      // Run constant-shape SHA-256 + timingSafeHexEqual even when no code is active to flatten response timing.
      const candidateHash = sha256Hex(normalizedCode ?? "00000000");
      const targetHash = active !== null && !isExpired ? active.hash : DUMMY_CODE_HASH;
      const matched = timingSafeHexEqual(candidateHash, targetHash);

      if (normalizedCode === null || active === null || isExpired || !matched) {
        recordFail();
        this.sendJson(res, 401, tls, { error: "invalid_or_expired_code" });
        return;
      }

      // Consume atomically BEFORE writing device record so concurrent requests can never double-use one code.
      this.clearPairingCode(false);
      const { token, tokenHash } = generateBearerToken();
      const device = this.deps.store.create({ name: deviceName, tokenHash, ip });
      this.pairIpLimiter.reset(bucket);
      this.deps.logger.info("remote device paired", { deviceId: device.id, deviceName: device.name, ip });
      this.emitUpdated();

      this.sendJson(res, 200, tls, {
        deviceId: device.id,
        deviceName: device.name,
        token,
        protocolVersion: PROTOCOL_VERSION,
        hostVersion: this.deps.platform.appVersion,
      });
    } finally {
      this.inFlightPairs = Math.max(0, this.inFlightPairs - 1);
      const nextPerIp = (this.inFlightPairsByIp.get(bucket) ?? 1) - 1;
      if (nextPerIp <= 0) this.inFlightPairsByIp.delete(bucket);
      else this.inFlightPairsByIp.set(bucket, nextPerIp);
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer, tls: boolean): void {
    // Always guard raw upgrade sockets against async ECONNRESET/EPIPE so pre-upgrade rejections never crash Host.
    const onSocketError = (): void => {
      if (!socket.destroyed) socket.destroy();
    };
    socket.on("error", onSocketError);
    socket.once("close", () => {
      socket.off("error", onSocketError);
    });

    if (this.disposed || this.wss !== wss) {
      writeHttpRejection(socket, 503, "Service Unavailable");
      return;
    }

    const parsedUrl = parseOriginFormUrl(req.url, tls);
    if (parsedUrl === null) {
      writeHttpRejection(socket, 400, "Bad Request");
      return;
    }

    if (parsedUrl.pathname !== "/ws") {
      writeHttpRejection(socket, 404, "Not Found");
      return;
    }

    const ip = normalizeRemoteIp(req.socket.remoteAddress);
    if (
      !isOriginAllowed(
        req.headers.origin,
        req.headers.host,
        this.serverIdentity(tls),
        this.currentConfig.allowedOrigins,
        req.headers["sec-fetch-site"],
      )
    ) {
      this.deps.logger.warn("remote WebSocket rejected due to disallowed Origin", { ip });
      writeHttpRejection(socket, 403, "Forbidden");
      return;
    }

    const bucket = rateLimitKeyForIp(ip);
    const retryAfter = this.wsAuthIpLimiter.retryAfterSeconds(bucket);
    if (retryAfter > 0) {
      writeHttpRejection(socket, 429, "Too Many Requests", { "Retry-After": String(retryAfter) });
      return;
    }

    const inFlightForBucket = this.inFlightWsUpgradesByIp.get(bucket) ?? 0;
    if (inFlightForBucket >= 8) {
      writeHttpRejection(socket, 429, "Too Many Requests", { "Retry-After": "1" });
      return;
    }
    this.inFlightWsUpgradesByIp.set(bucket, inFlightForBucket + 1);
    let upgradeSlotReleased = false;
    const releaseUpgradeSlot = (): void => {
      if (upgradeSlotReleased) return;
      upgradeSlotReleased = true;
      const next = (this.inFlightWsUpgradesByIp.get(bucket) ?? 1) - 1;
      if (next <= 0) this.inFlightWsUpgradesByIp.delete(bucket);
      else this.inFlightWsUpgradesByIp.set(bucket, next);
    };
    socket.once("close", releaseUpgradeSlot);

    const auth = extractWsAuth(parsedUrl, req.headers);
    if (!auth.ok) {
      releaseUpgradeSlot();
      if (auth.status === 401) {
        this.wsAuthIpLimiter.recordFailure(bucket);
      }
      writeHttpRejection(socket, auth.status, auth.status === 400 ? "Bad Request" : "Unauthorized");
      return;
    }

    let device: RemoteDevice | null = null;
    if (auth.kind === "ticket") {
      const deviceId = this.consumeWsTicket(auth.ticket);
      if (deviceId !== null) {
        device = this.deps.store.findActiveById(deviceId);
      }
    } else {
      device = this.deps.store.findActiveByTokenHash(sha256Hex(auth.token));
    }
    if (device === null) {
      releaseUpgradeSlot();
      this.wsAuthIpLimiter.recordFailure(bucket);
      writeHttpRejection(socket, 401, "Unauthorized");
      return;
    }

    const deviceCount = this.activeByDevice.get(device.id)?.size ?? 0;
    if (this.totalActive >= RemoteLimits.maxConnectionsGlobal || deviceCount >= RemoteLimits.maxConnectionsPerDevice) {
      releaseUpgradeSlot();
      writeHttpRejection(socket, 503, "Too Many Connections");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      releaseUpgradeSlot();
      // Guard against protocol errors emitted on `ws` even if we immediately close before `wsServerTransport`.
      const earlyErrorGuard = (): void => {};
      ws.on("error", earlyErrorGuard);
      ws.on("close", () => ws.off("error", earlyErrorGuard));

      if (this.disposed || this.wss !== wss) {
        ws.close(1001, "Host shutting down");
        return;
      }
      // Re-check device wasn't revoked or expired mid-upgrade.
      const stillActive = this.deps.store.findActiveById(device.id);
      if (stillActive === null) {
        ws.close(REMOTE_WS_CLOSE_REVOKED, "Device revoked");
        return;
      }
      // Do not clear a shared IPv6 /64 failure bucket on a single valid upgrade.
      if (!bucket.includes("/64")) {
        this.wsAuthIpLimiter.reset(bucket);
      }
      this.deps.store.touchLastSeen(device.id, ip);

      const transport = wsServerTransport(ws, {
        maxMessageBytes: WS_MAX_PAYLOAD_BYTES,
        heartbeatMs: this.heartbeatMs,
      });
      const connectionId = this.deps.rpc.attachClient(transport, "remote");
      const entry: ActiveWsClient = { deviceId: device.id, connectionId, socket: ws, ip };
      let set = this.activeByDevice.get(device.id);
      if (set === undefined) {
        set = new Set();
        this.activeByDevice.set(device.id, set);
      }
      set.add(entry);
      this.totalActive += 1;

      const onClose = (): void => {
        ws.off("close", onClose);
        const bucketSet = this.activeByDevice.get(device.id);
        if (bucketSet?.delete(entry) === true) {
          this.totalActive = Math.max(0, this.totalActive - 1);
          if (bucketSet.size === 0) this.activeByDevice.delete(device.id);
          this.emitUpdated();
        }
      };
      // Register close handler BEFORE emitting notifications or checking readyState so nothing can leak.
      ws.on("close", onClose);
      if (ws.readyState === 3) {
        onClose();
        this.deps.rpc.disconnectClient(connectionId);
        return;
      }

      this.deps.logger.info("remote client connected", { deviceId: device.id, connectionId, ip });
      this.emitUpdated();
    });
  }

  private emitUpdated(): void {
    if (this.disposed) return;
    try {
      const localStatus = this.getStatus(false);
      this.deps.rpc.notifyOrigin("local", "remote/updated", { status: localStatus });
      this.deps.rpc.notifyOrigin("remote", "remote/updated", { status: stripStatusForRemote(localStatus) });
    } catch {
      // Ignore during shutdown.
    }
  }
}
