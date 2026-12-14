// The workbench view: official shadcn `Resizable` docked panels (left sidebar, bottom drawer, right aside)
// and official shadcn `Sheet` overlays on narrow viewports.
//
// Keep docked handles mounted on toggle. Resize preferences only change after user gestures.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import {
  type GroupImperativeHandle,
  type LayoutChangedMeta,
  type PanelImperativeHandle,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@sokami/ui-desktop/components/resizable";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@sokami/ui-desktop/components/sheet";
import { shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ASIDE_ID,
  ASIDE_TOGGLE_ID,
  BOTTOM_ID,
  BOTTOM_TOGGLE_ID,
  SIDEBAR_ID,
  SIDEBAR_TOGGLE_ID,
  type WorkbenchProps,
} from "../entries.ts";
import { asideMode, sidebarMode } from "../model.ts";
import {
  ASIDE_WIDTH,
  BOTTOM_HEIGHT,
  clampAsideWidth,
  clampBottomHeight,
  clampSidebarWidth,
  MAIN_MIN_WIDTH,
  SIDEBAR_WIDTH,
} from "../view-store.ts";
import { workbenchLayout } from "../workbench-layout.ts";

// Reserve no layout space and preserve the focused control's own keyboard ring.
const FOCUS_STRIP =
  "after:pointer-events-none after:absolute after:inset-x-0 after:top-0 after:z-10 after:h-0.5 [[data-window-focused=true]_&]:focus-within:after:bg-ring";

/** Keeps docked sidebar, main, bottom drawer, and right aside mounted so components never lose local state on toggle. */
export function Workbench({
  narrow,
  t,
  useStore,
  useHasAside,
  useHasBottom,
  useBottomCommand,
  keyFromEvent,
  onSidebarResize,
  onAsideResize,
  onBottomResize,
  onAsideOverlayChange,
  onBottomOverlayChange,
  dismissSidebar,
  closeAside,
  closeBottom,
  focusChat,
  renderSlot,
}: WorkbenchProps) {
  const savedWidth = useStore((state) => state.sidebarWidth);
  const collapsed = useStore((state) => state.sidebarCollapsed);
  const overlayOpen = useStore((state) => state.overlayOpen);
  const savedAsideWidth = useStore((state) => state.asideWidth);
  const asideOpen = useStore((state) => state.asideOpen);
  const asideOverlayOpen = useStore((state) => state.asideOverlayOpen);
  const savedBottomHeight = useStore((state) => state.bottomHeight);
  const bottomOpen = useStore((state) => state.bottomOpen);
  const bottomOverlayOpen = useStore((state) => state.bottomOverlayOpen);
  const returnToChat = useRef(false);
  useLayoutEffect(() => {
    if (bottomOverlayOpen) returnToChat.current = false;
  }, [bottomOverlayOpen]);
  const [mainMinHeight, setMainMinHeight] = useState(360);
  const terminalDock = useStore((state) => state.terminalDock);

  const hasAside = useHasAside();
  const hasBottom = useHasBottom();
  const bottomCommand = useBottomCommand();
  // Do not take typing, Escape or Shift-only input away from the terminal.
  const overlayKeys = bottomCommand.enabled
    ? bottomCommand.keys.filter((key) => /^(?:Ctrl\+|Cmd\+|Alt\+|Option\+|(?:Shift\+)?F\d+$)/.test(key))
    : [];

  const mode = sidebarMode(narrow, collapsed, overlayOpen);
  const sidebarDocked = mode === "docked";

  // Measure the outer workbench frame (not the transitioning inner workspace) so `asideOverlay` never flaps mid-toggle.
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameSize, setFrameSize] = useState({ width: 0, height: 0 });
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (el === null) return;
    const sync = (): void => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setFrameSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const {
    availableWidth: targetWorkspaceWidth,
    asideOverlay,
    bottomOverlay,
    maxAsideWidth,
    maxBottomHeight,
  } = workbenchLayout(frameSize, narrow, sidebarDocked ? savedWidth : 0, mainMinHeight);
  useLayoutEffect(() => {
    onAsideOverlayChange(asideOverlay);
  }, [asideOverlay, onAsideOverlayChange]);
  useLayoutEffect(() => {
    onBottomOverlayChange(bottomOverlay);
  }, [bottomOverlay, onBottomOverlayChange]);

  const asideWidth = clampAsideWidth(savedAsideWidth, maxAsideWidth);
  const bottomHeight = clampBottomHeight(savedBottomHeight, maxBottomHeight);

  const currentAsideMode = hasAside ? asideMode(asideOverlay, asideOpen, asideOverlayOpen) : "hidden";
  const asideDockedVisible = currentAsideMode === "docked";
  const asideSheetVisible = currentAsideMode === "overlay";
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (currentAsideMode === "hidden") setExpanded(false);
  }, [currentAsideMode]);
  const enlargedDock = expanded && asideDockedVisible;
  const bottomAvailable = hasBottom && terminalDock === "bottom";
  const bottomDockedAvailable = bottomAvailable && !bottomOverlay;
  const bottomVisible = bottomDockedAvailable && bottomOpen;

  const asideDockedAvailable = hasAside && !asideOverlay;
  const initialSidebarSizeRef = useRef(!narrow && sidebarDocked ? savedWidth : 0);
  const initialAsideSizeRef = useRef(asideDockedVisible ? asideWidth : 0);
  const prevAsideDockedRef = useRef(asideDockedAvailable);
  if (asideDockedAvailable && !prevAsideDockedRef.current) {
    initialAsideSizeRef.current = asideDockedVisible ? asideWidth : 0;
  }
  prevAsideDockedRef.current = asideDockedAvailable;
  const initialBottomSizeRef = useRef(bottomVisible ? bottomHeight : 0);
  const prevBottomDockedRef = useRef(bottomDockedAvailable);
  if (bottomDockedAvailable && !prevBottomDockedRef.current) {
    initialBottomSizeRef.current = bottomVisible ? bottomHeight : 0;
  }
  prevBottomDockedRef.current = bottomDockedAvailable;

  const outerGroupRef = useRef<HTMLDivElement | null>(null);
  const outerGroupHandleRef = useRef<GroupImperativeHandle | null>(null);
  const workspaceGroupRef = useRef<HTMLDivElement | null>(null);
  const workspaceGroupHandleRef = useRef<GroupImperativeHandle | null>(null);
  const centerGroupRef = useRef<HTMLDivElement | null>(null);
  const centerGroupHandleRef = useRef<GroupImperativeHandle | null>(null);
  const sidebarPanelRef = useRef<PanelImperativeHandle | null>(null);
  const asidePanelRef = useRef<PanelImperativeHandle | null>(null);
  const bottomPanelRef = useRef<PanelImperativeHandle | null>(null);

  const syncCollapsiblePanel = useCallback(
    (
      groupEl: HTMLDivElement | null,
      groupHandle: GroupImperativeHandle | null,
      panel: PanelImperativeHandle | null,
      id: string,
      visible: boolean,
      target: number,
      axis: "width" | "height",
    ): boolean => {
      if (panel === null || groupEl === null || groupHandle === null) return false;
      if (groupEl.getBoundingClientRect()[axis] <= 0) return false;
      const layout = groupHandle.getLayout();
      if (!Object.hasOwn(layout, id)) return false;
      if (!visible) {
        if (!panel.isCollapsed()) panel.collapse();
        return true;
      }
      if (panel.isCollapsed() || Math.abs(Math.round(panel.getSize().inPixels) - target) > 1) {
        panel.resize(target);
      }
      return !panel.isCollapsed() && Math.abs(Math.round(panel.getSize().inPixels) - target) <= 1;
    },
    [],
  );

  // Track the real DOM width of `workspaceGroup` so `aside` recovers to `savedAsideWidth`
  // once an async `sidebar.collapse()` or window grow actually widens the inner group.
  useLayoutEffect(() => {
    const el = workspaceGroupRef.current;
    if (el === null) return;
    const sync = (): void => {
      const width = Math.round(el.getBoundingClientRect().width);
      setWorkspaceWidth((prev) => (prev === width ? prev : width));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (frameSize.width <= 0) return;
    const apply = (): boolean =>
      syncCollapsiblePanel(
        outerGroupRef.current,
        outerGroupHandleRef.current,
        sidebarPanelRef.current,
        "sidebar",
        !narrow && sidebarDocked,
        savedWidth,
        "width",
      );
    if (apply()) return;
    const frame = requestAnimationFrame(() => {
      apply();
    });
    return () => cancelAnimationFrame(frame);
  }, [narrow, frameSize.width, sidebarDocked, savedWidth, syncCollapsiblePanel]);

  useEffect(() => {
    if (!asideDockedAvailable || frameSize.width <= 0) return;
    const apply = (): boolean => {
      const groupEl = workspaceGroupRef.current;
      // Wait for an async sidebar collapse/expand to update `workspaceGroup`'s real width before resizing `aside`.
      if (
        asideDockedVisible &&
        groupEl !== null &&
        Math.round(groupEl.getBoundingClientRect().width) + 4 < targetWorkspaceWidth &&
        (workspaceWidth === 0 || workspaceWidth + 4 < targetWorkspaceWidth)
      ) {
        return false;
      }
      return syncCollapsiblePanel(
        groupEl,
        workspaceGroupHandleRef.current,
        asidePanelRef.current,
        "aside",
        asideDockedVisible,
        asideWidth,
        "width",
      );
    };
    if (apply()) return;
    const frame = requestAnimationFrame(() => {
      apply();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    asideDockedAvailable,
    frameSize.width,
    workspaceWidth,
    targetWorkspaceWidth,
    asideDockedVisible,
    asideWidth,
    syncCollapsiblePanel,
  ]);

  useEffect(() => {
    if (!bottomDockedAvailable || frameSize.height <= 0) return;
    const apply = (): boolean =>
      syncCollapsiblePanel(
        centerGroupRef.current,
        centerGroupHandleRef.current,
        bottomPanelRef.current,
        "bottom",
        bottomVisible,
        bottomHeight,
        "height",
      );
    if (apply()) return;
    const frame = requestAnimationFrame(() => {
      apply();
    });
    return () => cancelAnimationFrame(frame);
  }, [bottomDockedAvailable, frameSize.height, bottomVisible, bottomHeight, syncCollapsiblePanel]);

  // Restore focus to the corresponding toggle button when a docked panel hides while holding focus.
  const sidebarRef = useRef<HTMLElement>(null);
  const wasSidebarDocked = useRef(sidebarDocked);
  useLayoutEffect(() => {
    const element = sidebarRef.current;
    if (!narrow && element !== null && !sidebarDocked && wasSidebarDocked.current) {
      if (element.contains(document.activeElement)) document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
    }
    wasSidebarDocked.current = sidebarDocked;
  }, [narrow, sidebarDocked]);

  const asideRef = useRef<HTMLElement>(null);
  const wasAsideDocked = useRef(asideDockedVisible);
  useLayoutEffect(() => {
    const element = asideRef.current;
    if (!asideOverlay && element !== null && !asideDockedVisible && wasAsideDocked.current) {
      if (element.contains(document.activeElement)) document.getElementById(ASIDE_TOGGLE_ID)?.focus();
    }
    wasAsideDocked.current = asideDockedVisible;
  }, [asideOverlay, asideDockedVisible]);

  const bottomRef = useRef<HTMLDivElement>(null);
  const wasBottomVisible = useRef(bottomVisible);
  useLayoutEffect(() => {
    const element = bottomRef.current;
    if (element !== null && !bottomVisible && wasBottomVisible.current) {
      if (element.contains(document.activeElement)) document.getElementById(BOTTOM_TOGGLE_ID)?.focus();
    }
    wasBottomVisible.current = bottomVisible;
  }, [bottomVisible]);

  // Sidebar scroll dividers (only listen to the sidebar's own ScrollArea viewport, never nested controls).
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const [sectionEl, setSectionEl] = useState<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const measure = useCallback((viewport: Element): void => {
    const top = viewport.scrollTop > 0;
    const bottom = viewport.scrollTop + viewport.clientHeight < viewport.scrollHeight - 1;
    setEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);
  useEffect(() => {
    const viewport = sectionEl?.querySelector('[data-slot="scroll-area-viewport"]');
    if (viewport === null || viewport === undefined) return;
    measure(viewport);
    const observer = new ResizeObserver(() => measure(viewport));
    observer.observe(viewport);
    if (contentRef.current !== null) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [measure, sectionEl]);

  const handleOuterLayoutChanged = useCallback(
    (_layout: unknown, meta: LayoutChangedMeta) => {
      if (!meta.isUserInteraction || !sidebarDocked) return;
      const panel = sidebarPanelRef.current;
      if (panel === null) return;
      const pixels = panel.getSize().inPixels;
      if (panel.isCollapsed() || pixels < SIDEBAR_WIDTH.min) {
        panel.resize(SIDEBAR_WIDTH.min);
        if (savedWidth !== SIDEBAR_WIDTH.min) onSidebarResize(SIDEBAR_WIDTH.min);
        return;
      }
      const next = clampSidebarWidth(pixels);
      if (next !== savedWidth) onSidebarResize(next);
    },
    [sidebarDocked, savedWidth, onSidebarResize],
  );

  const handleWorkspaceLayoutChanged = useCallback(
    (_layout: unknown, meta: LayoutChangedMeta) => {
      if (!meta.isUserInteraction || !asideDockedVisible) return;
      const panel = asidePanelRef.current;
      if (panel === null) return;
      const pixels = panel.getSize().inPixels;
      if (panel.isCollapsed() || pixels < ASIDE_WIDTH.min) {
        panel.resize(ASIDE_WIDTH.min);
        if (savedAsideWidth !== ASIDE_WIDTH.min) onAsideResize(ASIDE_WIDTH.min);
        return;
      }
      const next = clampAsideWidth(pixels, maxAsideWidth);
      if (next !== savedAsideWidth) onAsideResize(next);
    },
    [asideDockedVisible, maxAsideWidth, savedAsideWidth, onAsideResize],
  );

  const handleCenterLayoutChanged = useCallback(
    (_layout: unknown, meta: LayoutChangedMeta) => {
      if (!meta.isUserInteraction || !bottomVisible) return;
      const panel = bottomPanelRef.current;
      if (panel === null) return;
      const pixels = panel.getSize().inPixels;
      if (panel.isCollapsed() || pixels < BOTTOM_HEIGHT.min) {
        panel.resize(BOTTOM_HEIGHT.min);
        if (savedBottomHeight !== BOTTOM_HEIGHT.min) onBottomResize(BOTTOM_HEIGHT.min);
        return;
      }
      const next = clampBottomHeight(pixels, maxBottomHeight);
      if (next !== savedBottomHeight) onBottomResize(next);
    },
    [bottomVisible, maxBottomHeight, savedBottomHeight, onBottomResize],
  );

  const renderSidebarNav = (inertWhenHidden: boolean, overlay: boolean) => (
    <nav
      ref={sidebarRef}
      id={SIDEBAR_ID}
      aria-label={t("shell.sidebar.label")}
      inert={inertWhenHidden}
      className={cn("relative flex h-full w-full flex-col bg-sidebar text-sidebar-foreground", FOCUS_STRIP)}
    >
      <div
        className={cn(
          "flex shrink-0 flex-col gap-0.5 px-2 pt-2 pb-1 empty:hidden",
          overlay && "[&>:first-child]:w-[calc(100%-2.25rem)]",
        )}
      >
        {renderSlot("workbench.sidebar.top", { dismissSidebar })}
      </div>
      <Separator className={cn("shrink-0", edges.top ? "bg-sidebar-border" : "bg-transparent")} />
      <ScrollArea
        ref={setSectionEl}
        className="min-h-0 flex-1"
        onScrollCapture={(event) => {
          if (event.target instanceof Element && event.target.matches('[data-slot="scroll-area-viewport"]')) {
            measure(event.target);
          }
        }}
      >
        <div ref={contentRef} className="flex flex-col gap-3 px-2 py-2">
          {renderSlot("workbench.sidebar.section", { dismissSidebar })}
        </div>
      </ScrollArea>
      <Separator className={cn("shrink-0 transition-colors", edges.bottom ? "bg-sidebar-border" : "bg-transparent")} />
      <div className="flex shrink-0 flex-col gap-1 p-2 empty:hidden">
        {renderSlot("workbench.sidebar.bottom", { dismissSidebar })}
      </div>
    </nav>
  );

  const centerColumn = (
    <ResizablePanelGroup
      elementRef={centerGroupRef}
      groupRef={centerGroupHandleRef}
      orientation="vertical"
      onLayoutChanged={handleCenterLayoutChanged}
    >
      <ResizablePanel id="main" minSize={bottomDockedAvailable ? mainMinHeight : 0} className="min-h-0 min-w-0">
        <main className={cn("relative isolate size-full overflow-hidden bg-background", FOCUS_STRIP)}>
          {renderSlot("workbench.main", {
            minPaneWidth: MAIN_MIN_WIDTH,
            availableHeight: Math.max(0, frameSize.height - 1),
            onMinHeightChange: setMainMinHeight,
          })}
        </main>
      </ResizablePanel>
      {bottomDockedAvailable ? (
        <>
          <ResizableHandle
            collapsed={!bottomVisible}
            disabled={!bottomVisible}
            aria-hidden={!bottomVisible}
            aria-label={t("shell.bottom.resize")}
            aria-controls={BOTTOM_ID}
            disableDoubleClick
            onDoubleClick={() => {
              const next = clampBottomHeight(BOTTOM_HEIGHT.initial, maxBottomHeight);
              bottomPanelRef.current?.resize(next);
              onBottomResize(next);
            }}
          />
          <ResizablePanel
            id="bottom"
            panelRef={bottomPanelRef}
            defaultSize={initialBottomSizeRef.current}
            minSize={BOTTOM_HEIGHT.min}
            maxSize={BOTTOM_HEIGHT.max}
            collapsible
            collapsedSize={0}
            collapsedThreshold={BOTTOM_HEIGHT.min}
            groupResizeBehavior="preserve-pixel-size"
            className="min-h-0 min-w-0 overflow-hidden bg-background"
          >
            <div
              ref={bottomRef}
              id={BOTTOM_ID}
              inert={!bottomVisible}
              className={cn("relative size-full overflow-hidden", FOCUS_STRIP)}
            >
              {renderSlot("workbench.bottom", { closeBottom })}
            </div>
          </ResizablePanel>
        </>
      ) : null}
    </ResizablePanelGroup>
  );

  const workspaceArea = (
    <div
      className={cn(
        "relative flex size-full min-w-0 overflow-hidden border-t border-border/80 bg-background",
        sidebarDocked && "rounded-tl-xl border-l",
      )}
    >
      <ResizablePanelGroup
        elementRef={workspaceGroupRef}
        groupRef={workspaceGroupHandleRef}
        orientation="horizontal"
        onLayoutChanged={handleWorkspaceLayoutChanged}
      >
        <ResizablePanel id="center" minSize={MAIN_MIN_WIDTH} className="min-h-0 min-w-0 overflow-hidden">
          <div className="size-full" inert={enlargedDock}>
            {centerColumn}
          </div>
        </ResizablePanel>
        {hasAside && !asideOverlay ? (
          <>
            <ResizableHandle
              collapsed={!asideDockedVisible}
              disabled={!asideDockedVisible || enlargedDock}
              aria-hidden={!asideDockedVisible || enlargedDock}
              aria-label={t("shell.aside.resize")}
              aria-controls={ASIDE_ID}
              disableDoubleClick
              onDoubleClick={() => {
                const next = clampAsideWidth(ASIDE_WIDTH.initial, maxAsideWidth);
                asidePanelRef.current?.resize(next);
                onAsideResize(next);
              }}
            />
            <ResizablePanel
              id="aside"
              panelRef={asidePanelRef}
              defaultSize={initialAsideSizeRef.current}
              minSize={ASIDE_WIDTH.min}
              maxSize={ASIDE_WIDTH.max}
              collapsible
              collapsedSize={0}
              collapsedThreshold={ASIDE_WIDTH.min}
              groupResizeBehavior="preserve-pixel-size"
              className="min-h-0 min-w-0 overflow-hidden bg-background"
            >
              <aside
                ref={asideRef}
                id={ASIDE_ID}
                aria-label={t("shell.aside.label")}
                inert={!asideDockedVisible}
                className={cn(
                  "relative size-full overflow-hidden bg-background",
                  FOCUS_STRIP,
                  enlargedDock && "absolute inset-0 z-20",
                )}
              >
                {renderSlot("workbench.aside", { narrow: false, closeAside, expanded, onExpandedChange: setExpanded })}
              </aside>
            </ResizablePanel>
          </>
        ) : null}
      </ResizablePanelGroup>
    </div>
  );

  const sidebarHandleActive = !narrow && sidebarDocked;

  return (
    <div ref={frameRef} className="relative flex size-full overflow-hidden bg-sidebar">
      <ResizablePanelGroup
        elementRef={outerGroupRef}
        groupRef={outerGroupHandleRef}
        orientation="horizontal"
        onLayoutChanged={handleOuterLayoutChanged}
      >
        <ResizablePanel
          id="sidebar"
          panelRef={sidebarPanelRef}
          defaultSize={initialSidebarSizeRef.current}
          minSize={SIDEBAR_WIDTH.min}
          maxSize={SIDEBAR_WIDTH.max}
          collapsible
          collapsedSize={0}
          collapsedThreshold={SIDEBAR_WIDTH.min}
          groupResizeBehavior="preserve-pixel-size"
          className="min-h-0 min-w-0 overflow-hidden bg-sidebar"
        >
          {narrow ? null : renderSidebarNav(!sidebarDocked, false)}
        </ResizablePanel>
        <ResizableHandle
          collapsed={!sidebarHandleActive}
          disabled={!sidebarHandleActive}
          aria-hidden={!sidebarHandleActive}
          aria-label={t("shell.sidebar.resize")}
          aria-controls={SIDEBAR_ID}
          disableDoubleClick
          className={cn(sidebarHandleActive && "mt-3.5 w-0 bg-transparent after:w-2")}
          onDoubleClick={() => {
            sidebarPanelRef.current?.resize(SIDEBAR_WIDTH.initial);
            onSidebarResize(SIDEBAR_WIDTH.initial);
          }}
        />
        <ResizablePanel
          id="workspace"
          minSize={narrow ? 0 : MAIN_MIN_WIDTH}
          className="min-h-0 min-w-0 overflow-hidden"
        >
          {workspaceArea}
        </ResizablePanel>
      </ResizablePanelGroup>

      {narrow ? (
        <Sheet
          open={overlayOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) dismissSidebar();
          }}
        >
          <SheetContent
            side="left"
            keepMounted
            showCloseButton
            closeLabel={t("shell.titlebar.collapseSidebar")}
            finalFocus={() => document.getElementById(SIDEBAR_TOGGLE_ID)}
            className="w-[280px] max-w-[calc(100vw-3rem)] gap-0 border-sidebar-border bg-sidebar p-0 text-sidebar-foreground sm:max-w-[280px]"
          >
            <SheetTitle className="sr-only">{t("shell.sidebar.label")}</SheetTitle>
            <SheetDescription className="sr-only">{t("shell.sidebar.label")}</SheetDescription>
            {renderSidebarNav(!overlayOpen, true)}
          </SheetContent>
        </Sheet>
      ) : null}

      {bottomAvailable && bottomOverlay ? (
        <Sheet
          open={bottomOverlayOpen}
          onOpenChange={(open) => {
            if (!open) closeBottom();
          }}
        >
          <SheetContent
            side="bottom"
            keepMounted
            inert={!bottomOverlayOpen}
            onKeyDownCapture={(event) => {
              // xterm consumes keydown before it reaches the window's command dispatcher.
              if (
                !bottomOverlayOpen ||
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                overlayKeys.length === 0 ||
                !event.currentTarget.contains(event.target as Node)
              )
                return;
              const key = keyFromEvent(event.nativeEvent);
              if (!key || !overlayKeys.includes(shortcutLabel(key))) return;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) closeBottom();
            }}
            finalFocus={() => {
              if (!returnToChat.current) return document.getElementById(BOTTOM_TOGGLE_ID);
              returnToChat.current = false;
              focusChat();
              return false;
            }}
            className="h-[min(72dvh,28rem)] gap-0 bg-background p-0"
          >
            <div className="flex h-9 shrink-0 items-center gap-2 border-b px-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  returnToChat.current = true;
                  closeBottom();
                }}
              >
                <ArrowLeft aria-hidden="true" />
                {t("shell.bottom.backToChat")}
              </Button>
              <SheetTitle className="truncate text-sm font-medium">{t("shell.bottom.title")}</SheetTitle>
              {overlayKeys[0] && (
                <Kbd className="ml-auto shrink-0" title={t("shell.command.toggleBottom")}>
                  {overlayKeys[0]}
                </Kbd>
              )}
            </div>
            <SheetDescription className="sr-only">{t("shell.bottom.backToChat")}</SheetDescription>
            <div
              id={BOTTOM_ID}
              inert={!bottomOverlayOpen}
              className={cn("relative min-h-0 flex-1 overflow-hidden", FOCUS_STRIP)}
            >
              {renderSlot("workbench.bottom", { closeBottom })}
            </div>
          </SheetContent>
        </Sheet>
      ) : null}

      {hasAside && asideOverlay ? (
        <Sheet
          open={asideSheetVisible}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) closeAside();
          }}
        >
          <SheetContent
            side="right"
            keepMounted
            finalFocus={() => document.getElementById(ASIDE_TOGGLE_ID)}
            className={cn(
              "gap-0 bg-background p-0",
              expanded
                ? "w-screen max-w-none sm:max-w-none"
                : "w-[min(28rem,calc(100vw-4.5rem))] max-w-[calc(100vw-4.5rem)] sm:max-w-[min(28rem,calc(100vw-4.5rem))]",
            )}
          >
            <SheetTitle className="sr-only">{t("shell.aside.label")}</SheetTitle>
            <SheetDescription className="sr-only">{t("shell.aside.label")}</SheetDescription>
            <aside
              id={ASIDE_ID}
              aria-label={t("shell.aside.label")}
              inert={!asideSheetVisible}
              className={cn("relative size-full overflow-hidden bg-background", FOCUS_STRIP)}
            >
              {renderSlot("workbench.aside", { narrow: true, closeAside, expanded, onExpandedChange: setExpanded })}
            </aside>
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  );
}
