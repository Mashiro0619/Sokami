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
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { SettingsViewProps } from "../entries.ts";
import { pageIcons } from "../icons.ts";

const TAB_ID = "sokami-settings-tab-";

const SETTINGS_GROUPS = [
  { id: "general", labelKey: "settings.view.group.general", keys: ["appearance", "notifications", "shortcuts"] },
  { id: "conversation", labelKey: "settings.view.group.conversation", keys: ["chat", "models", "prompts", "memory"] },
  {
    id: "workspace",
    labelKey: "settings.view.group.workspace",
    keys: ["workbench", "permissions", "skills", "mcp", "hooks", "plugins", "remote"],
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
      searchRef.current?.focus();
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
        onKeyDown={onDialogKeyDown}
        className="top-[calc(50%+16px)] flex h-[clamp(380px,84dvh,940px)] max-h-[calc(100dvh-48px)] w-[clamp(660px,82vw,1360px)] max-w-[calc(100vw-2rem)] flex-row gap-0 overflow-hidden rounded-xl bg-background p-0 ring-1 ring-foreground/10 sm:max-w-[calc(100vw-2rem)]"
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
          {/* Left navigation rail */}
          <aside
            className={cn(
              "flex shrink-0 flex-col gap-2.5 border-r border-border bg-sidebar p-2.5 text-sidebar-foreground",
              narrow ? "w-44" : "w-56 lg:w-64",
            )}
          >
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

            {visiblePages.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("settings.view.noMatch")}</p>
            ) : (
              <ScrollArea className="min-h-0 flex-1 -mx-1 px-1">
                <TabsList
                  variant="pill"
                  aria-label={t("settings.view.label")}
                  className="w-full flex-col items-stretch justify-start gap-3 p-0 pr-2 pb-2"
                >
                  {groupedVisiblePages.map((group) => (
                    <div key={group.id} role="none" className="flex flex-col gap-0.5">
                      <div
                        role="none"
                        aria-hidden="true"
                        className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-muted-foreground select-none"
                      >
                        {t(group.labelKey)}
                      </div>
                      {group.items.map((item) => {
                        const Icon = Object.hasOwn(pageIcons, item.meta.icon)
                          ? pageIcons[item.meta.icon]
                          : pageIcons.Puzzle;
                        const selected = item.key === page?.key;
                        const label = t(item.meta.title);
                        return (
                          <TabsTrigger
                            key={item.key}
                            id={TAB_ID + item.key}
                            value={item.key}
                            className="h-8 flex-none justify-start gap-2.5 rounded-lg px-2.5 text-ui-sm font-normal text-sidebar-foreground after:hidden hover:bg-muted data-active:bg-sidebar-accent data-active:font-medium data-active:text-sidebar-accent-foreground"
                          >
                            <Icon
                              aria-hidden="true"
                              className={cn("size-4 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                            />
                            <span className="min-w-0 truncate">{label}</span>
                          </TabsTrigger>
                        );
                      })}
                    </div>
                  ))}
                </TabsList>
              </ScrollArea>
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
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setQuery("");
                            searchRef.current?.focus();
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
          </div>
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
