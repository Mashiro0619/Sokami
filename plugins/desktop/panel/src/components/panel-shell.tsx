// Right workbench aside container: narrow back button, per-project tab strip with `+` new-tab page, and tab content host.

import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  ExternalLink,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  type LucideIcon,
  PanelRight,
  Plus,
  SquareTerminal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import type { PanelShellProps } from "../entries.ts";
import { NEW_TAB_KIND, panelTabId } from "../store.ts";
import type { PanelIconName, PanelScope, PanelTab, StoredPanelKindDefinition } from "../types.ts";

const PANEL_ICONS: Record<PanelIconName, LucideIcon> = {
  AlertTriangle,
  Bot,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  PanelRight,
  SquareTerminal,
};

type LauncherKindDefinition = StoredPanelKindDefinition & {
  readonly launcher: NonNullable<StoredPanelKindDefinition["launcher"]>;
};

interface PanelLauncherHomeProps {
  readonly scope: PanelScope;
  readonly tabs: readonly PanelTab[];
  readonly enabledLaunchers: readonly LauncherKindDefinition[];
  readonly t: PanelShellProps["t"];
  readonly onFocusTab: (kind: string, key: string) => void;
  readonly onLaunch: (kind: StoredPanelKindDefinition, scope: PanelScope) => void;
  readonly onOpenPreferredIde: (projectPath: string) => void;
}

/** Shared launcher grid shown both on an empty panel and inside the built-in New Tab page. */
function PanelLauncherHome({
  scope,
  tabs,
  enabledLaunchers,
  t,
  onFocusTab,
  onLaunch,
  onOpenPreferredIde,
}: PanelLauncherHomeProps) {
  const targetWorkspacePath = scope.workspacePath ?? scope.projectPath;
  const actionCount = enabledLaunchers.length + (targetWorkspacePath !== null ? 1 : 0);

  return (
    <div className="flex size-full items-center justify-center p-6">
      <Empty className="gap-5">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PanelRight className="size-4" />
          </EmptyMedia>
          <EmptyTitle>{t("panel.emptyTitle")}</EmptyTitle>
          <EmptyDescription>
            {scope.projectPath === null ? t("panel.emptyNoProject") : t("panel.emptyDescription")}
          </EmptyDescription>
        </EmptyHeader>
        {actionCount > 0 ? (
          <EmptyContent
            className={cn(
              "grid w-full gap-2",
              actionCount === 1 ? "max-w-[140px] grid-cols-1" : "max-w-[264px] grid-cols-2",
            )}
          >
            {enabledLaunchers.map((def) => {
              const Icon = PANEL_ICONS[def.icon];
              const isOpen = tabs.some((tab) => tab.kind === def.kind && tab.key === def.launcher.defaultKey);
              return (
                <Button
                  key={def.launcher.id}
                  variant="outline"
                  size="default"
                  className="w-full justify-start font-normal"
                  onClick={() => {
                    if (isOpen) {
                      onFocusTab(def.kind, def.launcher.defaultKey);
                    } else {
                      onLaunch(def, scope);
                    }
                  }}
                >
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{def.launcher.label()}</span>
                </Button>
              );
            })}
            {targetWorkspacePath !== null ? (
              <Button
                variant="outline"
                size="default"
                className="w-full justify-start font-normal"
                onClick={() => onOpenPreferredIde(targetWorkspacePath)}
              >
                <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{t("panel.ide.open")}</span>
              </Button>
            ) : null}
          </EmptyContent>
        ) : null}
      </Empty>
    </div>
  );
}

/** Renders the right workbench tab bar and keeps open tabs in the active scope mounted to preserve local UI state. */
export function PanelShell({
  narrow,
  closeAside,
  t,
  useAsideOpen,
  useScope,
  useTabs,
  useActiveTab,
  useKinds,
  onActivate,
  onFocusTab,
  onNewTab,
  onCloseTab,
  onUpdateTab,
  onLaunch,
  onOpenPreferredIde,
}: PanelShellProps) {
  const asideOpen = useAsideOpen();
  const scope = useScope();
  const tabs = useTabs();
  const activeTab = useActiveTab();
  const kinds = useKinds();

  const kindMap = useMemo(() => {
    const map = new Map<string, StoredPanelKindDefinition>();
    for (const def of kinds) map.set(def.kind, def);
    return map;
  }, [kinds]);

  const launchers = useMemo(
    () =>
      kinds
        .filter((def): def is LauncherKindDefinition => def.launcher !== undefined)
        .sort((a, b) => a.launcher.order - b.launcher.order),
    [kinds],
  );

  const enabledLaunchers = useMemo(
    () => launchers.filter((def) => def.launcher.enabled?.(scope) ?? true),
    [launchers, scope],
  );

  const activeId = activeTab === null ? null : panelTabId(activeTab.kind, activeTab.key);
  const tabListRef = useRef<HTMLDivElement>(null);

  // Keep the active tab scrolled into view when opening or switching tabs in an overflowing tab strip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-center whenever the active tab or tab count changes.
  useEffect(() => {
    if (activeId === null) return;
    const container = tabListRef.current;
    if (container === null) return;
    const activeEl = [...container.querySelectorAll<HTMLElement>("[data-panel-tab-id]")].find(
      (el) => el.dataset.panelTabId === activeId,
    );
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, tabs.length]);

  const handleTabChange = (nextId: unknown): void => {
    if (typeof nextId !== "string") return;
    const match = tabs.find((tab) => panelTabId(tab.kind, tab.key) === nextId);
    if (match !== undefined) onActivate(match.kind, match.key);
  };

  return (
    <Tabs
      value={activeId ?? ""}
      onValueChange={handleTabChange}
      className="flex size-full min-h-0 min-w-0 flex-col gap-0 overflow-hidden bg-background text-foreground"
    >
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-background px-2">
        {narrow ? (
          <Button variant="ghost" size="sm" className="shrink-0 gap-1 px-2 text-muted-foreground" onClick={closeAside}>
            <ArrowLeft className="size-3.5" />
            <span>{t("panel.backToChat")}</span>
          </Button>
        ) : null}

        {tabs.length === 0 ? (
          <div className="flex min-w-0 flex-1 items-center">
            <span className="truncate px-1.5 text-xs font-medium text-muted-foreground">
              {scope.projectName ?? t("panel.title")}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <TabsList
              ref={tabListRef}
              variant="line"
              aria-label={t("panel.tabsLabel")}
              onWheel={(event) => {
                if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
                const el = event.currentTarget;
                if (el.scrollWidth <= el.clientWidth) return;
                event.preventDefault();
                el.scrollLeft += event.deltaY;
              }}
              className="h-auto! w-auto max-w-full min-w-0 shrink justify-start gap-1 overflow-x-auto p-0 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {tabs.map((tab) => {
                const id = panelTabId(tab.kind, tab.key);
                const isActive = id === activeId;
                const isNewTab = tab.kind === NEW_TAB_KIND;
                const def = isNewTab ? undefined : kindMap.get(tab.kind);
                const Icon = isNewTab ? PanelRight : def === undefined ? Layers : PANEL_ICONS[def.icon];
                const title = isNewTab
                  ? t("panel.newTabTitle")
                  : (tab.title ?? (def === undefined ? tab.kind : def.title(tab.params)));
                return (
                  <div
                    key={id}
                    data-panel-tab-id={id}
                    className="group/tab relative flex max-w-44 shrink-0 items-center"
                  >
                    <TabsTrigger
                      value={id}
                      onMouseDown={(event) => {
                        if (event.button === 1) event.preventDefault();
                      }}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        onCloseTab(tab.kind, tab.key);
                      }}
                      className="h-7 w-full min-w-0 flex-none cursor-pointer gap-1.5 overflow-hidden rounded-md pr-7 pl-2 text-xs font-normal after:hidden not-data-active:group-hover/tab:bg-accent/50! data-active:bg-accent! data-active:font-medium data-active:text-accent-foreground!"
                    >
                      <Icon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
                      <span className="min-w-0 truncate">{title}</span>
                      {tab.dirty === true ? (
                        <span className="size-1.5 shrink-0 rounded-full bg-foreground/70" aria-hidden="true" />
                      ) : null}
                      {tab.badge !== undefined && tab.badge > 0 ? (
                        <Badge variant="secondary" className="px-1.5 tabular-nums">
                          {tab.badge > 99 ? "99+" : tab.badge}
                        </Badge>
                      ) : null}
                    </TabsTrigger>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("panel.closeTab")}
                            className={cn(
                              "absolute right-1 z-10 size-5 text-muted-foreground transition-opacity hover:bg-background/70 hover:text-foreground focus-visible:opacity-100",
                              isActive
                                ? "opacity-75 hover:opacity-100"
                                : "opacity-0 group-hover/tab:opacity-75 hover:opacity-100",
                            )}
                            onClick={(event) => {
                              event.stopPropagation();
                              onCloseTab(tab.kind, tab.key);
                            }}
                          />
                        }
                      >
                        <X className="size-3" />
                      </TooltipTrigger>
                      <TooltipContent side="bottom">{t("panel.closeTab")}</TooltipContent>
                    </Tooltip>
                  </div>
                );
              })}
            </TabsList>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("panel.newTab")}
                    data-panel-new-tab=""
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={onNewTab}
                  />
                }
              >
                <Plus className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>
                {t("panel.newTab")}
              </TooltipContent>
            </Tooltip>
          </div>
        )}

        {!narrow ? (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("panel.closePanel")}
                className="text-muted-foreground hover:text-foreground"
                onClick={closeAside}
              >
                <X className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {t("panel.closePanel")}
            </TooltipContent>
          </Tooltip>
        ) : null}
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.length === 0 ? (
          asideOpen ? (
            <PanelLauncherHome
              scope={scope}
              tabs={tabs}
              enabledLaunchers={enabledLaunchers}
              t={t}
              onFocusTab={onFocusTab}
              onLaunch={onLaunch}
              onOpenPreferredIde={onOpenPreferredIde}
            />
          ) : null
        ) : (
          tabs.map((tab) => {
            const id = panelTabId(tab.kind, tab.key);
            const isActive = id === activeId;
            const isNewTab = tab.kind === NEW_TAB_KIND;
            const def = isNewTab ? undefined : kindMap.get(tab.kind);
            return (
              <TabsContent
                key={`${scope.scopeId}\0${id}`}
                value={id}
                keepMounted
                className={cn("size-full overflow-hidden", !isActive && "hidden")}
              >
                {isNewTab ? (
                  <PanelLauncherHome
                    scope={scope}
                    tabs={tabs}
                    enabledLaunchers={enabledLaunchers}
                    t={t}
                    onFocusTab={onFocusTab}
                    onLaunch={onLaunch}
                    onOpenPreferredIde={onOpenPreferredIde}
                  />
                ) : def === undefined ? (
                  <div className="flex size-full items-center justify-center p-6">
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>{t("panel.unknownKindTitle")}</EmptyTitle>
                        <EmptyDescription>{t("panel.unknownKindDescription", { kind: tab.kind })}</EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent>
                        <Button variant="outline" size="sm" onClick={() => onCloseTab(tab.kind, tab.key)}>
                          {t("panel.closeTab")}
                        </Button>
                      </EmptyContent>
                    </Empty>
                  </div>
                ) : (
                  <def.component
                    tab={tab}
                    scope={scope}
                    active={isActive}
                    close={() => onCloseTab(tab.kind, tab.key)}
                    updateTab={(patch) => onUpdateTab(tab.kind, tab.key, patch)}
                    deps={def.deps}
                  />
                )}
              </TabsContent>
            );
          })
        )}
      </div>
    </Tabs>
  );
}
