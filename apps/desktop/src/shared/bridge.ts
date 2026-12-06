// The type of `window.sokami`, shared by the preload that builds it and the renderer entry that reads it.

import type { ConnectionBridge } from "@sokami/desktop-connection";
import type { AppLocale, NativeBridge, ThemeBaseColor } from "@sokami/desktop-native";

/** The one object the preload exposes to the page. */
export interface SokamiBridge {
  /** Start-up data that is readable synchronously. */
  readonly boot: {
    readonly appVersion: string;
    readonly theme: "light" | "dark";
    readonly baseColor?: ThemeBaseColor;
    readonly locale?: AppLocale;
    readonly safeMode: boolean;
    readonly hasExternalPlugins: boolean;
  };
  /** The `desktop` section of the user patch. Rejects in a run where the main process could not read the patch. */
  profilePatch(): Promise<unknown>;
  /** Hands the reason and details of the startup failure view to the main process for its log. */
  reportStartupFailure(report: { reason: string; details: string }): Promise<void>;
  /**
   * Ends a Host that runs but does not answer, then starts a new one. Only the startup failure view calls it;
   * everything else restarts an exited Host through `host.restart()`.
   */
  forceRestartHost(options?: { readonly disablePlugins?: boolean }): Promise<void>;
  readonly host: ConnectionBridge;
  readonly native: NativeBridge;
}
