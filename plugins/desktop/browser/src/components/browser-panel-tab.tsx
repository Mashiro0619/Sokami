// Right workbench panel tab hosting Sokami's isolated WebContentsView browser with navigation-scoped occlusion snapshots.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { BrowserViewportRequest, BrowserViewportResult } from "@sokami/desktop-native";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sokami/ui-desktop/components/resizable";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  Camera,
  Code2,
  ExternalLink,
  EyeOff,
  Globe,
  Lock,
  MoreHorizontal,
  Plus,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { hasIntersectingOverlay, mutationsMayAffectOverlays } from "../occlusion.ts";
import type { BrowserViewState } from "../store.ts";
import { BrowserDiagnosticsPanel } from "./browser-diagnostics.tsx";

const LOCAL_PRESETS = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:8080",
  "http://127.0.0.1:4173",
] as const;

export interface BrowserPanelTabDeps {
  readonly viewSource: Source<BrowserViewState>;
  readonly connectionSource: Source<ConnectionState>;
  readonly shellViewSource: Source<string>;
  readonly asideOpenSource: Source<boolean>;
  readonly autoRevealSource: Source<boolean | undefined>;
  readonly toolsEnabledSource: Source<boolean | undefined>;
  readonly composerAvailableSource: Source<boolean>;
  readonly t: Translate;
  readonly setViewport: (request: BrowserViewportRequest) => Promise<BrowserViewportResult>;
  readonly focusView: (tabId: string) => Promise<void>;
  readonly onSnapshotCaptured: (tabId: string, navigationRevision: number, dataUrl: string) => void;
  readonly onRefreshTabs: () => Promise<void>;
  readonly observeDiagnostics: () => () => void;
  readonly onCreateTab: (options?: { readonly url?: string; readonly ephemeral?: boolean }) => Promise<void>;
  readonly onActivateTab: (tabId: string) => Promise<void>;
  readonly onCloseTab: (tabId: string) => Promise<void>;
  readonly onNavigate: (url: string) => Promise<void>;
  readonly onHistory: (action: "back" | "forward" | "reload" | "stop") => Promise<void>;
  readonly onToggleDiagnostics: () => Promise<void>;
  readonly onRefreshDiagnostics: () => Promise<void>;
  readonly onClearDiagnostics: () => Promise<void>;
  readonly onSendDiagnosticsToAi: () => void;
  readonly onOpenDevTools: () => Promise<void>;
  readonly onOpenExternal: (url: string) => void;
  readonly onSaveScreenshot: () => Promise<void>;
  readonly onClearData: () => Promise<void>;
  readonly onToggleAutoReveal: () => void;
  readonly onToggleToolsEnabled: () => void;
}

function tabLabel(tab: BrowserViewState["tabs"][number], fallback: string): string {
  if (tab.title.trim() !== "") return tab.title.trim();
  if (tab.url === "" || tab.url === "about:blank") return fallback;
  try {
    const parsed = new URL(tab.url);
    return parsed.host || tab.url;
  } catch {
    return tab.url;
  }
}

export function BrowserPanelTab(props: PanelTabComponentProps & { readonly deps: BrowserPanelTabDeps }) {
  const { active, deps, useSource } = props;
  const { t } = deps;
  const view = useSource(deps.viewSource);
  const connected = useSource(deps.connectionSource, (c) => c.state === "connected");
  const shellView = useSource(deps.shellViewSource);
  const asideOpen = useSource(deps.asideOpenSource);
  const autoReveal = useSource(deps.autoRevealSource) !== false;
  const toolsEnabled = useSource(deps.toolsEnabledSource) !== false;
  const canSendToAi = useSource(deps.composerAvailableSource);

  const activeTab = view.tabs.find((item) => item.id === view.activeTabId) ?? null;
  const activeTabId = activeTab?.id ?? null;
  const activeUrl = activeTab?.url ?? "";
  const isBlank = activeTab === null || activeUrl === "" || activeUrl === "about:blank";
  const isHttps = activeUrl.startsWith("https://");
  const snapshotUrl = view.snapshot;
  useEffect(() => {
    if (active && connected && asideOpen && shellView === "workbench" && view.diagnosticsOpen)
      return deps.observeDiagnostics();
  }, [active, connected, asideOpen, shellView, view.diagnosticsOpen, deps]);

  const [addressDraft, setAddressDraft] = useState(isBlank ? "" : activeUrl);
  const addressFocusedRef = useRef(false);
  const submittedPendingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [occluded, setOccluded] = useState(false);

  // Store the mounted viewport element in state via callback ref so toggling `diagnosticsOpen`
  // (which swaps between bare div and `<ResizablePanelGroup>`) cleanly re-attaches observers.
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const inViewportRef = useRef(true);
  const lastShownRef = useRef<{ tabId: string | null; visible: boolean; key: string }>({
    tabId: null,
    visible: false,
    key: "",
  });
  const syncSeqRef = useRef(0);

  // Sync address bar when tab or committed URL changes (without reverting an in-flight submit or active typing).
  const prevTabIdRef = useRef<string | null>(activeTabId);
  const prevUrlRef = useRef<string>(activeUrl);
  useEffect(() => {
    const tabChanged = prevTabIdRef.current !== activeTabId;
    const urlChanged = prevUrlRef.current !== activeUrl;
    prevTabIdRef.current = activeTabId;
    prevUrlRef.current = activeUrl;
    if (tabChanged) {
      submittedPendingRef.current = false;
      setAddressDraft(isBlank ? "" : activeUrl);
      return;
    }
    if (urlChanged) {
      submittedPendingRef.current = false;
      if (!addressFocusedRef.current) {
        setAddressDraft(isBlank ? "" : activeUrl);
      }
    }
  }, [activeTabId, activeUrl, isBlank]);

  // Main applies visibility synchronously. A slow capture must never delay a newer show intent.
  const enqueueViewport = useCallback(
    (key: string, req: BrowserViewportRequest, force = false) => {
      if (!force && lastShownRef.current.key === key) return;
      const seq = ++syncSeqRef.current;
      lastShownRef.current = { tabId: req.tabId, visible: req.visible && req.tabId !== null, key };
      void deps.setViewport(req).then(
        (res) => {
          if (
            seq !== syncSeqRef.current ||
            !res.snapshotDataUrl ||
            !res.snapshotTabId ||
            res.snapshotNavigationRevision === undefined
          )
            return;
          deps.onSnapshotCaptured(res.snapshotTabId, res.snapshotNavigationRevision, res.snapshotDataUrl);
        },
        () => {
          if (seq === syncSeqRef.current) lastShownRef.current = { tabId: null, visible: false, key: "" };
        },
      );
    },
    [deps],
  );

  const syncViewport = useCallback(
    (forceHide = false) => {
      const hostReady = connected && view.available && active && asideOpen && shellView === "workbench";

      if (forceHide || !hostReady || activeTabId === null || isBlank || viewportEl === null || !inViewportRef.current) {
        const wasVisible = lastShownRef.current.visible;
        const prevShownId = lastShownRef.current.tabId;
        const captureTabId = activeTabId !== null && prevShownId === activeTabId ? activeTabId : prevShownId;
        const needCapture = wasVisible && captureTabId !== null && !isBlank && prevShownId === captureTabId;
        setOccluded(false);
        enqueueViewport(
          `hide:${captureTabId ?? "none"}`,
          { tabId: captureTabId, visible: false, captureSnapshot: needCapture },
          forceHide,
        );
        return;
      }

      const rect = viewportEl.getBoundingClientRect();
      const overlayBlocks = hasIntersectingOverlay(rect, viewportEl);
      if (overlayBlocks || rect.width < 10 || rect.height < 10) {
        const wasVisible = lastShownRef.current.visible && lastShownRef.current.tabId === activeTabId;
        setOccluded(true);
        enqueueViewport(`occluded:${activeTabId}`, {
          tabId: activeTabId,
          visible: false,
          captureSnapshot: wasVisible,
        });
        return;
      }

      setOccluded(false);
      const bx = Math.round(rect.left);
      const by = Math.round(rect.top);
      const bw = Math.round(rect.width);
      const bh = Math.round(rect.height);
      enqueueViewport(`show:${activeTabId}:${bx},${by},${bw},${bh}`, {
        tabId: activeTabId,
        visible: true,
        bounds: { x: bx, y: by, width: bw, height: bh },
      });
    },
    [active, activeTabId, asideOpen, connected, enqueueViewport, isBlank, shellView, view.available, viewportEl],
  );

  useEffect(() => {
    inViewportRef.current = true;
    let rafId = 0;
    const schedule = (): void => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncViewport(false);
      });
    };

    syncViewport(false);

    const resizeObserver = new ResizeObserver(schedule);
    if (viewportEl !== null) resizeObserver.observe(viewportEl);

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry !== undefined && entry.target === viewportEl) {
          inViewportRef.current = entry.isIntersecting;
          schedule();
        }
      },
      { threshold: 0.01 },
    );
    if (viewportEl !== null) intersectionObserver.observe(viewportEl);

    const mutationObserver = new MutationObserver((records) => {
      if (mutationsMayAffectOverlays(records)) schedule();
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "style",
        "class",
        "hidden",
        "data-state",
        "data-open",
        "data-closed",
        "data-starting-style",
        "data-ending-style",
        "data-mounted",
        "data-removed",
        "data-visible",
        "aria-hidden",
      ],
    });

    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    // P1-3: On window focus (e.g. after another window temporarily held the native WebContentsView),
    // clear our cached dedupe key and force re-sync so the focused window cleanly reclaims the view.
    const onFocus = (): void => {
      lastShownRef.current = { tabId: null, visible: false, key: "" };
      schedule();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("transitionend", schedule, true);
    document.addEventListener("animationend", schedule, true);

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", schedule);
      document.removeEventListener("transitionend", schedule, true);
      document.removeEventListener("animationend", schedule, true);
    };
  }, [syncViewport, viewportEl]);

  // Only detach on unmount if this tab instance actually held the visible native view.
  useEffect(() => {
    return () => {
      ++syncSeqRef.current;
      if (lastShownRef.current.visible) {
        lastShownRef.current = { tabId: null, visible: false, key: "" };
        void deps.setViewport({ tabId: null, visible: false, captureSnapshot: false }).catch(() => {});
      }
    };
  }, [deps]);

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const target = addressDraft.trim();
    if (target === "") return;
    submittedPendingRef.current = true;
    inputRef.current?.blur();
    void deps.onNavigate(target).finally(() => {
      submittedPendingRef.current = false;
    });
  };

  const errorCount = activeTab?.errorCount ?? 0;

  const viewportArea = (
    <div
      ref={setViewportEl}
      data-testid="browser-viewport"
      className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-background"
    >
      {!connected ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t("browser.empty.disconnected")}</span>
        </div>
      ) : !view.loaded ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : !view.available ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Globe className="size-5" />
              </EmptyMedia>
              <EmptyTitle>{t("browser.empty.title")}</EmptyTitle>
              <EmptyDescription>{t("browser.empty.unavailable")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : isBlank ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6">
          <Empty className="max-w-md border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ShieldCheck className="size-5" />
              </EmptyMedia>
              <EmptyTitle>{t("browser.empty.title")}</EmptyTitle>
              <EmptyDescription>{t("browser.empty.description")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex flex-col items-center gap-3">
              <div className="text-xs font-medium text-muted-foreground">{t("browser.empty.presets")}</div>
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {LOCAL_PRESETS.map((preset) => (
                  <Button
                    key={preset}
                    size="xs"
                    variant="secondary"
                    onClick={() => void deps.onNavigate(preset)}
                    className="rounded-full px-2.5 font-mono font-normal"
                  >
                    {preset.replace(/^http:\/\//u, "")}
                  </Button>
                ))}
              </div>
              <Badge variant="secondary" className="mt-1 gap-1 text-xs font-normal text-muted-foreground">
                <ShieldCheck className="size-3" />
                <span>{t("browser.notice.isolated")}</span>
              </Badge>
            </EmptyContent>
          </Empty>
        </div>
      ) : occluded && snapshotUrl !== null ? (
        <img
          src={snapshotUrl}
          alt={t("browser.notice.snapshotAlt")}
          className="h-full w-full object-cover object-left-top select-none"
          draggable={false}
        />
      ) : occluded ? (
        <div className="flex flex-1 items-center justify-center bg-muted/30 text-xs text-muted-foreground">
          {t("browser.notice.occluded")}
        </div>
      ) : (
        <div className="h-full w-full bg-background" />
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Inner browser tab strip */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-1.5 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scroll-fade-x no-scrollbar">
          {view.tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className={
                  isActive
                    ? "group flex h-7 max-w-44 min-w-20 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs text-foreground shadow-2xs"
                    : "group flex h-7 max-w-44 min-w-20 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted"
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void deps.onActivateTab(tab.id)}
                  className="h-auto min-w-0 flex-1 justify-start gap-1.5 px-0 py-0 text-xs font-normal hover:bg-transparent"
                >
                  {tab.loading ? (
                    <Spinner className="size-3 shrink-0" />
                  ) : tab.ephemeral ? (
                    <EyeOff className="size-3 shrink-0 text-muted-foreground" />
                  ) : (
                    <Globe className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">{tabLabel(tab, t("browser.tab.untitled"))}</span>
                </Button>
                {tab.errorCount > 0 ? (
                  <Badge variant="destructive" className="h-4.5 px-1 text-[10px] leading-none tabular-nums">
                    {tab.errorCount > 99 ? "99+" : tab.errorCount}
                  </Badge>
                ) : null}
                <IconActionButton
                  tooltip={t("browser.tab.close")}
                  size="icon-xs"
                  className="size-5 opacity-60 hover:opacity-100"
                  onClick={() => void deps.onCloseTab(tab.id)}
                >
                  <X className="size-3" />
                </IconActionButton>
              </div>
            );
          })}
        </div>
        <IconActionButton
          tooltip={t("browser.tab.new")}
          size="icon-xs"
          disabled={!connected || !view.available}
          onClick={() => void deps.onCreateTab()}
        >
          <Plus className="size-3.5" />
        </IconActionButton>
      </div>

      {/* Navigation toolbar */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border bg-background px-1.5 py-1">
        <IconActionButton
          tooltip={t("browser.nav.back")}
          size="icon-xs"
          disabled={!connected || activeTab === null || !activeTab.canGoBack}
          onClick={() => void deps.onHistory("back")}
        >
          <ArrowLeft className="size-3.5" />
        </IconActionButton>
        <IconActionButton
          tooltip={t("browser.nav.forward")}
          size="icon-xs"
          disabled={!connected || activeTab === null || !activeTab.canGoForward}
          onClick={() => void deps.onHistory("forward")}
        >
          <ArrowRight className="size-3.5" />
        </IconActionButton>
        <IconActionButton
          tooltip={activeTab?.loading ? t("browser.nav.stop") : t("browser.nav.reload")}
          size="icon-xs"
          disabled={!connected || activeTab === null || isBlank}
          onClick={() => void deps.onHistory(activeTab?.loading ? "stop" : "reload")}
        >
          {activeTab?.loading ? <X className="size-3.5" /> : <RotateCw className="size-3.5" />}
        </IconActionButton>

        <form onSubmit={handleSubmit} className="relative flex min-w-0 flex-1 items-center">
          <span className="pointer-events-none absolute left-2 flex items-center text-muted-foreground">
            {activeTab?.ephemeral ? (
              <EyeOff className="size-3" />
            ) : isHttps ? (
              <Lock className="size-3" />
            ) : (
              <Globe className="size-3" />
            )}
          </span>
          <Input
            ref={inputRef}
            value={addressDraft}
            onChange={(e) => setAddressDraft(e.target.value)}
            onFocus={(e) => {
              addressFocusedRef.current = true;
              e.currentTarget.select();
            }}
            onBlur={() => {
              addressFocusedRef.current = false;
              if (!submittedPendingRef.current) {
                setAddressDraft(isBlank ? "" : activeUrl);
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                submittedPendingRef.current = false;
                setAddressDraft(isBlank ? "" : activeUrl);
                e.currentTarget.blur();
              }
            }}
            aria-label={t("browser.nav.urlLabel")}
            placeholder={t("browser.nav.urlPlaceholder")}
            disabled={!connected || !view.available}
            className="h-7 pl-6.5 pr-2 font-mono text-xs"
          />
        </form>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant={view.diagnosticsOpen ? "secondary" : "ghost"}
                disabled={!connected || activeTab === null}
                onClick={() => void deps.onToggleDiagnostics()}
                aria-label={t("browser.action.diagnostics")}
                className="h-7 gap-1 px-1.5"
              />
            }
          >
            <Bug className="size-3.5" />
            {errorCount > 0 ? (
              <Badge variant="destructive" className="h-4.5 px-1 text-[10px] leading-none tabular-nums">
                {errorCount > 99 ? "99+" : errorCount}
              </Badge>
            ) : null}
          </TooltipTrigger>
          <TooltipContent side="bottom">{t("browser.action.diagnostics")}</TooltipContent>
        </Tooltip>

        <IconActionButton
          tooltip={t("browser.action.devTools")}
          size="icon-xs"
          disabled={!connected || activeTab === null}
          onClick={() => void deps.onOpenDevTools()}
        >
          <Code2 className="size-3.5" />
        </IconActionButton>

        <IconActionButton
          tooltip={t("browser.action.openExternal")}
          size="icon-xs"
          disabled={isBlank || (!activeUrl.startsWith("http://") && !activeUrl.startsWith("https://"))}
          onClick={() => {
            if (!isBlank) deps.onOpenExternal(activeUrl);
          }}
        >
          <ExternalLink className="size-3.5" />
        </IconActionButton>

        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("browser.action.more")}
                      disabled={!connected || !view.available}
                    />
                  }
                />
              }
            >
              <MoreHorizontal className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("browser.action.more")}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onClick={() => void deps.onCreateTab({ ephemeral: true })}>
              <EyeOff className="size-3.5" />
              <span>{t("browser.tab.newIncognito")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={isBlank} onClick={() => void deps.onSaveScreenshot()}>
              <Camera className="size-3.5" />
              <span>{t("browser.action.saveScreenshot")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={deps.onToggleAutoReveal}>
              <Globe className="size-3.5" />
              <span>{t(autoReveal ? "browser.action.autoRevealOn" : "browser.action.autoRevealOff")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={deps.onToggleToolsEnabled}>
              <ShieldCheck className="size-3.5" />
              <span>{t(toolsEnabled ? "browser.action.toolsEnabled" : "browser.action.toolsDisabled")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void deps.onClearData()}>
              <Trash2 className="size-3.5" />
              <span>{t("browser.action.clearData")}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {view.tabsError ? (
        <Alert variant="warning" className="shrink-0 rounded-none border-x-0 border-t-0 py-1.5">
          <ShieldAlert className="size-3.5" />
          <AlertDescription className="break-all text-xs">
            {t("browser.tabs.failed", { message: view.tabsError })}
            <Button size="xs" variant="outline" disabled={!connected} onClick={() => void deps.onRefreshTabs()}>
              {t("browser.tabs.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Inline error alert when last navigation failed or was blocked */}
      {activeTab?.lastError ? (
        <Alert variant="destructive" className="shrink-0 rounded-none border-x-0 border-t-0 py-1.5">
          <ShieldAlert className="size-3.5" />
          <AlertDescription className="truncate text-xs">{activeTab.lastError}</AlertDescription>
        </Alert>
      ) : null}

      {/* Main viewport + optional resizable diagnostics drawer (percent strings required by react-resizable-panels v4) */}
      <div className="min-h-0 flex-1">
        {view.diagnosticsOpen ? (
          <ResizablePanelGroup orientation="vertical" className="h-full">
            <ResizablePanel defaultSize="64%" minSize="25%">
              {viewportArea}
            </ResizablePanel>
            <ResizableHandle />
            <ResizablePanel defaultSize="36%" minSize="18%">
              <BrowserDiagnosticsPanel
                diagnostics={view.diagnostics}
                loading={view.diagnosticsLoading || !!activeTab?.loading}
                error={view.diagnosticsError}
                canSendToAi={canSendToAi && !view.tabsError}
                t={t}
                onRefresh={() => void deps.onRefreshDiagnostics()}
                onClear={() => void deps.onClearDiagnostics()}
                onSendToAi={deps.onSendDiagnosticsToAi}
                onClose={() => void deps.onToggleDiagnostics()}
              />
            </ResizablePanel>
          </ResizablePanelGroup>
        ) : (
          viewportArea
        )}
      </div>
    </div>
  );
}
