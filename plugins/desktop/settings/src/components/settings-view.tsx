// The settings modal dialog: searchable vertical Tabs navigation rail on the left, breadcrumb header and current page on the right.

import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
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
import { Empty, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { SettingsViewProps } from "../entries.ts";
import { pageIcons } from "../icons.ts";

const TAB_ID = "sokami-settings-tab-";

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

  // While filtering, automatically preview the first matching page when the current selection is hidden.
  const page =
    normalized !== "" && visiblePages.length > 0
      ? (visiblePages.find((item) => item.key === wanted) ?? visiblePages[0])
      : (pages.find((item) => item.key === wanted) ?? pages[0]);
  const slowRead = useLasting(open && status === "loading");
  const title = page === undefined ? null : t(page.meta.title);

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey && !isEditable(event.target)) {
      event.preventDefault();
      searchRef.current?.focus();
    }
  };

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
        className="flex h-[clamp(480px,84dvh,940px)] max-h-[calc(100dvh-3rem)] w-[clamp(680px,82vw,1360px)] max-w-[calc(100vw-2.5rem)] flex-row gap-0 overflow-hidden rounded-xl bg-background p-0 shadow-lg ring-1 ring-foreground/10 sm:max-w-[calc(100vw-2.5rem)]"
      >
        <DialogTitle className="sr-only">{t("settings.view.label")}</DialogTitle>
        <DialogDescription className="sr-only">{title ?? t("settings.view.label")}</DialogDescription>

        <Tabs
          orientation="vertical"
          value={page?.key ?? ""}
          onValueChange={(nextKey) => {
            if (typeof nextKey === "string" && nextKey !== "") actions.showPage(nextKey);
          }}
          className="flex min-h-0 min-w-0 flex-1 flex-row gap-0 overflow-hidden"
        >
          {/* Left navigation rail */}
          <aside className="flex w-48 shrink-0 flex-col gap-2.5 border-r border-border bg-sidebar p-2.5 text-sidebar-foreground sm:w-56 lg:w-64">
            <InputGroup className="h-8 bg-background!">
              <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
                <Search className="size-3.5" />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchRef}
                value={query}
                placeholder={t("settings.view.search")}
                aria-label={t("settings.view.search")}
                spellCheck={false}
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
                    }
                  }
                }}
              />
              <InputGroupAddon align="inline-end" className="pr-1.5">
                {query === "" ? (
                  <Kbd>/</Kbd>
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

            {visiblePages.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("settings.view.noMatch")}</p>
            ) : (
              <TabsList
                variant="line"
                aria-label={t("settings.view.label")}
                className="h-auto! min-h-0 w-full flex-1 flex-col items-stretch justify-start gap-0.5 overflow-y-auto p-0"
              >
                {visiblePages.map((item) => {
                  const Icon = pageIcons[item.meta.icon];
                  const selected = item.key === page?.key;
                  const label = t(item.meta.title);
                  return (
                    <TabsTrigger
                      key={item.key}
                      id={TAB_ID + item.key}
                      value={item.key}
                      className="h-8 flex-none justify-start gap-2.5 rounded-lg px-2.5 text-sm font-normal text-sidebar-foreground/75 after:hidden hover:bg-sidebar-accent/60 hover:text-sidebar-foreground data-active:bg-sidebar-accent! data-active:font-medium data-active:text-sidebar-accent-foreground!"
                    >
                      <Icon
                        aria-hidden="true"
                        className={cn("size-4 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                      />
                      <span className="min-w-0 truncate">{label}</span>
                    </TabsTrigger>
                  );
                })}
              </TabsList>
            )}
          </aside>

          {/* Right content column */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
            <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-5">
              <Breadcrumb aria-label={t("settings.view.label")}>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <span className="text-muted-foreground">{t("settings.view.label")}</span>
                  </BreadcrumbItem>
                  {title === null ? null : (
                    <>
                      <BreadcrumbSeparator>/</BreadcrumbSeparator>
                      <BreadcrumbItem>
                        <BreadcrumbPage>{title}</BreadcrumbPage>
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

            <TabsContent
              ref={panelRef}
              key={page?.key ?? ""}
              value={page?.key ?? ""}
              tabIndex={-1}
              className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none lg:px-8 lg:py-6"
            >
              <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
                {page === undefined || title === null ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>{t("settings.view.empty")}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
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
                      <Alert variant="destructive">
                        <CircleAlert aria-hidden="true" />
                        <AlertTitle>{t("settings.view.loadFailed")}</AlertTitle>
                        {loadError === null || loadError === "" ? null : (
                          <AlertDescription>
                            <Details text={loadError} />
                          </AlertDescription>
                        )}
                        <AlertAction>
                          <Button variant="outline" size="sm" onClick={onRetry}>
                            {t("settings.view.retry")}
                          </Button>
                        </AlertAction>
                      </Alert>
                    ) : null}
                  </>
                )}
              </div>
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
