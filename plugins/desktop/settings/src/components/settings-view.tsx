// The settings modal dialog: searchable navigation rail on the left, breadcrumb header and current page on the right.

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@sokami/ui-desktop/components/breadcrumb";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { SettingsViewProps } from "../entries.ts";
import { pageIcons } from "../icons.ts";

const TAB_ID = "sokami-settings-tab-";
const PANEL_ID = "sokami-settings-panel";

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('[role="textbox"]') !== null;
}

/** A modal dialog over the live workbench. The directory never depends on the Host; a page renders once ready. */
export function SettingsView({
  t,
  usePages,
  useStatus,
  useLoadError,
  useStore,
  actions,
  onClose,
  onRetry,
  renderSlot,
}: SettingsViewProps) {
  const open = useStore((state) => state.open);
  const wanted = useStore((state) => state.page);
  const pages = usePages();
  const status = useStatus();
  const loadError = useLoadError();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const directoryRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Reset search text each time the dialog closes so reopening starts clean.
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const normalized = query.trim().toLowerCase();
  const visiblePages = useMemo(() => {
    if (normalized === "") return pages;
    const terms = normalized.split(/\s+/);
    return pages.filter((item) => {
      const haystack = [t(item.meta.title), item.key, item.meta.keywords === undefined ? "" : t(item.meta.keywords)]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [pages, normalized, t]);

  // The page on display is computed, not stored: an unknown key falls back to the first page.
  const page = pages.find((item) => item.key === wanted) ?? pages[0];
  const slowRead = useLasting(open && status === "loading");
  const title = page === undefined ? null : t(page.meta.title);

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey && !isEditable(event.target)) {
      event.preventDefault();
      searchRef.current?.focus();
    }
  };

  const onDirectoryKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (visiblePages.length === 0) return;
    const index = visiblePages.findIndex((item) => item.key === page?.key);
    const target =
      event.key === "ArrowDown"
        ? index === -1
          ? 0
          : index + 1
        : event.key === "ArrowUp"
          ? index === -1
            ? visiblePages.length - 1
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? visiblePages.length - 1
              : null;
    if (target === null) return;
    event.preventDefault();
    const next = visiblePages[Math.min(visiblePages.length - 1, Math.max(0, target))];
    if (next === undefined) return;
    actions.showPage(next.key);
    document.getElementById(TAB_ID + next.key)?.focus();
  };

  const hasSelectedVisible = visiblePages.some((item) => item.key === page?.key);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        initialFocus={() => panelRef.current}
        onKeyDown={onDialogKeyDown}
        className="flex h-[clamp(480px,84dvh,940px)] max-h-[calc(100dvh-3rem)] w-[clamp(680px,82vw,1360px)] max-w-[calc(100vw-2.5rem)] flex-row gap-0 overflow-hidden rounded-2xl border border-border bg-background p-0 shadow-2xl ring-0 sm:max-w-[calc(100vw-2.5rem)]"
      >
        <DialogTitle className="sr-only">{t("settings.view.label")}</DialogTitle>
        <DialogDescription className="sr-only">{title ?? t("settings.view.label")}</DialogDescription>

        {/* Left navigation rail */}
        <aside className="flex w-48 shrink-0 flex-col gap-2.5 border-r border-border/80 bg-sidebar p-2.5 text-sidebar-foreground sm:w-56 lg:w-64">
          <InputGroup className="h-8 rounded-lg border-border/80 bg-background/60">
            <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
              <Search className="size-3.5" />
            </InputGroupAddon>
            <InputGroupInput
              ref={searchRef}
              value={query}
              placeholder={t("settings.view.search")}
              aria-label={t("settings.view.search")}
              spellCheck={false}
              className="h-8 text-[13px]"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query !== "") {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                } else if (event.key === "Enter" && visiblePages.length > 0) {
                  event.preventDefault();
                  const first = visiblePages[0];
                  if (first !== undefined) {
                    actions.showPage(first.key);
                    document.getElementById(TAB_ID + first.key)?.focus();
                  }
                }
              }}
            />
            <InputGroupAddon align="inline-end" className="pr-1.5">
              {query === "" ? (
                <Kbd className="bg-muted/80 text-[11px]">/</Kbd>
              ) : (
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("settings.view.clearSearch")}
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>

          <div
            ref={directoryRef}
            role="tablist"
            aria-orientation="vertical"
            aria-label={t("settings.view.label")}
            className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto"
            onKeyDown={onDirectoryKeyDown}
          >
            {visiblePages.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("settings.view.noMatch")}</p>
            ) : (
              visiblePages.map((item, index) => {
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
                    tabIndex={selected || (!hasSelectedVisible && index === 0) ? 0 : -1}
                    title={label}
                    className={cn(
                      "flex h-8 shrink-0 items-center gap-2.5 rounded-lg border border-transparent px-2.5 text-left text-[13px] transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50",
                      selected
                        ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                        : "text-sidebar-foreground/75 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                    )}
                    onClick={() => actions.showPage(item.key)}
                  >
                    <Icon
                      aria-hidden="true"
                      className={cn("size-4 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                    />
                    <span className="min-w-0 truncate">{label}</span>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right content column */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <header className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 px-5">
            <Breadcrumb aria-label={t("settings.view.label")}>
              <BreadcrumbList className="text-[13px]">
                <BreadcrumbItem>
                  <span className="text-muted-foreground">{t("settings.view.label")}</span>
                </BreadcrumbItem>
                {title === null ? null : (
                  <>
                    <BreadcrumbSeparator>/</BreadcrumbSeparator>
                    <BreadcrumbItem>
                      <BreadcrumbPage className="font-medium text-foreground">{title}</BreadcrumbPage>
                    </BreadcrumbItem>
                  </>
                )}
              </BreadcrumbList>
            </Breadcrumb>
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={t("settings.command.close")}
                />
              }
            >
              <X />
            </DialogClose>
          </header>

          <div
            ref={panelRef}
            // A new page starts at the top: the scroll container is the page's.
            key={page?.key ?? ""}
            id={PANEL_ID}
            role="tabpanel"
            tabIndex={-1}
            aria-labelledby={page === undefined ? undefined : TAB_ID + page.key}
            className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none lg:px-8 lg:py-6"
          >
            <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
              {page === undefined || title === null ? (
                <p className="text-muted-foreground">{t("settings.view.empty")}</p>
              ) : (
                <>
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
                </>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
