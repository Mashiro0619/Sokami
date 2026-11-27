// Windows-safe native OS notifications controller: keeps strong references until click/close so V8 GC never drops handlers.

import { createHash } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { NativeNotificationPayload } from "../shared/ipc.ts";

/** Hard bound on retained `Notification` instances so aged Action Center toasts never leak over long uptime. */
export const MAX_ACTIVE_NOTIFICATIONS = 50;

export interface NotificationLike {
  on(event: "click" | "close" | "failed", listener: () => void): void;
  show(): void;
  close(): void;
}

export interface NotificationFactory {
  isSupported(): boolean;
  create(options: { title: string; body: string; silent: boolean }): NotificationLike;
}

export interface NotificationController {
  show(payload: NativeNotificationPayload): boolean;
  dispose(): void;
}

export interface NotificationControllerOptions {
  getWindow():
    | Pick<BrowserWindow, "isDestroyed" | "isMinimized" | "restore" | "show" | "focus" | "flashFrame">
    | undefined;
  onClicked(event: { tag: string; sessionId?: string }): void;
  factory: NotificationFactory;
  maxActive?: number;
}

/** Creates a notification manager that tracks active Electron `Notification` instances safely. */
export function createNotificationController(options: NotificationControllerOptions): NotificationController {
  const { factory } = options;
  const maxActive = Math.max(1, options.maxActive ?? MAX_ACTIVE_NOTIFICATIONS);
  const active = new Map<string, NotificationLike>();

  const closeQuietly = (instance: NotificationLike): void => {
    try {
      instance.close();
    } catch {
      // Ignore close error on already dismissed toast.
    }
  };

  return {
    show(payload) {
      if (!factory.isSupported()) return false;
      const hashTag = createHash("sha256").update(payload.tag).digest("hex").slice(0, 16);
      const prev = active.get(hashTag);
      if (prev !== undefined) {
        closeQuietly(prev);
        active.delete(hashTag);
      }

      while (active.size >= maxActive) {
        const oldestKey = active.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = active.get(oldestKey);
        active.delete(oldestKey);
        if (oldest !== undefined) closeQuietly(oldest);
      }

      const instance = factory.create({
        title: payload.title,
        body: payload.body,
        silent: payload.silent ?? false,
      });

      const release = (): void => {
        if (active.get(hashTag) === instance) active.delete(hashTag);
      };

      instance.on("click", () => {
        release();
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
      });
      instance.on("close", release);
      instance.on("failed", release);

      active.set(hashTag, instance);
      instance.show();
      return true;
    },

    dispose() {
      for (const instance of active.values()) {
        closeQuietly(instance);
      }
      active.clear();
    },
  };
}
