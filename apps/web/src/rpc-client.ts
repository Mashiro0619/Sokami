// WebSocket JSON-RPC 2.0 client for `apps/web` with pairing API, Sec-WebSocket-Protocol bearer auth
// (never query-string tokens), exponential-backoff auto-reconnect, `/api/auth-check` revocation check
// (never wipes valid tokens on 503/429/transient errors!), and 4001 instant revocation detection.

import {
  type MethodName,
  type NotificationName,
  type ParamsOf,
  type PayloadOf,
  PROTOCOL_VERSION,
  type ResultOf,
} from "@sokami/contracts";
import type {} from "@sokami/host-models/protocol";
import type {} from "@sokami/host-permissions/protocol";
import type {} from "@sokami/host-projects/protocol";
import type {} from "@sokami/host-remote/protocol";
import type {} from "@sokami/host-resources/protocol";
import type {} from "@sokami/host-rpc/protocol";
import type {} from "@sokami/host-sessions/protocol";
import type {} from "@sokami/host-swarm/protocol";
import { CONNECTION_CLOSED, type Connection, RPC_CODE, RpcError } from "@sokami/rpc";
import { createConnection, wsClientTransport } from "@sokami/rpc/browser";
import webPackage from "../package.json" with { type: "json" };
import { type AuthFailureReason, classifyTerminalHandshakeError } from "./lib/handshake.ts";
import { ConnectionHeartbeat } from "./lib/heartbeat.ts";

export { type AuthFailureReason, classifyTerminalHandshakeError };

const WS_PROTOCOL = "sokami-rpc";
const WS_CLOSE_REVOKED = 4001;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15_000;
export const BEARER_TOKEN_RE = /^skm_[A-Za-z0-9_-]{43}$/;
const WS_TICKET_RE = /^wsk_[A-Za-z0-9_-]{43}$/;

export type ConnectionPhase = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface ConnectionSnapshot {
  readonly phase: ConnectionPhase;
  readonly retryInSeconds: number;
  readonly hostVersion: string | null;
  readonly plugins: readonly string[];
  /** Set when token is definitively rejected (`4001` or `/api/auth-check` `401`) or browser Origin is rejected (`403`). */
  readonly authFailure: AuthFailureReason | null;
  readonly lastError: string | null;
}

export interface PairSuccess {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly token: string;
  readonly protocolVersion: number;
  readonly hostVersion: string | null;
}

export type PairResult =
  | { readonly ok: true; readonly data: PairSuccess }
  | {
      readonly ok: false;
      readonly kind: "invalid_code" | "invalid_device" | "rate_limited" | "origin" | "network";
      readonly retryAfterSeconds?: number;
      readonly message: string;
    };

/** Normalizes a user-supplied Host URL into canonical `http(s)://host[:port]` (strips path/query/hash). */
export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.origin;
}

export function isValidTokenFormat(raw: string): boolean {
  return BEARER_TOKEN_RE.test(raw);
}

export function toWebSocketUrl(origin: string): string {
  const parsed = new URL(origin);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/ws";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

async function readRetryAfterSeconds(res: Response, fallback: number): Promise<number> {
  const headerRaw = res.headers.get("retry-after");
  if (headerRaw !== null && headerRaw.trim().length > 0) {
    const parsed = Number(headerRaw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  }
  const body = (await res.json().catch(() => null)) as { retryAfterSeconds?: unknown } | null;
  if (
    typeof body?.retryAfterSeconds === "number" &&
    Number.isFinite(body.retryAfterSeconds) &&
    body.retryAfterSeconds > 0
  ) {
    return Math.ceil(body.retryAfterSeconds);
  }
  return fallback;
}

const FETCH_TIMEOUT_MS = 12_000;
const MAX_CROSS_ORIGIN_PREOPEN_FAILURES = 5;

function isCrossOriginHost(serverOrigin: string): boolean {
  return (
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" || window.location.protocol === "https:") &&
    window.location.origin !== serverOrigin
  );
}

/** Exchanges a single-use pairing code for a long-lived device bearer token via `POST /api/pair`. */
export async function pairWithHost(serverOrigin: string, code: string, deviceName: string): Promise<PairResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${serverOrigin}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal: controller.signal,
      body: JSON.stringify({ code: code.trim(), deviceName: deviceName.trim() }),
    });
    if (res.status === 429) {
      const retryAfterSeconds = await readRetryAfterSeconds(res, 60);
      return {
        ok: false,
        kind: "rate_limited",
        retryAfterSeconds,
        message: "Rate limited",
      };
    }
    if (res.status === 403) {
      return { ok: false, kind: "origin", message: "Origin not allowed" };
    }
    if (res.status === 400) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (body?.error === "invalid_device_name") {
        return { ok: false, kind: "invalid_device", message: "Invalid device name" };
      }
      return { ok: false, kind: "invalid_code", message: "Invalid pairing code" };
    }
    if (res.status === 401) {
      return { ok: false, kind: "invalid_code", message: "Invalid or expired pairing code" };
    }
    if (!res.ok) {
      return { ok: false, kind: "network", message: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as Partial<PairSuccess>;
    if (typeof json.token !== "string" || !isValidTokenFormat(json.token) || typeof json.deviceId !== "string") {
      return { ok: false, kind: "network", message: "Malformed pair response" };
    }
    return {
      ok: true,
      data: {
        deviceId: json.deviceId,
        deviceName: typeof json.deviceName === "string" ? json.deviceName : deviceName.trim(),
        token: json.token,
        protocolVersion: typeof json.protocolVersion === "number" ? json.protocolVersion : PROTOCOL_VERSION,
        hostVersion: typeof json.hostVersion === "string" && json.hostVersion.trim() ? json.hostVersion : null,
      },
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return { ok: false, kind: "network", message: "Request timed out" };
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message =
      isCrossOriginHost(serverOrigin) && error instanceof TypeError
        ? `${rawMsg} (check Host reachability and Allowed Origins)`
        : rawMsg;
    return { ok: false, kind: "network", message };
  } finally {
    clearTimeout(timeout);
  }
}

type NotificationListener = (method: string, payload: unknown) => void;
type StatusListener = (snapshot: ConnectionSnapshot) => void;
type ConnectedListener = () => void;

/** Reconnecting WebSocket JSON-RPC 2.0 client managing auth, handshake, subscriptions, and revocation. */
export class SokamiRemoteClient {
  private readonly serverOrigin: string;
  private readonly token: string;
  private readonly statusListeners = new Set<StatusListener>();
  private readonly notifListeners = new Set<NotificationListener>();
  private readonly connectedListeners = new Set<ConnectedListener>();

  private socket: WebSocket | null = null;
  private conn: Connection | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private countdownTimer: ReturnType<typeof setInterval> | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ConnectionHeartbeat | null = null;
  private removeLifecycleListeners: (() => void) | null = null;
  private probeAbort: AbortController | null = null;
  private generation = 0;
  private attempt = 0;
  private crossOriginPreOpenFailures = 0;
  private disposed = false;
  private everConnected = false;
  private snapshot: ConnectionSnapshot = {
    phase: "disconnected",
    retryInSeconds: 0,
    hostVersion: null,
    plugins: [],
    authFailure: null,
    lastError: null,
  };

  constructor(serverOrigin: string, token: string) {
    this.serverOrigin = serverOrigin;
    this.token = token;
  }

  getSnapshot(): ConnectionSnapshot {
    return this.snapshot;
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onConnected(listener: ConnectedListener): () => void {
    this.connectedListeners.add(listener);
    if (this.snapshot.phase === "connected") listener();
    return () => this.connectedListeners.delete(listener);
  }

  onNotification<N extends NotificationName>(name: N, listener: (payload: PayloadOf<N>) => void): () => void {
    const wrapped: NotificationListener = (method, payload) => {
      if (method === name) listener(payload as PayloadOf<N>);
    };
    this.notifListeners.add(wrapped);
    return () => this.notifListeners.delete(wrapped);
  }

  async request<M extends MethodName>(method: M, params: ParamsOf<M>, signal?: AbortSignal): Promise<ResultOf<M>> {
    if (this.conn === null || this.snapshot.phase !== "connected") {
      throw new RpcError(RPC_CODE.application, "Not connected to Host", { code: CONNECTION_CLOSED });
    }
    return (await this.conn.request(method, params, signal ? { signal } : undefined)) as ResultOf<M>;
  }

  start(): void {
    if (this.disposed) return;
    if (!isValidTokenFormat(this.token)) {
      this.setSnapshot({
        phase: "disconnected",
        retryInSeconds: 0,
        hostVersion: null,
        plugins: [],
        authFailure: "unauthorized",
        lastError: "unauthorized",
      });
      return;
    }
    this.installLifecycleListeners();
    this.clearTimers();
    this.openSocket();
  }

  reconnectNow(): void {
    if (this.disposed || this.snapshot.authFailure !== null) return;
    this.attempt = 0;
    this.crossOriginPreOpenFailures = 0;
    this.clearTimers();
    this.teardownSocket();
    this.openSocket();
  }

  dispose(): void {
    this.disposed = true;
    this.removeLifecycleListeners?.();
    this.removeLifecycleListeners = null;
    this.clearTimers();
    this.teardownSocket();
    this.statusListeners.clear();
    this.notifListeners.clear();
    this.connectedListeners.clear();
  }

  private installLifecycleListeners(): void {
    if (this.removeLifecycleListeners !== null || typeof window === "undefined") return;
    const onOnline = (): void => {
      if (this.disposed || this.snapshot.authFailure !== null) return;
      if (this.snapshot.phase === "connected") {
        this.heartbeat?.probeNow();
      } else if (this.snapshot.phase === "reconnecting" || this.snapshot.phase === "disconnected") {
        this.reconnectNow();
      }
    };
    const onVisibilityChange = (): void => {
      if (this.disposed || this.snapshot.authFailure !== null) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (this.snapshot.phase === "connected") {
        this.heartbeat?.probeNow();
      } else if (this.snapshot.phase === "reconnecting") {
        this.reconnectNow();
      }
    };
    window.addEventListener("online", onOnline);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    this.removeLifecycleListeners = () => {
      window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }

  private setSnapshot(next: ConnectionSnapshot): void {
    this.snapshot = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.countdownTimer !== undefined) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = undefined;
    }
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
  }

  private cancelProbe(): void {
    if (this.probeAbort !== null) {
      this.probeAbort.abort();
      this.probeAbort = null;
    }
  }

  private teardownSocket(): void {
    this.generation += 1;
    this.heartbeat?.stop();
    this.heartbeat = null;
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    this.cancelProbe();
    const oldConn = this.conn;
    const oldSock = this.socket;
    this.conn = null;
    this.socket = null;
    oldConn?.close();
    if (oldSock !== null) {
      try {
        if (oldSock.readyState === WebSocket.OPEN || oldSock.readyState === WebSocket.CONNECTING) {
          oldSock.close(1000, "Client closing");
        }
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  private openSocket(): void {
    if (this.disposed) return;
    this.clearTimers();
    this.teardownSocket();
    const gen = this.generation;
    this.setSnapshot({
      ...this.snapshot,
      phase: "connecting",
      retryInSeconds: 0,
      lastError: null,
    });
    void this.connectWithTicket(gen);
  }

  private async connectWithTicket(gen: number): Promise<void> {
    // Exchange long-lived bearer token for a single-use 30s WebSocket ticket (F-P1-06) so the static `skm_...`
    // secret never travels inside `Sec-WebSocket-Protocol` headers or proxy/HAR upgrade logs.
    this.cancelProbe();
    const controller = new AbortController();
    this.probeAbort = controller;
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let authSubprotocol: string | null = null;
    let ticketError: string | null = null;
    try {
      const res = await fetch(`${this.serverOrigin}/api/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (this.disposed || gen !== this.generation) return;
      if (res.status === 200) {
        const body = (await res.json().catch(() => null)) as { ticket?: unknown } | null;
        if (typeof body?.ticket === "string" && WS_TICKET_RE.test(body.ticket)) {
          authSubprotocol = `ticket.${body.ticket}`;
        } else {
          ticketError = "Malformed ticket response";
        }
      } else if (res.status === 401) {
        const reason: AuthFailureReason = this.everConnected ? "revoked" : "unauthorized";
        this.setSnapshot({
          phase: "disconnected",
          retryInSeconds: 0,
          hostVersion: null,
          plugins: [],
          authFailure: reason,
          lastError: reason,
        });
        return;
      } else if (res.status === 403) {
        this.setSnapshot({
          phase: "disconnected",
          retryInSeconds: 0,
          hostVersion: null,
          plugins: [],
          authFailure: "origin",
          lastError: "origin",
        });
        return;
      } else if (res.status === 429) {
        const retrySec = await readRetryAfterSeconds(res, 10);
        if (this.disposed || gen !== this.generation) return;
        this.scheduleReconnect("Rate limited", Math.min(60_000, retrySec * 1000));
        return;
      } else if (res.status === 404 || res.status === 405) {
        // Older Host without `/api/ws-ticket`: fall back to legacy `bearer.` subprotocol.
        authSubprotocol = `bearer.${this.token}`;
      } else {
        ticketError = `HTTP ${res.status}`;
      }
    } catch (error) {
      if (this.disposed || gen !== this.generation) return;
      if (controller.signal.aborted) {
        ticketError = "Host check timed out";
      } else if (isCrossOriginHost(this.serverOrigin) && error instanceof TypeError) {
        this.crossOriginPreOpenFailures += 1;
        ticketError = "Cross-origin connection blocked or Host unreachable (check Allowed Origins)";
        if (!this.everConnected && this.crossOriginPreOpenFailures >= MAX_CROSS_ORIGIN_PREOPEN_FAILURES) {
          this.setSnapshot({
            phase: "disconnected",
            retryInSeconds: 0,
            hostVersion: null,
            plugins: [],
            authFailure: null,
            lastError: ticketError,
          });
          return;
        }
      } else {
        ticketError = error instanceof Error ? error.message : String(error);
      }
    } finally {
      clearTimeout(timeout);
      if (this.probeAbort === controller) {
        this.probeAbort = null;
      }
    }
    if (this.disposed || gen !== this.generation) return;
    if (authSubprotocol === null) {
      this.scheduleReconnect(ticketError);
      return;
    }

    const wsUrl = toWebSocketUrl(this.serverOrigin);
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, [WS_PROTOCOL, authSubprotocol]);
    } catch (error) {
      // Never wipe a valid device token on client-side WebSocket errors (e.g. mixed-content SecurityError).
      const message = error instanceof Error ? error.message : String(error);
      this.setSnapshot({
        phase: "disconnected",
        retryInSeconds: 0,
        hostVersion: null,
        plugins: [],
        authFailure: null,
        lastError: message,
      });
      return;
    }
    this.socket = ws;

    let opened = false;
    ws.addEventListener(
      "open",
      () => {
        if (this.disposed || gen !== this.generation || this.socket !== ws) {
          ws.close(1000, "Superseded");
          return;
        }
        opened = true;
        const conn = createConnection(wsClientTransport(ws), {
          onNotification: (method, payload) => {
            if (this.disposed || gen !== this.generation || this.socket !== ws) return;
            this.heartbeat?.markActivity();
            for (const listener of this.notifListeners) {
              listener(method, payload);
            }
          },
        });
        this.conn = conn;

        const handshakeAbort = new AbortController();
        if (this.handshakeTimer !== undefined) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
        }
        let localTimer: ReturnType<typeof setTimeout> | undefined;
        const clearOwnHandshakeTimer = (): void => {
          if (localTimer !== undefined && this.handshakeTimer === localTimer) {
            clearTimeout(localTimer);
            this.handshakeTimer = undefined;
          }
        };
        localTimer = setTimeout(() => {
          if (this.handshakeTimer !== localTimer) return;
          this.handshakeTimer = undefined;
          if (this.disposed || gen !== this.generation || this.socket !== ws) return;
          handshakeAbort.abort();
          // Immediately tear down and schedule reconnect so blackholed TCP doesn't stall ~60s on `ws.close()`.
          this.teardownSocket();
          this.scheduleReconnect("Handshake timed out");
        }, FETCH_TIMEOUT_MS);
        this.handshakeTimer = localTimer;

        void conn
          .request(
            "initialize",
            {
              protocolVersion: PROTOCOL_VERSION,
              client: { name: "sokami-web", version: webPackage.version },
            },
            { signal: handshakeAbort.signal },
          )
          .then((raw) => {
            if (this.disposed || gen !== this.generation || this.socket !== ws) return;
            clearOwnHandshakeTimer();
            const res = raw as { host: { version: string }; plugins: string[] };
            this.everConnected = true;
            this.attempt = 0;
            this.crossOriginPreOpenFailures = 0;
            this.heartbeat?.stop();
            const hb = new ConnectionHeartbeat({
              ping: async (pingSignal) => {
                if (this.disposed || gen !== this.generation || this.conn !== conn) return;
                await conn.request("remote/ping", {}, { signal: pingSignal });
              },
              onDead: (reason) => {
                if (this.disposed || gen !== this.generation || this.socket !== ws) return;
                this.teardownSocket();
                this.scheduleReconnect(reason);
              },
            });
            this.heartbeat = hb;
            hb.start();
            this.setSnapshot({
              phase: "connected",
              retryInSeconds: 0,
              hostVersion: res.host.version,
              plugins: res.plugins,
              authFailure: null,
              lastError: null,
            });
            for (const listener of this.connectedListeners) {
              listener();
            }
          })
          .catch((error: unknown) => {
            if (this.disposed || gen !== this.generation || this.socket !== ws) return;
            clearOwnHandshakeTimer();
            const msg = error instanceof Error ? error.message : String(error);
            this.teardownSocket();
            const terminal = classifyTerminalHandshakeError(error);
            if (terminal !== null) {
              this.setSnapshot({
                phase: "disconnected",
                retryInSeconds: 0,
                hostVersion: null,
                plugins: [],
                authFailure: terminal,
                lastError: msg,
              });
              return;
            }
            this.scheduleReconnect(msg);
          });
      },
      { once: true },
    );

    ws.addEventListener(
      "close",
      (event) => {
        if (this.disposed || gen !== this.generation || this.socket !== ws) return;
        this.heartbeat?.stop();
        this.heartbeat = null;
        if (this.handshakeTimer !== undefined) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
        }
        const conn = this.conn;
        this.conn = null;
        this.socket = null;
        conn?.close();

        if (event.code === WS_CLOSE_REVOKED) {
          this.setSnapshot({
            phase: "disconnected",
            retryInSeconds: 0,
            hostVersion: null,
            plugins: [],
            authFailure: "revoked",
            lastError: "revoked",
          });
          return;
        }

        // Only probe `/api/auth-check` when the HTTP WebSocket upgrade itself failed before `open`
        // (works for BOTH first connect AND offline revocation after `everConnected`!).
        if (!opened) {
          void this.probeUpgradeFailure(gen);
          return;
        }

        this.scheduleReconnect(event.reason || null);
      },
      { once: true },
    );
  }

  private async probeUpgradeFailure(gen: number): Promise<void> {
    this.cancelProbe();
    const controller = new AbortController();
    this.probeAbort = controller;
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let probeError: string | null = null;
    try {
      const res = await fetch(`${this.serverOrigin}/api/auth-check`, {
        method: "GET",
        headers: { Authorization: `Bearer ${this.token}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (this.disposed || gen !== this.generation) return;
      if (res.status === 401) {
        const reason: AuthFailureReason = this.everConnected ? "revoked" : "unauthorized";
        this.setSnapshot({
          phase: "disconnected",
          retryInSeconds: 0,
          hostVersion: null,
          plugins: [],
          authFailure: reason,
          lastError: reason,
        });
        return;
      }
      if (res.status === 403) {
        this.setSnapshot({
          phase: "disconnected",
          retryInSeconds: 0,
          hostVersion: null,
          plugins: [],
          authFailure: "origin",
          lastError: "origin",
        });
        return;
      }
      if (res.status === 429) {
        const retrySec = await readRetryAfterSeconds(res, 10);
        if (this.disposed || gen !== this.generation) return;
        const delayMs = Math.min(60_000, retrySec * 1000);
        this.scheduleReconnect("Rate limited", delayMs);
        return;
      }
      // 503 (Too Many Connections) or 200 (proxy hiccup) keeps the valid token and retries cleanly!
    } catch (error) {
      if (this.disposed || gen !== this.generation) return;
      if (controller.signal.aborted) {
        probeError = "Host check timed out";
      } else if (isCrossOriginHost(this.serverOrigin) && error instanceof TypeError) {
        this.crossOriginPreOpenFailures += 1;
        probeError = "Cross-origin connection blocked or Host unreachable (check Allowed Origins)";
        if (!this.everConnected && this.crossOriginPreOpenFailures >= MAX_CROSS_ORIGIN_PREOPEN_FAILURES) {
          this.setSnapshot({
            phase: "disconnected",
            retryInSeconds: 0,
            hostVersion: null,
            plugins: [],
            authFailure: null,
            lastError: probeError,
          });
          return;
        }
      }
    } finally {
      clearTimeout(timeout);
      if (this.probeAbort === controller) {
        this.probeAbort = null;
      }
    }
    if (this.disposed || gen !== this.generation) return;
    this.scheduleReconnect(probeError);
  }

  private scheduleReconnect(reason: string | null, overrideDelayMs?: number): void {
    if (this.disposed) return;
    this.clearTimers();
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.attempt, 5));
    const jitter = Math.round(Math.random() * 400);
    const delayMs = overrideDelayMs ?? base + jitter;
    this.attempt += 1;
    const targetAt = Date.now() + delayMs;
    let lastReported = -1;

    const updateCountdown = (): void => {
      const left = Math.max(1, Math.ceil((targetAt - Date.now()) / 1000));
      if (left === lastReported && this.snapshot.phase === "reconnecting") return;
      lastReported = left;
      this.setSnapshot({
        ...this.snapshot,
        phase: "reconnecting",
        retryInSeconds: left,
        lastError: reason ?? this.snapshot.lastError,
      });
    };
    updateCountdown();
    this.countdownTimer = setInterval(updateCountdown, 500);
    this.reconnectTimer = setTimeout(() => {
      this.clearTimers();
      this.openSocket();
    }, delayMs);
  }
}
