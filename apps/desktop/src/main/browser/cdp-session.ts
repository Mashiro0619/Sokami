// Persistent in-process CDP 1.3 session manager for one isolated `WebContentsView` tab.
// Handles recursive `Target.setAutoAttach(flatten: true)` OOPIF routing, guaranteed `Runtime.runIfWaitingForDebugger`
// release, detached/crashed fast-fail, frame-tree resolution, and JS dialog queuing without ever opening a TCP port.

import type { PlatformErrorCode } from "@sokami/host-platform/protocol";
import type { WebContents } from "electron";

export class BrowserManagerError extends Error {
  readonly code: PlatformErrorCode;
  constructor(code: PlatformErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface PendingJsDialog {
  readonly url: string;
  readonly message: string;
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
  readonly defaultPrompt: string;
  readonly openedAt: number;
  readonly sessionId?: string;
}

export interface FrameSessionEntry {
  readonly frameId: string;
  readonly parentId?: string;
  readonly loaderId: string;
  readonly url: string;
  readonly name: string;
  /** CDP flattened session owning this frame (`undefined` = top page session). */
  readonly sessionId?: string;
  /** True when `sessionId` is dedicated specifically to this OOPIF frame. */
  readonly isDedicatedOopif: boolean;
}

export interface CdpSendOptions {
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowCrashed?: boolean;
}

export type CdpEventListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

const MAX_TRACKED_SESSIONS = 1024;
const DEFAULT_CDP_TIMEOUT_MS = 10_000;

const BROWSER_SIDE_ALLOWED_ON_CRASH = new Set([
  "Page.navigate",
  "Page.reload",
  "Page.handleJavaScriptDialog",
  "Page.getNavigationHistory",
  "Network.getCookies",
  "Network.setCookies",
  "Network.clearBrowserCookies",
]);

function isAllowedWhileCrashed(method: string): boolean {
  if (BROWSER_SIDE_ALLOWED_ON_CRASH.has(method)) return true;
  return method.startsWith("Target.") || method.startsWith("Browser.");
}

function addBoundedSet(set: Set<string>, value: string, max: number): void {
  set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

interface RawFrameNode {
  readonly frame?: {
    readonly id?: string;
    readonly parentId?: string;
    readonly loaderId?: string;
    readonly url?: string;
    readonly name?: string;
  };
  readonly childFrames?: readonly RawFrameNode[];
}

export class TabCdpSession {
  private readonly wc: WebContents;
  private readonly logWarn: (msg: string, meta?: Record<string, unknown>) => void;
  private readonly listeners = new Set<CdpEventListener>();
  private readonly iframeSessions = new Map<string, string>();
  private readonly sessionParents = new Map<string, { readonly parentSessionId?: string; readonly targetId: string }>();
  private readonly detachedSessions = new Set<string>();
  private readonly dialogWaiters = new Set<(dialog: PendingJsDialog) => void>();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();

  private attached = false;
  private attaching: Promise<void> | null = null;
  private crashed = false;
  private disposed = false;
  private pendingDialog: PendingJsDialog | null = null;
  private autoDismissUnwatchedDialogs = false;

  private readonly onMessageBound: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ) => void;
  private readonly onDetachBound: (_event: Electron.Event, reason: string) => void;

  constructor(wc: WebContents, logWarn: (msg: string, meta?: Record<string, unknown>) => void) {
    this.wc = wc;
    this.logWarn = logWarn;
    this.onMessageBound = (_event, method, params, sessionId) => {
      const sid = typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
      this.handleProtocolEvent(method, params ?? {}, sid);
    };
    this.onDetachBound = (_event, reason) => {
      this.attached = false;
      this.iframeSessions.clear();
      this.sessionParents.clear();
      if (!this.disposed && reason !== "target closed") {
        this.logWarn("CDP debugger detached", { reason });
      }
    };
  }

  get isAttached(): boolean {
    return this.attached && !this.disposed && !this.wc.isDestroyed() && this.wc.debugger.isAttached();
  }

  get isCrashed(): boolean {
    return this.crashed || (!this.wc.isDestroyed() && this.wc.isCrashed());
  }

  get currentDialog(): PendingJsDialog | null {
    return this.pendingDialog;
  }

  setAutoDismissUnwatchedDialogs(enabled: boolean): void {
    this.autoDismissUnwatchedDialogs = enabled;
  }

  /** Subscribes to all CDP events across top and flattened OOPIF sessions. */
  onEvent(listener: CdpEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Ensures persistent CDP 1.3 debugger attachment with core domains + recursive OOPIF auto-attach enabled. */
  async ensureAttached(): Promise<void> {
    if (this.disposed || this.wc.isDestroyed()) {
      throw new BrowserManagerError("platform.browser_failed", "Browser tab is closed");
    }
    if (this.isAttached) return;
    if (this.attaching !== null) return this.attaching;

    const task = (async (): Promise<void> => {
      if (this.disposed || this.wc.isDestroyed()) {
        throw new BrowserManagerError("platform.browser_failed", "Browser tab is closed");
      }
      if (!this.wc.debugger.isAttached()) {
        this.wc.debugger.attach("1.3");
      }
      this.wc.debugger.removeListener("message", this.onMessageBound);
      this.wc.debugger.removeListener("detach", this.onDetachBound);
      this.wc.debugger.on("message", this.onMessageBound);
      this.wc.debugger.on("detach", this.onDetachBound);
      this.attached = true;
      this.crashed = this.wc.isCrashed();
      this.iframeSessions.clear();
      this.sessionParents.clear();
      this.detachedSessions.clear();

      await this.enableDomains(undefined);
    })().finally(() => {
      this.attaching = null;
    });

    this.attaching = task;
    return task;
  }

  /** Enables essential CDP domains and recursive flattened auto-attach on a top or child OOPIF session. */
  private async enableDomains(sessionId: string | undefined): Promise<void> {
    const ops: Array<[string, Record<string, unknown>?]> = [
      ["Page.enable"],
      ["Runtime.enable"],
      ["Network.enable"],
      ["DOM.enable"],
      ["Accessibility.enable"],
      ["Audits.enable"],
      ["Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }],
    ];
    await Promise.allSettled(
      ops.map(([method, params]) =>
        this.rawSend(method, params ?? {}, sessionId, 4_000).catch(() => {
          // Optional domain on minimal/OOPIF target (e.g. Audits on subframe) is safe to ignore.
        }),
      ),
    );
  }

  /** Sends a CDP command on the top session or a flattened OOPIF `sessionId`, enforcing fast-fail and timeout/abort. */
  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    opts: CdpSendOptions = {},
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled");
    }
    if (this.disposed || this.wc.isDestroyed()) {
      throw new BrowserManagerError("platform.browser_failed", "Browser tab is closed");
    }
    if (opts.sessionId !== undefined && this.detachedSessions.has(opts.sessionId)) {
      throw new BrowserManagerError("platform.browser_failed", `CDP target session detached: ${opts.sessionId}`);
    }
    if (this.isCrashed && opts.allowCrashed !== true && !isAllowedWhileCrashed(method)) {
      throw new BrowserManagerError(
        "platform.browser_failed",
        "Browser tab renderer process has crashed; reload or navigate to recover.",
      );
    }
    await this.ensureAttached();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
    return this.rawSend<T>(method, params, opts.sessionId, timeoutMs, opts.signal);
  }

  private rawSend<T>(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.disposed || this.wc.isDestroyed() || !this.wc.debugger.isAttached()) {
      return Promise.reject(new BrowserManagerError("platform.browser_failed", "CDP debugger is not attached"));
    }
    if (signal?.aborted) {
      return Promise.reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
    }
    if (sessionId !== undefined && this.detachedSessions.has(sessionId)) {
      return Promise.reject(new BrowserManagerError("platform.browser_failed", `CDP session detached: ${sessionId}`));
    }

    const sendPromise = (
      sessionId !== undefined
        ? this.wc.debugger.sendCommand(method, params, sessionId)
        : this.wc.debugger.sendCommand(method, params)
    ) as Promise<T>;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (timer !== undefined) this.activeTimers.delete(timer);
        reject(
          new BrowserManagerError("platform.browser_timeout", `CDP command "${method}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      this.activeTimers.add(timer);
      if (signal !== undefined) {
        onAbort = () => reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    return Promise.race([sendPromise, guard])
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        if (sessionId !== undefined && /Session with given id not found/iu.test(msg)) {
          this.markSessionDetached(sessionId);
        }
        throw error;
      })
      .finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
          this.activeTimers.delete(timer);
        }
        if (signal !== undefined && onAbort !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      });
  }

  /** Races an input/eval promise against an unexpected synchronous JS dialog (`alert`/`confirm`/`prompt`) to prevent deadlock. */
  async raceWithDialog<T>(
    promise: Promise<T>,
  ): Promise<
    { readonly kind: "value"; readonly value: T } | { readonly kind: "dialog"; readonly dialog: PendingJsDialog }
  > {
    if (this.pendingDialog !== null) {
      return { kind: "dialog", dialog: this.pendingDialog };
    }
    let waiter: ((dialog: PendingJsDialog) => void) | undefined;
    const dialogPromise = new Promise<{ readonly kind: "dialog"; readonly dialog: PendingJsDialog }>((resolve) => {
      waiter = (dialog) => resolve({ kind: "dialog", dialog });
      this.dialogWaiters.add(waiter);
    });
    const valuePromise = promise.then((value) => ({ kind: "value" as const, value }));
    try {
      return await Promise.race([valuePromise, dialogPromise]);
    } finally {
      if (waiter !== undefined) this.dialogWaiters.delete(waiter);
    }
  }

  /** Accepts or dismisses the active JavaScript dialog via browser-side `Page.handleJavaScriptDialog`. */
  async handleDialog(options: {
    readonly accept: boolean;
    readonly promptText?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly handled: boolean; readonly dialog: PendingJsDialog | null }> {
    const dialog = this.pendingDialog;
    if (dialog === null) {
      return { handled: false, dialog: null };
    }
    await this.send(
      "Page.handleJavaScriptDialog",
      {
        accept: options.accept,
        ...(options.promptText !== undefined ? { promptText: options.promptText } : {}),
      },
      {
        ...(dialog.sessionId !== undefined ? { sessionId: dialog.sessionId } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        allowCrashed: true,
        timeoutMs: 5_000,
      },
    );
    this.pendingDialog = null;
    return { handled: true, dialog };
  }

  /** Collects all active frames reachable from top frame across both main session and attached OOPIF sessions. */
  async collectFrameSessions(signal?: AbortSignal): Promise<{
    readonly topFrameId: string;
    readonly topLoaderId: string;
    readonly frames: Map<string, FrameSessionEntry>;
  }> {
    const frames = new Map<string, FrameSessionEntry>();

    const walk = (node: RawFrameNode | undefined, ownerSessionId: string | undefined): void => {
      const f = node?.frame;
      if (f?.id !== undefined && f.id !== "") {
        const dedicated = this.iframeSessions.get(f.id);
        const existing = frames.get(f.id);
        // Prefer the dedicated OOPIF session entry when both parent and child frame trees report the frame.
        if (existing === undefined || (ownerSessionId !== undefined && dedicated === ownerSessionId)) {
          frames.set(f.id, {
            frameId: f.id,
            ...(f.parentId !== undefined && f.parentId !== "" ? { parentId: f.parentId } : {}),
            loaderId: typeof f.loaderId === "string" ? f.loaderId : "",
            url: typeof f.url === "string" ? f.url : "",
            name: typeof f.name === "string" ? f.name : "",
            ...(ownerSessionId !== undefined ? { sessionId: ownerSessionId } : {}),
            isDedicatedOopif: dedicated !== undefined && dedicated === ownerSessionId,
          });
        }
      }
      if (Array.isArray(node?.childFrames)) {
        for (const child of node.childFrames) {
          walk(child, ownerSessionId);
        }
      }
    };

    const topTree = await this.send<{ readonly frameTree?: RawFrameNode }>(
      "Page.getFrameTree",
      {},
      {
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 5_000,
      },
    );
    const topFrameId = topTree.frameTree?.frame?.id ?? "";
    const topLoaderId = topTree.frameTree?.frame?.loaderId ?? "";
    walk(topTree.frameTree, undefined);

    // Top session's frame tree omits child frames nested inside OOPIFs; query each active OOPIF session too.
    const oopifSessions = [...new Set(this.iframeSessions.values())];
    await Promise.allSettled(
      oopifSessions.map(async (sid) => {
        if (this.detachedSessions.has(sid)) return;
        const subTree = await this.send<{ readonly frameTree?: RawFrameNode }>(
          "Page.getFrameTree",
          {},
          {
            sessionId: sid,
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 3_000,
          },
        );
        walk(subTree.frameTree, sid);
      }),
    );

    // Prune orphaned frames whose parent chain does not reach `topFrameId`.
    if (topFrameId !== "") {
      const reachable = new Set<string>([topFrameId]);
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const [fid, entry] of frames) {
          if (reachable.has(fid)) continue;
          if (entry.parentId !== undefined && reachable.has(entry.parentId)) {
            reachable.add(fid);
            progressed = true;
          }
        }
      }
      for (const fid of [...frames.keys()]) {
        if (!reachable.has(fid)) frames.delete(fid);
      }
    }

    return { topFrameId, topLoaderId, frames };
  }

  /** Resolves the current `loaderId` of a specific frame in its owning session. */
  async getFrameLoaderId(frameId: string, sessionId: string | undefined, signal?: AbortSignal): Promise<string | null> {
    const res = await this.send<{ readonly frameTree?: RawFrameNode }>(
      "Page.getFrameTree",
      {},
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 4_000,
      },
    );
    const find = (node: RawFrameNode | undefined): string | null => {
      if (node?.frame?.id === frameId) {
        return typeof node.frame.loaderId === "string" ? node.frame.loaderId : "";
      }
      if (Array.isArray(node?.childFrames)) {
        for (const child of node.childFrames) {
          const hit = find(child);
          if (hit !== null) return hit;
        }
      }
      return null;
    };
    return find(res.frameTree);
  }

  /** Returns the dedicated OOPIF session ID for a frame if one is attached. */
  getIframeSession(frameId: string): string | undefined {
    const sid = this.iframeSessions.get(frameId);
    return sid !== undefined && !this.detachedSessions.has(sid) ? sid : undefined;
  }

  /** Marks renderer as recovered after a new navigation or reload. */
  clearCrashedFlag(): void {
    this.crashed = false;
  }

  private markSessionDetached(sessionId: string): void {
    const toRemove = new Set<string>([sessionId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [childSid, info] of this.sessionParents) {
        if (!toRemove.has(childSid) && info.parentSessionId !== undefined && toRemove.has(info.parentSessionId)) {
          toRemove.add(childSid);
          expanded = true;
        }
      }
    }
    for (const sid of toRemove) {
      this.sessionParents.delete(sid);
      addBoundedSet(this.detachedSessions, sid, MAX_TRACKED_SESSIONS);
      for (const [frameId, mappedSid] of [...this.iframeSessions]) {
        if (mappedSid === sid) this.iframeSessions.delete(frameId);
      }
    }
  }

  private handleProtocolEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (this.disposed) return;

    if (method === "Target.attachedToTarget") {
      const childSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const targetInfo =
        typeof params.targetInfo === "object" && params.targetInfo !== null
          ? (params.targetInfo as Record<string, unknown>)
          : {};
      const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : "";
      const targetType = typeof targetInfo.type === "string" ? targetInfo.type : "";
      const waitingForDebugger = params.waitingForDebugger === true;

      if (childSessionId !== "") {
        this.detachedSessions.delete(childSessionId);
        if (this.sessionParents.size >= MAX_TRACKED_SESSIONS) {
          const oldest = this.sessionParents.keys().next().value;
          if (oldest !== undefined) this.sessionParents.delete(oldest);
        }
        this.sessionParents.set(childSessionId, {
          ...(sessionId !== undefined ? { parentSessionId: sessionId } : {}),
          targetId,
        });
        if (targetType === "iframe" && targetId !== "") {
          this.iframeSessions.set(targetId, childSessionId);
        }
        // Enable domains & ALWAYS resume child target in `finally` so paused OOPIFs never deadlock.
        void (async () => {
          try {
            if (targetType === "iframe") {
              await this.enableDomains(childSessionId);
            }
          } finally {
            if (waitingForDebugger && !this.disposed && !this.detachedSessions.has(childSessionId)) {
              void this.rawSend("Runtime.runIfWaitingForDebugger", {}, childSessionId, 3_000).catch(() => {});
            }
          }
        })();
      }
    } else if (method === "Target.detachedFromTarget") {
      const detachedSid = typeof params.sessionId === "string" ? params.sessionId : "";
      if (detachedSid !== "") this.markSessionDetached(detachedSid);
    } else if (method === "Target.targetDestroyed") {
      const destroyedTargetId = typeof params.targetId === "string" ? params.targetId : "";
      if (destroyedTargetId !== "") {
        for (const [sid, info] of [...this.sessionParents]) {
          if (info.targetId === destroyedTargetId) this.markSessionDetached(sid);
        }
        this.iframeSessions.delete(destroyedTargetId);
      }
    } else if (method === "Inspector.targetCrashed") {
      if (sessionId === undefined) this.crashed = true;
    } else if (method === "Inspector.targetReloadedAfterCrash") {
      if (sessionId === undefined) this.crashed = false;
    } else if (method === "Page.frameNavigated") {
      const frame =
        typeof params.frame === "object" && params.frame !== null ? (params.frame as Record<string, unknown>) : null;
      if (sessionId === undefined && frame !== null && (frame.parentId === undefined || frame.parentId === "")) {
        this.crashed = false;
        this.pendingDialog = null;
      }
    } else if (method === "Page.javascriptDialogOpening") {
      const rawType = typeof params.type === "string" ? params.type : "alert";
      const dialogType: PendingJsDialog["type"] =
        rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload" ? rawType : "alert";
      const dialog: PendingJsDialog = {
        url: typeof params.url === "string" ? params.url : "",
        message: typeof params.message === "string" ? params.message.slice(0, 1000) : "",
        type: dialogType,
        defaultPrompt: typeof params.defaultPrompt === "string" ? params.defaultPrompt.slice(0, 500) : "",
        openedAt: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      this.pendingDialog = dialog;
      for (const waiter of [...this.dialogWaiters]) {
        waiter(dialog);
      }
      if (this.autoDismissUnwatchedDialogs && this.dialogWaiters.size === 0) {
        void this.handleDialog({ accept: dialogType === "beforeunload" }).catch(() => {});
      }
    } else if (method === "Page.javascriptDialogClosed") {
      this.pendingDialog = null;
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(method, params, sessionId);
      } catch (error) {
        this.logWarn("CDP event listener threw", {
          method,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.activeTimers) clearTimeout(timer);
    this.activeTimers.clear();
    this.listeners.clear();
    this.dialogWaiters.clear();
    this.iframeSessions.clear();
    this.sessionParents.clear();
    this.detachedSessions.clear();
    this.pendingDialog = null;

    if (!this.wc.isDestroyed()) {
      this.wc.debugger.removeListener("message", this.onMessageBound);
      this.wc.debugger.removeListener("detach", this.onDetachBound);
      if (this.wc.debugger.isAttached()) {
        try {
          this.wc.debugger.detach();
        } catch {
          // Ignore detach race on shutdown.
        }
      }
    }
    this.attached = false;
  }
}
