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
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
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
  RelaunchOptions,
  SaveBinaryFileOptions,
  SaveTextFileOptions,
  StageArtifactRequest,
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

/** Subscribes to system theme & notification events, reads the initial theme, then provides the service. */
export async function apply(ctx: Context, link: NativeLink): Promise<void> {
  const { bridge } = link;
  const logger = ctx.logger;
  let themeStore: Store<SystemTheme> | undefined;
  let earlyTheme: SystemTheme | undefined;
  const notificationClickListeners = new Set<ListenerEntry<NativeNotificationClickEvent>>();

  ctx.effect(() =>
    bridge.theme.onSystemChange((value) => {
      if (themeStore === undefined) {
        earlyTheme = value;
        return;
      }
      if (!Object.is(themeStore.getSnapshot(), value)) themeStore.set(value);
    }),
  );
  ctx.effect(() =>
    bridge.notifications.onClicked((event) => {
      for (const entry of [...notificationClickListeners]) {
        try {
          entry.listener(event);
        } catch (error) {
          logger.error("native listener failed", { event: "notificationClick", plugin: entry.owner, error });
        }
      }
    }),
  );

  const initialTheme = await bridge.theme.system();
  // A change that arrived while the query was in flight is newer than its result.
  themeStore = createStore(earlyTheme ?? initialTheme);

  new NativeService(ctx, {
    appVersion: link.appVersion,
    bridge,
    systemTheme: themeStore,
    notificationClickListeners,
  });
}
