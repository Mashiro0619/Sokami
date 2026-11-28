// Desktop plugin `native`: system capabilities that need a window. Provides ctx.native.

import type { Context } from "@deepseek-ai/cordis";
import { createStore, type Store } from "@sokami/store";
import {
  type ListenerEntry,
  type NativeBridge,
  type NativeNotificationClickEvent,
  NativeService,
  type SystemTheme,
} from "./service.ts";

export type {
  ChangeHomeOptions,
  DialogFileFilter,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
  NativeBridge,
  NativeNotificationClickEvent,
  NativeNotificationPayload,
  NativePaths,
  NativeService,
  OpenInIdeRequest,
  PickFilesOptions,
  SaveTextFileOptions,
  SystemFont,
  SystemTheme,
} from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    native: NativeService;
  }
}

/** The runtime object the renderer entry hands over when it mounts this plugin. */
export interface NativeLink {
  /** `window.sokami.boot.appVersion`. */
  readonly appVersion: string;
  /** `window.sokami.native`. */
  readonly bridge: NativeBridge;
}

export const name = "native";

/** A value mirrored from the main process: unknown until the first report or the initial query settles. */
interface Mirror<T> {
  store: Store<T> | undefined;
  /** The latest value reported before the store existed. */
  early: { value: T } | undefined;
  readonly listeners: Set<ListenerEntry<T>>;
}

/** Subscribes to both change events, waits for both initial values, then provides the service. */
export async function apply(ctx: Context, link: NativeLink): Promise<void> {
  const { bridge } = link;
  const logger = ctx.logger;
  const maximized: Mirror<boolean> = { store: undefined, early: undefined, listeners: new Set() };
  const systemTheme: Mirror<SystemTheme> = { store: undefined, early: undefined, listeners: new Set() };
  const notificationClickListeners = new Set<ListenerEntry<NativeNotificationClickEvent>>();

  function report<T>(mirror: Mirror<T>, event: "maximized" | "systemTheme", value: T): void {
    if (mirror.store === undefined) {
      mirror.early = { value };
      return;
    }
    if (Object.is(mirror.store.getSnapshot(), value)) return;
    // The source first, so listeners already read the new value from it.
    mirror.store.set(value);
    for (const entry of [...mirror.listeners]) {
      try {
        entry.listener(value);
      } catch (error) {
        logger.error("native listener failed", { event, plugin: entry.owner, error });
      }
    }
  }

  // One listener per event on the bridge; plugin listeners hang off the two sets.
  ctx.effect(() => bridge.window.onMaximizedChange((value) => report(maximized, "maximized", value)));
  ctx.effect(() => bridge.theme.onSystemChange((value) => report(systemTheme, "systemTheme", value)));
  if (bridge.notifications !== undefined) {
    const notifications = bridge.notifications;
    ctx.effect(() =>
      notifications.onClicked((event) => {
        for (const entry of [...notificationClickListeners]) {
          try {
            entry.listener(event);
          } catch (error) {
            logger.error("native listener failed", { event: "notificationClick", plugin: entry.owner, error });
          }
        }
      }),
    );
  }

  const [isMaximized, theme] = await Promise.all([bridge.window.isMaximized(), bridge.theme.system()]);
  // A change that arrived while the query was in flight is newer than its result.
  maximized.store = createStore(maximized.early === undefined ? isMaximized : maximized.early.value);
  systemTheme.store = createStore(systemTheme.early === undefined ? theme : systemTheme.early.value);

  new NativeService(ctx, {
    appVersion: link.appVersion,
    bridge,
    maximized: maximized.store,
    systemTheme: systemTheme.store,
    maximizedListeners: maximized.listeners,
    systemThemeListeners: systemTheme.listeners,
    notificationClickListeners,
  });
}
