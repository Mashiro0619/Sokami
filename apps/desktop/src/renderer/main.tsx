// The renderer entry: shows the startup view, assembles the desktop plugins, and removes the view or shows the failure.

import "./style.css";
import "./zod-csp.ts";
import { Context } from "@deepseek-ai/cordis";
import { isSokamiError } from "@sokami/contracts";
import * as connection from "@sokami/desktop-connection";
import * as native from "@sokami/desktop-native";
// Type only: it brings in the declaration of ctx.slots.
import type {} from "@sokami/desktop-slots";
import {
  assemble,
  PROFILE_INVALID,
  profilePatchSectionSchema,
  type ResolvedEntry,
  resolveProfile,
} from "@sokami/profile-desktop";
import desktopEntries from "@sokami/profile-desktop/desktop";
import { UiProvider } from "@sokami/ui-desktop/composed/ui-provider";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { SokamiBridge } from "../shared/bridge.ts";
import { attachExternalDesktopPlugins } from "./external-plugins.ts";
import {
  decideStartup,
  type LogLine,
  STARTUP_TIMEOUT_MS,
  type StartupFailure,
  type StartupInput,
  toReport,
} from "./startup.ts";
import { t } from "./strings.ts";
import { StartupFailureView, StartupView } from "./views.tsx";

declare global {
  interface Window {
    /** Exposed by the preload. This file is the only place in the page that reads it. */
    readonly sokami: SokamiBridge;
  }
}

const bridge = window.sokami;
// Hidden Chromium pages can queue scroll and animation events until the next paint.
// Initialise before the first render, including when a hidden window reloads.
function syncWindowVisibility(): void {
  document.documentElement.toggleAttribute("data-window-hidden", document.hidden);
}
syncWindowVisibility();
document.addEventListener("visibilitychange", syncWindowVisibility);

// Before anything renders, so the first paint already has the theme, palette & locale chosen for this window.
document.documentElement.classList.toggle("dark", bridge.boot.theme === "dark");
{
  const validBaseColors = new Set(["neutral", "stone", "zinc", "mauve", "olive", "mist", "taupe"]);
  let reloadBaseColor: string | null = null;
  let reloadLocale: string | null = null;
  try {
    reloadBaseColor = sessionStorage.getItem("sokami:baseColor");
    reloadLocale = sessionStorage.getItem("sokami:locale");
  } catch {
    // Ignore storage unavailability inside sandboxed error states.
  }
  const bootBaseColor =
    reloadBaseColor !== null && validBaseColors.has(reloadBaseColor)
      ? reloadBaseColor
      : (bridge.boot.baseColor ?? "neutral");
  if (bootBaseColor === "neutral") delete document.documentElement.dataset.baseColor;
  else document.documentElement.dataset.baseColor = bootBaseColor;
  const bootLocale =
    reloadLocale === "en-US" || reloadLocale === "zh-CN" ? reloadLocale : (bridge.boot.locale ?? "zh-CN");
  document.documentElement.lang = bootLocale;
}

function container(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`index.html has no #${id} container`);
  return element;
}

const bootElement = container("boot");
let bootRoot = createRoot(bootElement);

function render(view: ReactNode): void {
  const labels = {
    details: t("failure.details"),
    copy: t("failure.copy"),
    copied: t("failure.copied"),
    copyFailed: t("failure.actionFailed"),
  };
  bootRoot.render(<UiProvider labels={labels}>{view}</UiProvider>);
}

const known: Omit<StartupInput, "handshakeDone" | "log"> = {
  appVersion: bridge.boot.appVersion,
  hostStatus: undefined,
  patchError: undefined,
  assembly: undefined,
  mounted: [],
  hasSlots: false,
  root: undefined,
  timedOut: false,
  entryError: undefined,
};
let ctx: Context | undefined;
/** Set once the failure view is up; nothing that arrives later changes it. */
let shown: StartupFailure | undefined;
/** Set once the startup view is gone and the interface is the plugins'. */
let handedOver = false;
let stopWatching: (() => void) | undefined;

/** The page's buffered warnings and errors: the desktop logger never activates when the handshake fails. */
function bufferedLog(): LogLine[] {
  if (ctx === undefined) return [];
  const lines: LogLine[] = [];
  for (const message of ctx.logger.buffer) {
    if (message.type !== "warn" && message.type !== "error") continue;
    const first: unknown = message.args[0];
    lines.push({
      level: message.type,
      name: message.name,
      msg: first instanceof Error ? first.message : String(first),
    });
  }
  return lines;
}

/** Makes sure a fresh attempt has a Host to talk to, then starts over with a new page and a new context. */
async function retry(failure: StartupFailure): Promise<void> {
  if (failure.restartHost) {
    await bridge.forceRestartHost();
  } else {
    const status = await bridge.host.status();
    if (status.state === "exited") await bridge.host.restart();
  }
  window.location.reload();
}

const SAFE_MODE_RETRY_KEY = "sokami:safe-mode-retry";

/** Restarts the Host in one-shot safe mode (external plugins disabled), then reloads the page. */
async function retrySafeMode(): Promise<void> {
  await bridge.forceRestartHost({ disablePlugins: true });
  try {
    sessionStorage.setItem(SAFE_MODE_RETRY_KEY, "1");
  } catch {
    // Ignore storage unavailability inside sandboxed error states.
  }
  window.location.reload();
}

function settle(): void {
  clearTimeout(timer);
  stopWatching?.();
}

/** Shows the failure view when what is known so far amounts to a failure. */
function evaluate(): void {
  if (shown !== undefined) return;
  const failure = decideStartup({ ...known, handshakeDone: ctx?.get("host") !== undefined, log: bufferedLog() });
  if (failure === undefined) return;
  shown = failure;
  settle();
  if (handedOver) {
    // The root component failed while running: the container comes back with a root of its own.
    bootElement.hidden = false;
    bootRoot = createRoot(bootElement);
  }
  let retriedSafeMode = false;
  try {
    retriedSafeMode = sessionStorage.getItem(SAFE_MODE_RETRY_KEY) === "1";
  } catch {
    // Ignore storage unavailability.
  }
  const canOfferSafeMode = bridge.boot.hasExternalPlugins && !bridge.boot.safeMode && !retriedSafeMode;
  render(
    <StartupFailureView
      failure={failure}
      onRetry={() => retry(failure)}
      {...(canOfferSafeMode ? { onRetrySafeMode: retrySafeMode } : {})}
      onOpenLogs={() => bridge.native.shell.openFolder("logs")}
    />,
  );
  const reason = t(failure.reason.key, failure.reason.params);
  console.error(`${reason}\n${failure.details}`);
  // The main process writes it to its log, so "open logs folder" leads to this failure.
  bridge.reportStartupFailure(toReport(reason, failure.details)).catch((error: unknown) => console.error(error));
}

render(<StartupView />);
const timer = setTimeout(() => {
  known.timedOut = true;
  evaluate();
}, STARTUP_TIMEOUT_MS);

async function start(): Promise<void> {
  try {
    stopWatching = bridge.host.onStatus((status) => {
      known.hostStatus = status;
      evaluate();
    });
    known.hostStatus = await bridge.host.status();
    evaluate();
    if (shown !== undefined) return;

    let patch: unknown;
    try {
      patch = await bridge.profilePatch();
    } catch (error) {
      known.patchError = error instanceof Error ? error.message : String(error);
      evaluate();
      return;
    }
    // The main process has checked the patch already; this is the page's own boundary.
    const section = profilePatchSectionSchema.parse(patch);
    let fromProfile: ResolvedEntry[];
    try {
      fromProfile = resolveProfile(desktopEntries, section, "desktop");
    } catch (error) {
      if (!isSokamiError(error) || error.code !== PROFILE_INVALID) throw error;
      known.patchError = error.message;
      evaluate();
      return;
    }

    ctx = new Context();
    const fixed: ResolvedEntry[] = [
      { id: "native", plugin: native, config: { appVersion: bridge.boot.appVersion, bridge: bridge.native } },
      { id: "connection", plugin: connection, config: { appVersion: bridge.boot.appVersion, bridge: bridge.host } },
    ];
    const entries = [...fixed, ...fromProfile];
    const { result } = await assemble(ctx, entries);
    known.assembly = result;
    known.mounted = entries.map((entry) => entry.id);
    const slots = ctx.get("slots");
    known.hasSlots = slots !== undefined;
    if (slots === undefined) {
      evaluate();
      return;
    }
    const undeclared = slots.reportUndeclared();
    const onRoot = (): void => {
      known.root = { ...slots.rootStatus.getSnapshot(), undeclared };
      if (handedOver) {
        // Everything else after the handover belongs to the plugins; a Host that exits is the shell's banner.
        if (known.root.state === "failed") evaluate();
        return;
      }
      evaluate();
      if (shown !== undefined || known.root.state !== "mounted") return;
      // `mounted` is published in a layout effect, before the frame is painted: no blank frame in between.
      handedOver = true;
      settle();
      bootRoot.unmount();
      bootElement.hidden = true;
      if (ctx !== undefined) attachExternalDesktopPlugins(ctx);
    };
    // The subscription lives as long as the page does.
    slots.rootStatus.subscribe(onRoot);
    onRoot();
  } catch (error) {
    known.entryError = error;
    evaluate();
  }
}

void start();
