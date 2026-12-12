// The root component: title bar, connection banner, the view area and the one Toaster.

import { Toaster } from "@sokami/ui-desktop/components/sonner";
import { UiProvider } from "@sokami/ui-desktop/composed/ui-provider";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { useLayoutEffect, useMemo, useRef } from "react";
import { bannerOf } from "../banner.ts";
import type { RootProps } from "../entries.ts";
import { ConnectionBanner } from "./connection-banner.tsx";

/** The title bar's content stays clear of the system buttons; 138px is the fallback width of their area. */
const TITLEBAR_PADDING_RIGHT =
  "calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 138px)))";

/** The window's frame. It fills the viewport and never scrolls; scrolling happens inside the regions. */
export function ShellRoot({
  t,
  useView,
  useNarrow,
  useConnection,
  useStore,
  onRestart,
  onReload,
  onWorkbenchShown,
  stageArtifact,
  releaseArtifact,
  renderSlot,
}: RootProps) {
  const view = useView();
  const narrow = useNarrow();
  const connection = useConnection();
  const restart = useStore((state) => state.restart);
  const restartError = useStore((state) => state.restartError);
  const banner = bannerOf(connection, restart, restartError);
  const labels = useMemo(
    () => ({
      details: t("shell.ui.details"),
      copy: t("shell.ui.copy"),
      copied: t("shell.ui.copied"),
      copyFailed: t("shell.ui.copyFailed"),
    }),
    [t],
  );

  // Focus is the browser's, not React state: it goes back once the workbench is no longer inert.
  const shown = useRef(view);
  useLayoutEffect(() => {
    if (view === "workbench" && shown.current !== "workbench") onWorkbenchShown();
    shown.current = view;
  }, [view, onWorkbenchShown]);

  const onWorkbench = view === "workbench";
  return (
    <UiProvider labels={labels} stageArtifact={stageArtifact} releaseArtifact={releaseArtifact}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-sidebar text-sm text-foreground">
        <header
          className="flex h-8 shrink-0 items-center pl-3 text-sidebar-foreground select-none [-webkit-app-region:drag] [[data-window-focused=false]_&]:bg-background [[data-window-focused=false]_&]:text-muted-foreground"
          style={{ paddingRight: TITLEBAR_PADDING_RIGHT }}
        >
          <div className="flex items-center gap-1 [-webkit-app-region:no-drag]">
            {renderSlot("shell.titlebar.start", { view, narrow })}
          </div>
          <div className="min-w-0 flex-1">
            <span className="ml-2 hidden text-xs [[data-window-focused=false]_&]:inline">
              {t("shell.titlebar.inactive")}
            </span>
          </div>
          <div className="mr-2 flex items-center gap-1 [-webkit-app-region:no-drag]">
            {renderSlot("shell.titlebar.end", { view, narrow })}
          </div>
        </header>
        {banner === null ? null : <ConnectionBanner banner={banner} t={t} onRestart={onRestart} onReload={onReload} />}
        <div className="relative min-h-0 flex-1">
          {/*
            Always mounted: coming back from another view finds it as it was left. Hidden with the opacity and
            not with the visibility: an element that transitions every property (`transition-all`, as the
            buttons do) is still hidden when the focus is given back to it, and cannot take it.
          */}
          <div className={cn("absolute inset-0", !onWorkbench && "opacity-0")} inert={!onWorkbench}>
            {renderSlot("shell.view", { narrow }, { key: "workbench" })}
          </div>
          {onWorkbench ? null : (
            <div className="absolute inset-0 bg-background">{renderSlot("shell.view", { narrow }, { key: view })}</div>
          )}
        </div>
      </div>
      {renderSlot("shell.overlay", { narrow })}
      <Toaster />
    </UiProvider>
  );
}
