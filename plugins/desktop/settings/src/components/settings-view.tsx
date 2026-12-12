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
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@sokami/ui-desktop/components/sidebar";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Search, X } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { SettingsViewProps } from "../entries.ts";
import { pageIcons } from "../icons.ts";

const TAB_ID = "sokami-settings-tab-";

const SETTINGS_GROUPS = [
  { id: "general", labelKey: "settings.view.group.general", keys: ["appearance", "notifications", "shortcuts"] },
  { id: "conversation", labelKey: "settings.view.group.conversation", keys: ["chat", "models", "prompts", "memory"] },
  {
    id: "workspace",
    labelKey: "settings.view.group.workspace",
    keys: ["workbench", "permissions", "computer-use", "skills", "mcp", "hooks", "plugins", "remote"],
  },
  { id: "extensions", labelKey: "settings.view.group.extensions", keys: [] },
  { id: "system", labelKey: "settings.view.group.system", keys: ["archived", "about"] },
] as const;

const GROUP_BY_KEY = new Map<string, (typeof SETTINGS_GROUPS)[number]["id"]>(
  SETTINGS_GROUPS.flatMap((group) => group.keys.map((key) => [key, group.id] as const)),
);

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('[role="textbox"]') !== null;
}

/** A modal dialog over the live workbench. The directory never depends on the Host; a page renders once ready. */
export function SettingsView({
  narrow,
  t,
  usePages,
  useStatus,
  useLoadError,
  useStore,
  actions,
  isPageDirty,
  discardPage,
  returnFocus,
  onClose,
  onRetry,
  renderSlot,
}: SettingsViewProps) {
  const open = useStore((state) => state.open);
  const wanted = useStore((state) => state.page);
  const pendingLeave = useStore((state) => state.pendingLeave);
  const pages = usePages();
  const status = useStatus();
  const loadError = useLoadError();
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(!narrow);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Reset search text each time the dialog closes so reopening starts clean.
  useEffect(() => {
    if (!open) {
      setQuery("");
    }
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

  const groupedVisiblePages = useMemo(() => {
    const buckets = new Map<string, (typeof visiblePages)[number][]>();
    for (const group of SETTINGS_GROUPS) buckets.set(group.id, []);
    for (const item of visiblePages) {
      const groupId = GROUP_BY_KEY.get(item.key) ?? "extensions";
      buckets.get(groupId)?.push(item);
    }
    return SETTINGS_GROUPS.map((group) => {
      const items = buckets.get(group.id) ?? [];
      items.sort((a, b) => {
        const ai = (group.keys as readonly string[]).indexOf(a.key);
        const bi = (group.keys as readonly string[]).indexOf(b.key);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return 0;
      });
      return { ...group, items };
    }).filter((group) => group.items.length > 0);
  }, [visiblePages]);

  const firstGroupedVisible = groupedVisiblePages[0]?.items[0] ?? visiblePages[0];
  const committedPage = pages.find((item) => item.key === wanted) ?? pages[0];
  const committedDirty = committedPage !== undefined && isPageDirty(committedPage.key);
  const noSearchMatch = !committedDirty && normalized !== "" && visiblePages.length === 0;
  // Never auto-switch or unmount a dirty page while typing in the search filter; only filter the nav rail
  // so unsaved local state cannot be silently discarded. When clean, preview the first matching page.
  const page = committedDirty
    ? committedPage
    : noSearchMatch
      ? undefined
      : normalized !== ""
        ? (visiblePages.find((item) => item.key === wanted) ?? firstGroupedVisible)
        : committedPage;
  const slowRead = useLasting(open && status === "loading");
  const title = page === undefined ? null : t(page.meta.title);

  const hasUnsavedActive = (): boolean =>
    (page !== undefined && isPageDirty(page.key)) || (committedPage !== undefined && isPageDirty(committedPage.key));

  const requestPageChange = (nextKey: string): void => {
    if (nextKey === "") return;
    if (nextKey === page?.key) {
      // Commit an auto-previewed search hit into `wanted` so clearing search keeps the selected page.
      if (wanted !== nextKey) actions.showPage(nextKey);
      return;
    }
    if (hasUnsavedActive()) {
      actions.requestLeave({ kind: "page", key: nextKey });
      return;
    }
    actions.showPage(nextKey);
  };

  const requestClose = (): void => {
    if (hasUnsavedActive()) {
      actions.requestLeave({ kind: "close" });
      return;
    }
    onClose();
  };

  const confirmLeave = (): void => {
    const pending = pendingLeave;
    if (page !== undefined) discardPage(page.key);
    if (committedPage !== undefined && committedPage.key !== page?.key) discardPage(committedPage.key);
    if (pending === null) {
      actions.clearPendingLeave();
      return;
    }
    if (pending.kind === "close") actions.close();
    else actions.showPage(pending.key);
  };

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey && !isEditable(event.target)) {
      event.preventDefault();
      if (!navOpen) {
        setNavOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      } else {
        searchRef.current?.focus();
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next) {
          if (hasUnsavedActive()) {
            eventDetails.cancel();
            actions.requestLeave({ kind: "close" });
            return;
          }
          onClose();
        }
      }}
    >
      <DialogContent
        data-sokami-overlay="top-level"
        initialFocus={() => panelRef.current}
        finalFocus={returnFocus}
        onKeyDown={onDialogKeyDown}
        className="top-[calc(50%+16px)] flex h-[clamp(380px,84dvh,940px)] max-h-[calc(100dvh-48px)] w-[clamp(660px,82vw,1360px)] max-w-[calc(100vw-2rem)] flex-row gap-0 overflow-hidden rounded-[min(var(--radius-4xl),24px)] bg-background p-0 shadow-2xl ring-1 ring-foreground/8 sm:max-w-[calc(100vw-2rem)] dark:ring-foreground/10"
      >
        <DialogTitle className="sr-only">{t("settings.view.label")}</DialogTitle>
        <DialogDescription className="sr-only">{title ?? t("settings.view.label")}</DialogDescription>

        <Tabs
          orientation="vertical"
          value={page?.key ?? ""}
          onValueChange={(nextKey) => {
            if (typeof nextKey === "string") requestPageChange(nextKey);
          }}
          className="flex min-h-0 min-w-0 flex-1 flex-row gap-0 overflow-hidden"
        >
          <SidebarProvider
            open={navOpen}
            onOpenChange={setNavOpen}
            keyboardShortcut={false}
            responsive={false}
            contained
            style={
              {
                "--sidebar-width": narrow ? "11.5rem" : "15rem",
                "--sidebar-width-icon": "3.25rem",
              } as CSSProperties
            }
            className="h-full min-h-0 w-full flex-1"
          >
            {/* Official shadcn `sidebar-13` collapsible icon navigation rail */}
            <Sidebar collapsible="icon" contained className="border-r border-border/80">
              <SidebarHeader className="flex h-12 shrink-0 justify-center px-2.5 py-0 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5">
                {navOpen ? (
                  <InputGroup surface="background" className="h-8 shrink-0">
                    <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
                      <Search className="size-3.5" aria-hidden="true" />
                    </InputGroupAddon>
                    <InputGroupInput
                      ref={searchRef}
                      value={query}
                      placeholder={t("settings.view.search")}
                      aria-label={t("settings.view.search")}
                      spellCheck={false}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Escape" && query !== "") {
                          event.preventDefault();
                          event.stopPropagation();
                          setQuery("");
                        } else if (event.key === "Enter" && visiblePages.length > 0) {
                          event.preventDefault();
                          const first = groupedVisiblePages[0]?.items[0] ?? visiblePages[0];
                          if (first !== undefined) {
                            requestPageChange(first.key);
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
                ) : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant={query !== "" ? "secondary" : "ghost"}
                          size="icon-sm"
                          aria-label={t("settings.view.search")}
                          className="relative"
                          onClick={() => {
                            setNavOpen(true);
                            requestAnimationFrame(() => searchRef.current?.focus());
                          }}
                        />
                      }
                    >
                      <Search className="size-4" aria-hidden="true" />
                      {query !== "" ? (
                        <span
                          aria-hidden="true"
                          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
                        />
                      ) : null}
                    </TooltipTrigger>
                    <TooltipContent side="right">
                      {query !== "" ? `${t("settings.view.search")}: ${query}` : t("settings.view.search")}
                    </TooltipContent>
                  </Tooltip>
                )}
              </SidebarHeader>

              <SidebarContent className="min-h-0 flex-1 overflow-hidden">
                {visiblePages.length === 0 ? (
                  navOpen ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">{t("settings.view.noMatch")}</p>
                  ) : (
                    <div className="flex justify-center py-2">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t("settings.view.clearSearch")}
                              onClick={() => {
                                setQuery("");
                                requestAnimationFrame(() => panelRef.current?.focus());
                              }}
                            />
                          }
                        >
                          <X className="size-4 text-muted-foreground" aria-hidden="true" />
                        </TooltipTrigger>
                        <TooltipContent side="right">{t("settings.view.clearSearch")}</TooltipContent>
                      </Tooltip>
                    </div>
                  )
                ) : (
                  <ScrollArea className="min-h-0 flex-1">
                    <TabsList
                      variant="pill"
                      aria-label={t("settings.view.label")}
                      className="w-full flex-col items-stretch justify-start gap-0 bg-transparent p-0"
                    >
                      {groupedVisiblePages.map((group) => (
                        <SidebarGroup
                          key={group.id}
                          className="px-2 py-1.5 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5"
                        >
                          <SidebarGroupLabel className="h-6 px-2.5 text-[11px] font-normal">
                            {t(group.labelKey)}
                          </SidebarGroupLabel>
                          <SidebarGroupContent>
                            <SidebarMenu role="presentation">
                              {group.items.map((item) => {
                                const Icon = Object.hasOwn(pageIcons, item.meta.icon)
                                  ? pageIcons[item.meta.icon]
                                  : pageIcons.Puzzle;
                                const selected = item.key === page?.key;
                                const label = t(item.meta.title);
                                return (
                                  <SidebarMenuItem key={item.key} role="presentation">
                                    <SidebarMenuButton
                                      isActive={selected}
                                      tooltip={label}
                                      render={
                                        <TabsTrigger
                                          id={TAB_ID + item.key}
                                          value={item.key}
                                          className="flex-none rounded-lg text-ui-sm font-normal after:hidden hover:bg-sidebar-accent/55! data-active:bg-sidebar-accent! data-active:text-sidebar-accent-foreground group-data-[collapsible=icon]:justify-center dark:hover:bg-sidebar-accent/55! dark:data-active:bg-sidebar-accent!"
                                        />
                                      }
                                    >
                                      <Icon
                                        aria-hidden="true"
                                        className={cn(
                                          "size-4 shrink-0",
                                          selected ? "text-foreground" : "text-muted-foreground",
                                        )}
                                      />
                                      <span className="min-w-0 truncate">{label}</span>
                                    </SidebarMenuButton>
                                  </SidebarMenuItem>
                                );
                              })}
                            </SidebarMenu>
                          </SidebarGroupContent>
                        </SidebarGroup>
                      ))}
                    </TabsList>
                  </ScrollArea>
                )}
              </SidebarContent>
            </Sidebar>

            {/* Right content column */}
            <SidebarInset className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
              <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
                <div className="flex min-w-0 items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger render={<SidebarTrigger label={t("settings.view.toggleNav")} />} />
                    <TooltipContent side="bottom" sideOffset={6}>
                      {t("settings.view.toggleNav")}
                    </TooltipContent>
                  </Tooltip>
                  <Separator orientation="vertical" className="h-4 data-vertical:self-center" />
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
                </div>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={t("settings.command.close")}
                        onClick={requestClose}
                      />
                    }
                  >
                    <X />
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {t("settings.command.close")}
                  </TooltipContent>
                </Tooltip>
              </header>

              <TabsContent
                ref={panelRef}
                key={page?.key ?? ""}
                value={page?.key ?? ""}
                tabIndex={-1}
                className="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
              >
                <ScrollArea className="min-h-0 flex-1">
                  <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5 px-6 py-5 lg:px-8 lg:py-6">
                    {noSearchMatch ? (
                      <Empty className="py-16">
                        <EmptyHeader>
                          <EmptyTitle>{t("settings.view.noMatchTitle")}</EmptyTitle>
                          <EmptyDescription>{t("settings.view.noMatchDescription")}</EmptyDescription>
                        </EmptyHeader>
                        <EmptyContent>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setQuery("");
                              requestAnimationFrame(() => {
                                if (searchRef.current !== null) searchRef.current.focus();
                                else panelRef.current?.focus();
                              });
                            }}
                          >
                            {t("settings.view.clearSearch")}
                          </Button>
                        </EmptyContent>
                      </Empty>
                    ) : page === undefined || title === null ? (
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
                </ScrollArea>
              </TabsContent>
            </SidebarInset>
          </SidebarProvider>
        </Tabs>
      </DialogContent>
      <ConfirmDialog
        open={pendingLeave !== null}
        title={t("settings.view.unsavedTitle")}
        description={t("settings.view.unsavedDescription")}
        cancelLabel={t("settings.view.unsavedStay")}
        confirmLabel={
          pendingLeave?.kind === "close" ? t("settings.view.unsavedClose") : t("settings.view.unsavedLeave")
        }
        onOpenChange={(next) => {
          if (!next) actions.clearPendingLeave();
        }}
        onConfirm={confirmLeave}
      />
    </Dialog>
  );
}
