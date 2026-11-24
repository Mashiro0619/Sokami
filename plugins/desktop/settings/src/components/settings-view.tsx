// The settings view: the directory of pages on the left, the current page on the right.

import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ArrowLeft } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef } from "react";
import type { SettingsViewProps } from "../entries.ts";
import { pageIcons } from "../icons.ts";

const TAB_ID = "sokami-settings-tab-";
const PANEL_ID = "sokami-settings-panel";

/** A top-level view. The directory never depends on the Host; a page is only rendered once the settings are read. */
export function SettingsView({
  t,
  usePages,
  useStatus,
  useLoadError,
  useClose,
  useStore,
  actions,
  onClose,
  onRetry,
  renderSlot,
}: SettingsViewProps) {
  const pages = usePages();
  const status = useStatus();
  const loadError = useLoadError();
  const close = useClose();
  const wanted = useStore((state) => state.page);
  // The page on display is computed, not stored: an unknown key falls back to the first page.
  const page = pages.find((item) => item.key === wanted) ?? pages[0];
  const slowRead = useLasting(status === "loading");

  const root = useRef<HTMLDivElement>(null);
  const directory = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  // Focus is the browser's: when the view appears it goes to the current item of the directory. A page that
  // took it while mounting keeps it: the command that opened the view asked for that place.
  useEffect(() => {
    if (root.current?.contains(document.activeElement) === true) return;
    const current = directory.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    (current ?? back.current)?.focus();
  }, []);

  const onDirectoryKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = pages.findIndex((item) => item.key === page?.key);
    const target =
      event.key === "ArrowDown"
        ? index + 1
        : event.key === "ArrowUp"
          ? index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? pages.length - 1
              : null;
    if (target === null) return;
    // Handled here: the key is not dispatched as a command.
    event.preventDefault();
    const next = pages[Math.min(pages.length - 1, Math.max(0, target))];
    if (next === undefined) return;
    actions.showPage(next.key);
    document.getElementById(TAB_ID + next.key)?.focus();
  };

  const [closeKey] = close.keys;
  const closeTitle = close.title ?? t("settings.command.close");
  const title = page === undefined ? null : t(page.meta.title);
  return (
    <div ref={root} className="flex size-full">
      <div className="flex w-60 shrink-0 flex-col gap-4 bg-sidebar p-2 text-sidebar-foreground">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                ref={back}
                variant="ghost"
                className="w-full shrink-0 justify-start gap-2 px-2 font-normal text-sidebar-foreground/80"
                onClick={onClose}
              />
            }
          >
            <ArrowLeft />
            {t("settings.view.back")}
          </TooltipTrigger>
          <TooltipContent side="right">
            {closeKey === undefined ? closeTitle : t("settings.view.commandHint", { title: closeTitle, key: closeKey })}
          </TooltipContent>
        </Tooltip>
        <div
          ref={directory}
          role="tablist"
          aria-orientation="vertical"
          aria-label={t("settings.view.label")}
          className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"
          onKeyDown={onDirectoryKeyDown}
        >
          {pages.map((item) => {
            const Icon = pageIcons[item.meta.icon];
            const selected = item.key === page?.key;
            const label = t(item.meta.title);
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                id={TAB_ID + item.key}
                aria-selected={selected}
                aria-controls={PANEL_ID}
                // One stop for the whole directory; the arrow keys move inside it.
                tabIndex={selected ? 0 : -1}
                title={label}
                className={cn(
                  "flex h-8 shrink-0 items-center gap-2 rounded-md border border-transparent px-2 text-left text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
                  selected
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-sidebar-foreground/80 hover:bg-muted",
                )}
                onClick={() => actions.showPage(item.key)}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 truncate">{label}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div
        // A new page starts at the top: the scroll container is the page's.
        key={page?.key ?? ""}
        id={PANEL_ID}
        role="tabpanel"
        aria-labelledby={page === undefined ? undefined : TAB_ID + page.key}
        className="min-w-0 flex-1 overflow-y-auto border-t border-l border-border bg-background"
      >
        <div className="mx-auto box-content max-w-180 px-8 pt-10 pb-12">
          {page === undefined || title === null ? (
            <p className="text-muted-foreground">{t("settings.view.empty")}</p>
          ) : (
            <>
              <h1 className="text-xl">{title}</h1>
              <div className="mt-6">
                {status === "ready" ? renderSlot("settings.page", {}, { key: page.key }) : null}
                {slowRead ? (
                  <p role="status" className="flex items-center gap-2 text-muted-foreground">
                    <Spinner />
                    {t("settings.view.loading")}
                  </p>
                ) : null}
                {status === "failed" ? (
                  <div role="alert" className="flex flex-col items-start gap-2">
                    <p className="text-destructive">{t("settings.view.loadFailed")}</p>
                    {loadError === null || loadError === "" ? null : <Details text={loadError} />}
                    <Button variant="outline" size="sm" onClick={onRetry}>
                      {t("settings.view.retry")}
                    </Button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
