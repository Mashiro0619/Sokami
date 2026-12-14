// Windows-safe native OS notifications controller: keeps strong references until click/close so V8 GC never drops handlers.

import { createHash } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { NativeNotificationPayload } from "../shared/ipc.ts";

/** Hard bound on retained `Notification` instances so unread Action Center toasts stay strictly bounded. */
export const MAX_ACTIVE_NOTIFICATIONS = 20;
const MAX_RECENT_EVENTS = 1024;
const MAX_PENDING_EVENTS = 128;
const FOCUS_WAIT_MS = 250;

type NotificationWindow = Pick<BrowserWindow, "id" | "isDestroyed" | "isFocused" | "flashFrame">;
interface Candidate {
  readonly window: NotificationWindow;
  readonly visible: boolean;
  readonly flash: boolean;
  readonly resolve: (show: boolean) => void;
}

export interface NotificationLike {
  on(event: "click" | "close" | "failed", listener: () => void): void;
  removeListener(event: "click" | "close" | "failed", listener: () => void): void;
  show(): void;
  close(): void;
}

export interface NotificationFactory {
  isSupported(): boolean;
  create(options: { tag?: string; title: string; body: string; silent: boolean }): NotificationLike;
  dispose?(): void;
}

export interface NotificationController {
  claim(window: NotificationWindow, eventKey: string, visible: boolean, flash: boolean): Promise<boolean>;
  show(payload: NativeNotificationPayload): boolean;
  dispose(): void;
}

export interface NotificationControllerOptions {
  getWindow(): (NotificationWindow & Pick<BrowserWindow, "isMinimized" | "restore" | "show" | "focus">) | undefined;
  onClicked(event: { tag: string; sessionId?: string }): void;
  factory: NotificationFactory;
  maxActive?: number;
}

/** Creates a notification manager that tracks active Electron `Notification` instances safely. */
export function createNotificationController(options: NotificationControllerOptions): NotificationController {
  const { factory } = options;
  const maxActive = Math.max(1, options.maxActive ?? MAX_ACTIVE_NOTIFICATIONS);
  const active = new Map<string, () => void>();
  const pending = new Map<string, { candidates: Map<number, Candidate>; timer: ReturnType<typeof setTimeout> }>();
  const recent = new Set<string>();
  let disposed = false;

  // The focused window may receive the Host event after a background window. Wait only in
  // that case, and never depend on a frozen or closing renderer to complete the election.
  function decide(eventKey: string, expired = false): void {
    const entry = pending.get(eventKey);
    if (!entry) return;
    const current = options.getWindow();
    const foreground = current && !current.isDestroyed() && current.isFocused() ? current : undefined;
    const vote = foreground && entry.candidates.get(foreground.id);
    if (foreground && !vote && !expired) return;
    clearTimeout(entry.timer);
    pending.delete(eventKey);
    const chosen = vote ?? Array.from(entry.candidates.values()).find((c) => !c.window.isDestroyed());
    if (chosen) {
      recent.add(eventKey);
      if (recent.size > MAX_RECENT_EVENTS) {
        const oldest = recent.values().next().value;
        if (oldest !== undefined) recent.delete(oldest);
      }
    }
    for (const candidate of entry.candidates.values()) {
      candidate.resolve(candidate === chosen && !vote?.visible);
    }
    if (chosen?.flash && !foreground) {
      const target = current && !current.isDestroyed() ? current : chosen.window;
      target.flashFrame(true);
    }
  }

  const closeQuietly = (instance: NotificationLike): void => {
    try {
      instance.close();
    } catch {
      // Ignore close error on already dismissed toast.
    }
  };

  return {
    claim(window, eventKey, visible, flash) {
      if (disposed || window.isDestroyed() || recent.has(eventKey)) return Promise.resolve(false);
      let entry = pending.get(eventKey);
      if (!entry) {
        if (pending.size >= MAX_PENDING_EVENTS) {
          const oldest = pending.keys().next().value;
          if (oldest !== undefined) decide(oldest, true);
        }
        entry = { candidates: new Map(), timer: setTimeout(() => decide(eventKey, true), FOCUS_WAIT_MS) };
        pending.set(eventKey, entry);
      }
      if (entry.candidates.has(window.id)) return Promise.resolve(false);
      const { promise, resolve } = Promise.withResolvers<boolean>();
      entry.candidates.set(window.id, { window, visible, flash, resolve });
      decide(eventKey);
      return promise;
    },
    show(payload) {
      if (disposed || !factory.isSupported()) return false;
      const hashTag = createHash("sha256").update(payload.tag).digest("hex").slice(0, 16);
      active.get(hashTag)?.();

      while (active.size >= maxActive) {
        const oldestKey = active.keys().next().value;
        if (oldestKey === undefined) break;
        active.get(oldestKey)?.();
      }

      const instance = factory.create({
        tag: hashTag,
        title: payload.title,
        body: payload.body,
        silent: payload.silent ?? false,
      });

      let failed = false;
      function release(): boolean {
        if (active.get(hashTag) !== dismiss) return false;
        active.delete(hashTag);
        instance.removeListener("click", click);
        instance.removeListener("close", release);
        instance.removeListener("failed", fail);
        return true;
      }
      function dismiss(): void {
        if (release()) closeQuietly(instance);
      }
      function fail(): void {
        failed = true;
        release();
      }
      function click(): void {
        if (!release() || disposed) return;
        const win = options.getWindow();
        if (win !== undefined && !win.isDestroyed()) {
          win.flashFrame(false);
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
        options.onClicked({
          tag: payload.tag,
          ...(payload.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
        });
      }

      active.set(hashTag, dismiss);
      try {
        instance.on("click", click);
        instance.on("close", release);
        instance.on("failed", fail);
        instance.show();
        return !failed;
      } catch (error) {
        dismiss();
        throw error;
      }
    },

    dispose() {
      disposed = true;
      for (const { candidates, timer } of pending.values()) {
        clearTimeout(timer);
        for (const candidate of candidates.values()) candidate.resolve(false);
      }
      pending.clear();
      recent.clear();
      for (const dismiss of active.values()) dismiss();
      factory.dispose?.();
    },
  };
}
