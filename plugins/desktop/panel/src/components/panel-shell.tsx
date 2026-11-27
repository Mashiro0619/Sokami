// Right workbench aside container: narrow back button, per-project tab strip, launcher shortcuts, and tab content host.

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
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  type LucideIcon,
  PanelRight,
  SquareTerminal,
  X,
} from "lucide-react";
import { useMemo } from "react";
import type { PanelShellProps } from "../entries.ts";
import { panelTabId } from "../store.ts";
import type { PanelIconName, StoredPanelKindDefinition } from "../types.ts";

const PANEL_ICONS: Record<PanelIconName, LucideIcon> = {
  AlertTriangle,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  PanelRight,
  SquareTerminal,
};

/** Renders the right workbench tab bar and keeps open tabs in the active scope mounted to preserve local UI state. */
export function PanelShell({
  narrow,
  closeAside,
  t,
  useScope,
  useTabs,
  useActiveTab,
  useKinds,
  onActivate,
  onCloseTab,
  onUpdateTab,
  onLaunch,
  onOpenPreferredIde,
}: PanelShellProps) {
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
        .filter(
          (
            def,
          ): def is StoredPanelKindDefinition & {
            readonly launcher: NonNullable<StoredPanelKindDefinition["launcher"]>;
          } => def.launcher !== undefined,
        )
        .sort((a, b) => a.launcher.order - b.launcher.order),
    [kinds],
  );

  const enabledLaunchers = useMemo(
    () => launchers.filter((def) => def.launcher.enabled?.(scope) ?? true),
    [launchers, scope],
  );
  const emptyActionCount = enabledLaunchers.length + (scope.projectPath !== null ? 1 : 0);

  const activeId = activeTab === null ? null : panelTabId(activeTab.kind, activeTab.key);

  return (
    <div className="flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-background px-2">
        {narrow ? (
          <Button variant="ghost" size="sm" className="shrink-0 gap-1 px-2 text-muted-foreground" onClick={closeAside}>
            <ArrowLeft className="size-3.5" />
            <span>{t("panel.backToChat")}</span>
          </Button>
        ) : null}

        <div
          role="tablist"
          aria-label={t("panel.tabsLabel")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {tabs.length === 0 ? (
            <span className="truncate px-1.5 text-xs font-medium text-muted-foreground">
              {scope.projectName ?? t("panel.title")}
            </span>
          ) : (
            tabs.map((tab) => {
              const id = panelTabId(tab.kind, tab.key);
              const isActive = id === activeId;
              const def = kindMap.get(tab.kind);
              const Icon = def === undefined ? Layers : PANEL_ICONS[def.icon];
              const title = tab.title ?? (def === undefined ? tab.kind : def.title(tab.params));
              return (
                <div
                  key={id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  className={cn(
                    "group flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isActive
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={() => onActivate(tab.kind, tab.key)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onActivate(tab.kind, tab.key);
                    }
                  }}
                >
                  <Icon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
                  <span className="min-w-0 truncate">{title}</span>
                  {tab.dirty === true ? (
                    <span className="size-1.5 shrink-0 rounded-full bg-foreground/70" aria-hidden="true" />
                  ) : null}
                  {tab.badge !== undefined && tab.badge > 0 ? (
                    <Badge variant="secondary" className="h-4 min-w-4 px-1 text-[10px] font-medium">
                      {tab.badge > 99 ? "99+" : tab.badge}
                    </Badge>
                  ) : null}
                  <button
                    type="button"
                    aria-label={t("panel.closeTab")}
                    className={cn(
                      "ml-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-background/70 hover:text-foreground",
                      isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-75 hover:opacity-100",
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTab(tab.kind, tab.key);
                    }}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {launchers.map((def) => {
            const Icon = PANEL_ICONS[def.icon];
            const label = def.launcher.label();
            const enabled = def.launcher.enabled?.(scope) ?? true;
            const isCurrentKind = activeTab?.kind === def.kind;
            return (
              <Tooltip key={def.launcher.id}>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={label}
                    disabled={!enabled}
                    className={cn(isCurrentKind && "bg-accent text-accent-foreground")}
                    onClick={() => onLaunch(def, scope)}
                  >
                    <Icon className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{label}</TooltipContent>
              </Tooltip>
            );
          })}
          {!narrow ? (
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button variant="ghost" size="icon-sm" aria-label={t("panel.closePanel")} onClick={closeAside}>
                  <X className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("panel.closePanel")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.length === 0 ? (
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
              {emptyActionCount > 0 ? (
                <EmptyContent
                  className={cn(
                    "grid w-full gap-2",
                    emptyActionCount === 1 ? "max-w-[140px] grid-cols-1" : "max-w-[264px] grid-cols-2",
                  )}
                >
                  {enabledLaunchers.map((def) => {
                    const Icon = PANEL_ICONS[def.icon];
                    return (
                      <Button
                        key={def.launcher.id}
                        variant="outline"
                        size="sm"
                        className="h-8 w-full justify-start gap-2 rounded-lg border-border/70 bg-transparent px-2.5 text-xs font-normal text-foreground/90 hover:bg-accent/60 hover:text-foreground"
                        onClick={() => onLaunch(def, scope)}
                      >
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{def.launcher.label()}</span>
                      </Button>
                    );
                  })}
                  {scope.projectPath !== null ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 w-full justify-start gap-2 rounded-lg border-border/70 bg-transparent px-2.5 text-xs font-normal text-foreground/90 hover:bg-accent/60 hover:text-foreground"
                      onClick={() => {
                        if (scope.projectPath !== null) onOpenPreferredIde(scope.projectPath);
                      }}
                    >
                      <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{t("panel.ide.open")}</span>
                    </Button>
                  ) : null}
                </EmptyContent>
              ) : null}
            </Empty>
          </div>
        ) : (
          tabs.map((tab) => {
            const id = panelTabId(tab.kind, tab.key);
            const isActive = id === activeId;
            const def = kindMap.get(tab.kind);
            return (
              <div
                key={`${scope.scopeId}\0${id}`}
                role="tabpanel"
                hidden={!isActive}
                className={cn("size-full overflow-hidden", !isActive && "hidden")}
              >
                {def === undefined ? (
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
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
