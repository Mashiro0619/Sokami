// Right workbench aside container: narrow back button, per-project tab strip with `+` new-tab page, and tab content host.

import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  AppWindow,
  ArrowLeft,
  Bot,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  Layers,
  type LucideIcon,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  SquareTerminal,
  Users,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { PanelShellProps } from "../entries.ts";
import { usePanelSource } from "../source-hook.ts";
import { NEW_TAB_KIND, panelTabId } from "../store.ts";
import type { PanelIconName, PanelScope, PanelTab, PanelTabPatch, StoredPanelKindDefinition } from "../types.ts";

const TAB_WIDTH = 144;
const PANEL_ICONS: Record<PanelIconName, LucideIcon> = {
  AlertTriangle,
  AppWindow,
  Bot,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  Layers,
  PanelRight,
  SquareTerminal,
  Users,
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
  readonly canChooseProject: boolean;
  readonly onChooseProject: (scope: PanelScope) => void;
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
  canChooseProject,
  onChooseProject,
}: PanelLauncherHomeProps) {
  const targetWorkspacePath = scope.workspacePath ?? scope.projectPath;
  const actionCount = enabledLaunchers.length + (targetWorkspacePath !== null ? 1 : 0);
  const needsProject = scope.projectId === null;

  return (
    <div className="flex size-full flex-col overflow-y-auto p-4">
      <Empty className="my-auto flex-none gap-3 p-0 md:p-0">
        <EmptyHeader className="gap-1">
          <EmptyTitle className="text-base">{t("panel.emptyTitle")}</EmptyTitle>
          <EmptyDescription className="text-xs">
            {needsProject ? t("panel.emptyNoProject") : t("panel.emptyDescription")}
          </EmptyDescription>
        </EmptyHeader>
        {needsProject ? (
          <Button size="sm" className="max-w-full" disabled={!canChooseProject} onClick={() => onChooseProject(scope)}>
            <FolderOpen aria-hidden="true" />
            <span className="truncate">{t("panel.chooseProject")}</span>
          </Button>
        ) : null}
        {actionCount > 0 ? (
          <EmptyContent
            className={cn(
              "grid w-full gap-x-2 gap-y-0.5",
              actionCount === 1 ? "max-w-[160px] grid-cols-1" : "max-w-[300px] grid-cols-2",
            )}
          >
            {enabledLaunchers.map((def) => {
              const Icon = PANEL_ICONS[def.icon];
              const isOpen = tabs.some((tab) => tab.kind === def.kind && tab.key === def.launcher.defaultKey);
              return (
                <Button
                  key={def.launcher.id}
                  variant="ghost"
                  size="default"
                  className="h-9 w-full min-w-0 justify-start gap-2 rounded-md px-2 text-ui-sm font-normal"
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
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="default"
                      aria-label={t("panel.ide.openExternal")}
                      className="h-9 w-full min-w-0 justify-start gap-2 rounded-md px-2 text-ui-sm font-normal"
                      onClick={() => onOpenPreferredIde(targetWorkspacePath)}
                    />
                  }
                >
                  <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{t("panel.ide.openExternal")}</span>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>
                  {t("panel.ide.openExternalHint")}
                </TooltipContent>
              </Tooltip>
            ) : null}
          </EmptyContent>
        ) : null}
      </Empty>
    </div>
  );
}

interface PanelTabHostProps {
  readonly tab: PanelTab;
  readonly scope: PanelScope;
  readonly isActive: boolean;
  readonly def: StoredPanelKindDefinition;
  readonly t: PanelShellProps["t"];
  readonly onCloseTab: PanelShellProps["onCloseTab"];
  readonly onUpdateTab: PanelShellProps["onUpdateTab"];
}

/** Isolates each mounted tab with stable `close`/`updateTab` callbacks so hidden tabs skip re-renders on tab switches. */
const PanelTabHost = memo(
  function PanelTabHostView({ tab, scope, isActive, def, t, onCloseTab, onUpdateTab }: PanelTabHostProps) {
    const close = useCallback(() => onCloseTab(tab.kind, tab.key), [onCloseTab, tab.kind, tab.key]);
    const updateTab = useCallback(
      (patch: PanelTabPatch) => onUpdateTab(tab.kind, tab.key, patch),
      [onUpdateTab, tab.kind, tab.key],
    );
    const TabComponent = def.component;
    return (
      <div className={cn("size-full overflow-hidden", !isActive && "hidden")}>
        <TabComponent
          tab={tab}
          scope={scope}
          active={isActive}
          t={t}
          close={close}
          updateTab={updateTab}
          useSource={usePanelSource}
          deps={def.deps}
        />
      </div>
    );
  },
  (prev, next) =>
    !prev.isActive &&
    !next.isActive &&
    prev.tab === next.tab &&
    prev.def === next.def &&
    prev.scope.scopeId === next.scope.scopeId,
);

/** Renders the right workbench tab bar and keeps open tabs in the active scope mounted to preserve local UI state. */
export function PanelShell({
  narrow,
  closeAside,
  expanded,
  onExpandedChange,
  useAddProject,
  onChooseProject,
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
  const canChooseProject = useAddProject((command) => command.enabled);
  const scope = useScope();
  const tabs = useTabs();
  const previousScope = useRef(scope.scopeId);
  useLayoutEffect(() => {
    if (expanded && (tabs.length === 0 || previousScope.current !== scope.scopeId)) onExpandedChange(false);
    previousScope.current = scope.scopeId;
  }, [scope.scopeId, expanded, tabs.length, onExpandedChange]);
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

  const virtualized = tabs.length > 12;
  const activeIndex = activeTab ? tabs.indexOf(activeTab) : -1;
  const focusAfterMove = useRef(false);
  const getScrollElement = useCallback(() => tabListRef.current, []);
  const getKey = useCallback(
    (index: number) => {
      const tab = tabs[index];
      return tab ? panelTabId(tab.kind, tab.key) : String(index);
    },
    [tabs],
  );
  const strip = useVirtualRows({
    count: tabs.length,
    getScrollElement,
    getKey,
    rowHeight: TAB_WIDTH,
    horizontal: true,
    pinnedIndex: activeIndex,
    enabled: virtualized,
    overscan: 3,
  });
  const virtualItems = strip.getVirtualItems();
  const visibleIndices = virtualized
    ? virtualItems.length
      ? virtualItems.map((item) => item.index)
      : [activeIndex]
    : tabs.map((_tab, index) => index);

  // Keep the active item mounted even when scrolling to an off-screen tab with the keyboard.
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing the tab count can resize the visible strip.
  useLayoutEffect(() => {
    const container = tabListRef.current;
    if (activeIndex < 0 || !container || !asideOpen) return;
    if (virtualized) strip.scrollToIndex(activeIndex, { align: "auto" });
    const trigger = container.querySelector<HTMLElement>(`[data-panel-index="${activeIndex}"] [role=tab]`);
    if (!virtualized) trigger?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusAfterMove.current) {
      focusAfterMove.current = false;
      trigger?.focus({ preventScroll: true });
    }
    // The overlay can mount at zero width or shrink when the back action appears.
    // The active trigger is pinned, so resizing never needs to render the other tabs.
    const observer = new ResizeObserver(() => {
      if (container.clientWidth > 0) trigger?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeIndex, activeId, tabs.length, virtualized, strip, asideOpen]);

  // Attach non-passive wheel listener so vertical wheel scrolls the horizontal tab strip without console warnings.
  // Re-run whenever `hasTabs` toggles (`0 -> 1` tabs mounts `<TabsList>` for the first time or creates a fresh DOM node).
  const hasTabs = tabs.length > 0;
  useEffect(() => {
    if (!hasTabs) return;
    const el = tabListRef.current;
    if (el === null) return;
    const onWheel = (event: WheelEvent): void => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hasTabs]);

  const handleTabChange = (nextId: unknown): void => {
    if (typeof nextId !== "string") return;
    const match = tabs.find((tab) => panelTabId(tab.kind, tab.key) === nextId);
    if (match !== undefined) onActivate(match.kind, match.key);
  };

  return (
    <Tabs
      value={activeId ?? ""}
      onKeyDown={(event) => {
        if (
          !expanded ||
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.defaultPrevented ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onExpandedChange(false);
      }}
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
            <span className="truncate px-1.5 text-xs font-normal text-muted-foreground">
              {scope.projectName ?? t("panel.title")}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <TabsList
              ref={tabListRef}
              variant="line"
              size="auto"
              aria-label={t("panel.tabsLabel")}
              onKeyDownCapture={(event) => {
                if (
                  !virtualized ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.nativeEvent.isComposing ||
                  !(event.target as HTMLElement).closest("[role=tab]")
                )
                  return;
                let index: number;
                switch (event.key) {
                  case "Home":
                    index = 0;
                    break;
                  case "End":
                    index = tabs.length - 1;
                    break;
                  case "ArrowLeft":
                    index = (activeIndex + tabs.length - 1) % tabs.length;
                    break;
                  case "ArrowRight":
                    index = (activeIndex + 1) % tabs.length;
                    break;
                  default:
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                const next = tabs[index];
                if (next && index !== activeIndex) {
                  focusAfterMove.current = true;
                  onActivate(next.kind, next.key);
                }
              }}
              className={cn(
                "w-auto max-w-full min-w-0 shrink justify-start gap-1 overflow-x-auto scroll-fade-x no-scrollbar p-0 py-1",
                virtualized && "flex-1",
              )}
            >
              <div
                className={virtualized ? "relative h-7 shrink-0" : "contents"}
                style={virtualized ? { width: strip.getTotalSize() } : undefined}
              >
                {visibleIndices.map((index) => {
                  const tab = tabs[index];
                  if (!tab) return null;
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
                      data-panel-index={index}
                      style={
                        virtualized
                          ? { position: "absolute", left: index * TAB_WIDTH, width: TAB_WIDTH - 4 }
                          : undefined
                      }
                      className="group/tab relative flex max-w-44 shrink-0 items-center"
                    >
                      <TabsTrigger
                        value={id}
                        aria-posinset={index + 1}
                        aria-setsize={tabs.length}
                        title={title}
                        onMouseDown={(event) => {
                          if (event.button === 1) event.preventDefault();
                        }}
                        onAuxClick={(event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          onCloseTab(tab.kind, tab.key);
                        }}
                        className={cn(
                          "h-7 w-full min-w-0 flex-none cursor-pointer scroll-mx-2 gap-1 overflow-hidden rounded-md pl-2 text-ui-sm font-normal transition-colors duration-100 not-data-active:group-hover/tab:bg-secondary/75 data-horizontal:after:inset-x-1 data-horizontal:after:bottom-0",
                          "pr-7",
                        )}
                      >
                        <Icon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
                        <span className="min-w-0 truncate">{title}</span>
                        {tab.dirty === true ? (
                          <>
                            <span className="size-1.5 shrink-0 rounded-full bg-foreground/70" aria-hidden="true" />
                            <span className="sr-only">{t("panel.unsaved")}</span>
                          </>
                        ) : null}
                        {tab.badge !== undefined && tab.badge > 0 ? (
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                            {tab.badge > 99 ? "99+" : tab.badge}
                          </span>
                        ) : null}
                      </TabsTrigger>
                      <IconActionButton
                        tooltip={t("panel.closeTab")}
                        side="bottom"
                        size="icon-xs"
                        tabIndex={isActive ? 0 : -1}
                        className={cn(
                          "absolute right-0.5 z-10 size-6 rounded-md text-muted-foreground transition-opacity hover:text-foreground group-focus-within/tab:opacity-100 pointer-coarse:opacity-100",
                          isActive
                            ? "opacity-75 hover:bg-background/70 hover:opacity-100"
                            : "pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-75 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-75 hover:bg-accent hover:opacity-100 focus-visible:opacity-100 pointer-coarse:pointer-events-auto",
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          onCloseTab(tab.kind, tab.key);
                        }}
                      >
                        <X className="size-3" />
                      </IconActionButton>
                    </div>
                  );
                })}
              </div>
            </TabsList>

            <IconActionButton
              tooltip={t("panel.newTab")}
              side="bottom"
              sideOffset={6}
              data-panel-new-tab=""
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={onNewTab}
            >
              <Plus className="size-3.5" />
            </IconActionButton>
          </div>
        )}

        {tabs.length > 0 ? (
          <IconActionButton
            tooltip={t(expanded ? "panel.restoreSize" : "panel.expand")}
            side="bottom"
            data-panel-expand=""
            aria-pressed={expanded}
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => onExpandedChange(!expanded)}
          >
            {expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </IconActionButton>
        ) : null}
        {!narrow ? (
          <IconActionButton
            tooltip={t("panel.closePanel")}
            side="bottom"
            sideOffset={6}
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={closeAside}
          >
            <X className="size-3.5" />
          </IconActionButton>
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
              canChooseProject={canChooseProject}
              onChooseProject={onChooseProject}
            />
          ) : null
        ) : (
          <TabsContent value={activeId ?? ""} keepMounted className="size-full overflow-hidden">
            {tabs.map((tab) => {
              const id = panelTabId(tab.kind, tab.key);
              const isActive = id === activeId;
              const isNewTab = tab.kind === NEW_TAB_KIND;
              const def = isNewTab ? undefined : kindMap.get(tab.kind);
              const key = `${scope.scopeId}\0${id}`;
              if (isNewTab) {
                return (
                  <div key={key} className={cn("size-full overflow-hidden", !isActive && "hidden")}>
                    <PanelLauncherHome
                      scope={scope}
                      tabs={tabs}
                      enabledLaunchers={enabledLaunchers}
                      t={t}
                      onFocusTab={onFocusTab}
                      onLaunch={onLaunch}
                      onOpenPreferredIde={onOpenPreferredIde}
                      canChooseProject={canChooseProject}
                      onChooseProject={onChooseProject}
                    />
                  </div>
                );
              }
              if (def === undefined) {
                return (
                  <div key={key} className={cn("size-full overflow-hidden", !isActive && "hidden")}>
                    <div className="flex size-full items-center justify-center overflow-y-auto p-6">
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
                  </div>
                );
              }
              return (
                <PanelTabHost
                  key={key}
                  tab={tab}
                  scope={scope}
                  isActive={isActive}
                  def={def}
                  t={t}
                  onCloseTab={onCloseTab}
                  onUpdateTab={onUpdateTab}
                />
              );
            })}
          </TabsContent>
        )}
      </div>
    </Tabs>
  );
}
