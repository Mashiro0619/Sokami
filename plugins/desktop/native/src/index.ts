// Desktop plugin `native`: system capabilities that need a window. Provides ctx.native.

import type { Context } from "@deepseek-ai/cordis";
import { createStore, type Store } from "@sokami/store";
import {
  DEFAULT_TRAY_PREFS,
  DEFAULT_UPDATE_STATE,
  type ListenerEntry,
  type NativeBridge,
  type NativeNotificationClickEvent,
  NativeService,
  type SystemTheme,
  type TrayPrefs,
  type UpdateState,
} from "./service.ts";

export type {
  AppLocale,
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
  ChangeHomeOptions,
  CloseBehavior,
  DialogFileFilter,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
  InstallMode,
  NativeActivityCounts,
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
  ThemeBaseColor,
  TrayPrefs,
  UpdateState,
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

/** Subscribes to system theme, tray, update & notification events, reads initial snapshots, then provides the service. */
export async function apply(ctx: Context, link: NativeLink): Promise<void> {
  const { bridge } = link;
  const logger = ctx.logger;
  let themeStore: Store<SystemTheme> | undefined;
  let earlyTheme: SystemTheme | undefined;
  let trayStore: Store<TrayPrefs> | undefined;
  let earlyTray: TrayPrefs | undefined;
  let updateStore: Store<UpdateState> | undefined;
  let earlyUpdate: UpdateState | undefined;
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
  if (bridge.tray !== undefined) {
    const trayBridge = bridge.tray;
    ctx.effect(() =>
      trayBridge.onPrefsChanged((value) => {
        if (trayStore === undefined) {
          earlyTray = value;
          return;
        }
        const prev = trayStore.getSnapshot();
        if (prev.closeBehavior !== value.closeBehavior || prev.alwaysShow !== value.alwaysShow) {
          trayStore.set(value);
        }
      }),
    );
  }
  if (bridge.update !== undefined) {
    const updateBridge = bridge.update;
    ctx.effect(() =>
      updateBridge.onStateChanged((value) => {
        if (updateStore === undefined) {
          earlyUpdate = value;
          return;
        }
        updateStore.set(value);
      }),
    );
  }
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

  const [initialTheme, initialTray, initialUpdate] = await Promise.all([
    bridge.theme.system(),
    bridge.tray
      ? bridge.tray.getPrefs().catch((error: unknown) => {
          logger.warn("failed to read initial tray prefs", { error });
          return DEFAULT_TRAY_PREFS;
        })
      : Promise.resolve(DEFAULT_TRAY_PREFS),
    bridge.update
      ? bridge.update.getState().catch((error: unknown) => {
          logger.warn("failed to read initial update state", { error });
          return DEFAULT_UPDATE_STATE;
        })
      : Promise.resolve(DEFAULT_UPDATE_STATE),
  ]);
  // A change that arrived while the query was in flight is newer than its result.
  themeStore = createStore(earlyTheme ?? initialTheme);
  trayStore = createStore(earlyTray ?? initialTray);
  updateStore = createStore(earlyUpdate ?? initialUpdate);

  new NativeService(ctx, {
    appVersion: link.appVersion,
    bridge,
    systemTheme: themeStore,
    trayPrefs: trayStore,
    updateState: updateStore,
    notificationClickListeners,
  });
}
