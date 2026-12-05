// Quiet sidebar footer banner rendered only when an update is available, downloading, or ready to install.

import { Button } from "@sokami/ui-desktop/components/button";
import { ArrowDownToLine, RefreshCw } from "lucide-react";
import type { UpdateBannerProps } from "../entries.ts";

/** Stays completely hidden during `unsupported`, `idle`, `checking`, and `error` states. */
export function UpdateSidebarBanner({ t, useUpdateState, onOpenAbout, dismissSidebar }: UpdateBannerProps) {
  const state = useUpdateState();
  if (state.status !== "available" && state.status !== "downloading" && state.status !== "ready") {
    return null;
  }

  const label =
    state.status === "ready"
      ? t("shell.about.updateBannerReady", { version: state.version })
      : state.status === "downloading"
        ? t("shell.about.updateBannerDownloading", { version: state.version, percent: state.percent })
        : t("shell.about.updateBannerAvailable", { version: state.version });

  const handleClick = (): void => {
    dismissSidebar();
    onOpenAbout();
  };

  return (
    <div className="pb-1">
      <Button
        variant="outline"
        size="sm"
        className="h-auto w-full flex-col items-stretch gap-1.5 px-2.5 py-2 text-left font-normal"
        onClick={handleClick}
      >
        <span className="flex items-center gap-2 text-xs font-medium text-foreground">
          {state.status === "ready" ? (
            <RefreshCw className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <ArrowDownToLine className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          )}
          <span className="truncate">{label}</span>
        </span>
        {state.status === "downloading" ? (
          // Use phrasing-content spans inside `<button>` (valid HTML); button text already announces percentage.
          <span aria-hidden="true" className="relative block h-1 w-full overflow-hidden rounded-full bg-muted">
            <span
              className="block h-full bg-primary transition-[width] duration-150"
              style={{ width: `${Math.max(0, Math.min(100, state.percent))}%` }}
            />
          </span>
        ) : null}
      </Button>
    </div>
  );
}
