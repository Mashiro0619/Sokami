// Application-level heartbeat & half-open connection watchdog for `apps/web` (F-P1-09).
// Browser JS cannot observe WebSocket control-frame pings, so periodic RPC pings + wake probes detect dead mobile links.

export const HEARTBEAT_INTERVAL_MS = 20_000;
export const HEARTBEAT_TIMEOUT_MS = 12_000;

export interface HeartbeatOptions {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly ping: (signal: AbortSignal) => Promise<void>;
  readonly onDead: (reason: string) => void;
  readonly now?: () => number;
}

/** Manages periodic application-level pings, watchdog timeout detection, and wake-up probes. */
export class ConnectionHeartbeat {
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly pingFn: (signal: AbortSignal) => Promise<void>;
  private readonly onDead: (reason: string) => void;
  private readonly now: () => number;

  private running = false;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightAbort: AbortController | null = null;
  private lastActivityAt = 0;

  constructor(options: HeartbeatOptions) {
    this.intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.pingFn = options.ping;
    this.onDead = options.onDead;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastActivityAt = this.now();
    this.intervalTimer = setInterval(() => {
      if (!this.running || this.inFlightAbort !== null) return;
      if (this.now() - this.lastActivityAt < this.intervalMs * 0.5) return;
      void this.runProbe();
    }, this.intervalMs);
  }

  /** Marks inbound traffic received from Host so active streams skip redundant periodic pings. */
  markActivity(): void {
    this.lastActivityAt = this.now();
  }

  /** Forces an immediate liveness probe (e.g. after `online` or tab `visibilitychange` resume). */
  probeNow(): void {
    if (!this.running || this.inFlightAbort !== null) return;
    void this.runProbe();
  }

  stop(): void {
    this.running = false;
    if (this.intervalTimer !== undefined) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    this.clearInFlight();
  }

  private clearInFlight(): void {
    if (this.timeoutTimer !== undefined) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = undefined;
    }
    if (this.inFlightAbort !== null) {
      const controller = this.inFlightAbort;
      this.inFlightAbort = null;
      controller.abort();
    }
  }

  private async runProbe(): Promise<void> {
    if (!this.running || this.inFlightAbort !== null) return;
    const controller = new AbortController();
    this.inFlightAbort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (this.inFlightAbort !== controller) return;
      timedOut = true;
      controller.abort();
      this.fail("Connection heartbeat timed out");
    }, this.timeoutMs);
    this.timeoutTimer = timer;

    try {
      await this.pingFn(controller.signal);
      if (!this.running || this.inFlightAbort !== controller) return;
      clearTimeout(timer);
      this.timeoutTimer = undefined;
      this.inFlightAbort = null;
      this.lastActivityAt = this.now();
    } catch (error) {
      if (!this.running || timedOut || this.inFlightAbort !== controller) return;
      clearTimeout(timer);
      this.timeoutTimer = undefined;
      this.inFlightAbort = null;
      const msg = error instanceof Error ? error.message : String(error);
      this.fail(msg || "Connection heartbeat failed");
    }
  }

  private fail(reason: string): void {
    if (!this.running) return;
    this.stop();
    this.onDead(reason);
  }
}
