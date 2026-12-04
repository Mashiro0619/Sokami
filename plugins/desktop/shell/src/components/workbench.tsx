// The workbench view: left sidebar, center column (main conversation + bottom drawer), and right workbench aside.

import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ASIDE_ID,
  ASIDE_TOGGLE_ID,
  BOTTOM_ID,
  BOTTOM_TOGGLE_ID,
  SIDEBAR_ID,
  SIDEBAR_TOGGLE_ID,
  type WorkbenchProps,
} from "../entries.ts";
import { sidebarMode } from "../model.ts";
import {
  ASIDE_WIDTH,
  BOTTOM_HEIGHT,
  clampAsideWidth,
  clampBottomHeight,
  clampSidebarWidth,
  MAIN_MIN_WIDTH,
  SIDEBAR_WIDTH,
} from "../view-store.ts";

const FOCUSABLE = 'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])';
const MAIN_MIN_HEIGHT = 200;

interface Drag {
  readonly start: number;
  readonly from: number;
  readonly current: number;
}

/** Keeps sidebar, main, bottom drawer, and right aside mounted so components never lose local state on toggle. */
export function Workbench({
  narrow,
  t,
  useStore,
  useHasAside,
  useHasBottom,
  onSidebarResize,
  onAsideResize,
  onBottomResize,
  dismissSidebar,
  closeAside,
  closeBottom,
  renderSlot,
}: WorkbenchProps) {
  const savedWidth = useStore((state) => state.sidebarWidth);
  const collapsed = useStore((state) => state.sidebarCollapsed);
  const overlayOpen = useStore((state) => state.overlayOpen);
  const savedAsideWidth = useStore((state) => state.asideWidth);
  const asideOpen = useStore((state) => state.asideOpen);
  const savedBottomHeight = useStore((state) => state.bottomHeight);
  const bottomOpen = useStore((state) => state.bottomOpen);
  const terminalDock = useStore((state) => state.terminalDock);

  const hasAside = useHasAside();
  const hasBottom = useHasBottom();

  const mode = sidebarMode(narrow, collapsed, overlayOpen);
  const visible = mode !== "hidden";

  // Measure available workspace area (right of the sidebar) so docked aside always reserves MAIN_MIN_WIDTH.
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [workspaceSize, setWorkspaceSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = workspaceRef.current;
    if (el === null) return;
    const sync = (): void => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setWorkspaceSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const asideOverlay = narrow || (workspaceSize.width > 0 && workspaceSize.width < MAIN_MIN_WIDTH + ASIDE_WIDTH.min);
  const maxAsideWidth =
    workspaceSize.width > 0
      ? Math.min(ASIDE_WIDTH.max, Math.max(ASIDE_WIDTH.min, workspaceSize.width - MAIN_MIN_WIDTH))
      : ASIDE_WIDTH.max;
  const maxBottomHeight =
    workspaceSize.height > 0
      ? Math.min(BOTTOM_HEIGHT.max, Math.max(BOTTOM_HEIGHT.min, workspaceSize.height - MAIN_MIN_HEIGHT))
      : BOTTOM_HEIGHT.max;

  const [sidebarDrag, setSidebarDrag] = useState<Drag | null>(null);
  const [asideDrag, setAsideDrag] = useState<Drag | null>(null);
  const [bottomDrag, setBottomDrag] = useState<Drag | null>(null);

  const sidebarWidth = sidebarDrag?.current ?? savedWidth;
  const asideWidth = clampAsideWidth(asideDrag?.current ?? savedAsideWidth, maxAsideWidth);
  const bottomHeight = clampBottomHeight(bottomDrag?.current ?? savedBottomHeight, maxBottomHeight);

  const asideVisible = hasAside && asideOpen;
  const bottomVisible = hasBottom && terminalDock === "bottom" && bottomOpen;

  // Close the narrow full-width aside overlay on Escape (letting the higher-z sidebar overlay close first).
  useEffect(() => {
    if (!asideOverlay || !asideVisible || mode === "overlay") return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      closeAside();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [asideOverlay, asideVisible, mode, closeAside]);

  const sidebar = useRef<HTMLElement>(null);
  const wasVisible = useRef(visible);
  useLayoutEffect(() => {
    const element = sidebar.current;
    if (element !== null && visible !== wasVisible.current) {
      if (visible && mode === "overlay") element.querySelector<HTMLElement>(FOCUSABLE)?.focus();
      if (!visible && element.contains(document.activeElement)) document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
    }
    wasVisible.current = visible;
  }, [visible, mode]);

  const asideRef = useRef<HTMLElement>(null);
  const wasAsideVisible = useRef(asideVisible);
  useLayoutEffect(() => {
    const element = asideRef.current;
    if (element !== null && asideVisible !== wasAsideVisible.current) {
      if (!asideVisible && element.contains(document.activeElement)) {
        document.getElementById(ASIDE_TOGGLE_ID)?.focus();
      }
    }
    wasAsideVisible.current = asideVisible;
  }, [asideVisible]);

  const bottomRef = useRef<HTMLDivElement>(null);
  const wasBottomVisible = useRef(bottomVisible);
  useLayoutEffect(() => {
    const element = bottomRef.current;
    if (element !== null && bottomVisible !== wasBottomVisible.current) {
      if (!bottomVisible && element.contains(document.activeElement)) {
        document.getElementById(BOTTOM_TOGGLE_ID)?.focus();
      }
    }
    wasBottomVisible.current = bottomVisible;
  }, [bottomVisible]);

  // Sidebar scroll dividers.
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const section = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const measure = useCallback((viewport: Element): void => {
    const top = viewport.scrollTop > 0;
    const bottom = viewport.scrollTop + viewport.clientHeight < viewport.scrollHeight - 1;
    setEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);
  useEffect(() => {
    const viewport = section.current?.querySelector('[data-slot="scroll-area-viewport"]');
    if (viewport === null || viewport === undefined) return;
    const observer = new ResizeObserver(() => measure(viewport));
    observer.observe(viewport);
    if (content.current !== null) observer.observe(content.current);
    return () => observer.disconnect();
  }, [measure]);

  // Sidebar resize handlers.
  const onSidebarPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setSidebarDrag({ start: event.clientX, from: savedWidth, current: savedWidth });
  };
  const onSidebarPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (sidebarDrag === null) return;
    setSidebarDrag({
      ...sidebarDrag,
      current: clampSidebarWidth(sidebarDrag.from + event.clientX - sidebarDrag.start),
    });
  };
  const onSidebarPointerUp = (): void => {
    if (sidebarDrag === null) return;
    if (sidebarDrag.current !== sidebarDrag.from) onSidebarResize(sidebarDrag.current);
    setSidebarDrag(null);
  };
  const onSidebarKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      if (sidebarDrag === null) return;
      event.preventDefault();
      setSidebarDrag(null);
      return;
    }
    const target =
      event.key === "ArrowLeft"
        ? savedWidth - SIDEBAR_WIDTH.step
        : event.key === "ArrowRight"
          ? savedWidth + SIDEBAR_WIDTH.step
          : event.key === "Home"
            ? SIDEBAR_WIDTH.min
            : event.key === "End"
              ? SIDEBAR_WIDTH.max
              : null;
    if (target === null) return;
    event.preventDefault();
    onSidebarResize(clampSidebarWidth(target));
  };

  // Right aside resize handlers (dragging left widens aside).
  const onAsidePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setAsideDrag({ start: event.clientX, from: asideWidth, current: asideWidth });
  };
  const onAsidePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (asideDrag === null) return;
    setAsideDrag({
      ...asideDrag,
      current: clampAsideWidth(asideDrag.from + (asideDrag.start - event.clientX), maxAsideWidth),
    });
  };
  const onAsidePointerUp = (): void => {
    if (asideDrag === null) return;
    if (asideDrag.current !== asideDrag.from) onAsideResize(asideDrag.current);
    setAsideDrag(null);
  };
  const onAsideKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      if (asideDrag === null) return;
      event.preventDefault();
      setAsideDrag(null);
      return;
    }
    const target =
      event.key === "ArrowLeft"
        ? asideWidth + ASIDE_WIDTH.step
        : event.key === "ArrowRight"
          ? asideWidth - ASIDE_WIDTH.step
          : event.key === "Home"
            ? ASIDE_WIDTH.min
            : event.key === "End"
              ? maxAsideWidth
              : null;
    if (target === null) return;
    event.preventDefault();
    onAsideResize(clampAsideWidth(target, maxAsideWidth));
  };

  // Bottom drawer resize handlers (dragging up increases drawer height).
  const onBottomPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setBottomDrag({ start: event.clientY, from: bottomHeight, current: bottomHeight });
  };
  const onBottomPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (bottomDrag === null) return;
    setBottomDrag({
      ...bottomDrag,
      current: clampBottomHeight(bottomDrag.from + (bottomDrag.start - event.clientY), maxBottomHeight),
    });
  };
  const onBottomPointerUp = (): void => {
    if (bottomDrag === null) return;
    if (bottomDrag.current !== bottomDrag.from) onBottomResize(bottomDrag.current);
    setBottomDrag(null);
  };
  const onBottomKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      if (bottomDrag === null) return;
      event.preventDefault();
      setBottomDrag(null);
      return;
    }
    const target =
      event.key === "ArrowUp"
        ? bottomHeight + BOTTOM_HEIGHT.step
        : event.key === "ArrowDown"
          ? bottomHeight - BOTTOM_HEIGHT.step
          : event.key === "Home"
            ? BOTTOM_HEIGHT.min
            : event.key === "End"
              ? maxBottomHeight
              : null;
    if (target === null) return;
    event.preventDefault();
    onBottomResize(clampBottomHeight(target, maxBottomHeight));
  };

  return (
    <div className="relative flex size-full overflow-hidden">
      <div
        className={cn(
          "shrink-0 transition-[width] duration-150 ease-out",
          !narrow && "overflow-hidden",
          sidebarDrag !== null && "transition-none",
        )}
        style={{ width: mode === "docked" ? sidebarWidth : 0 }}
      >
        <nav
          ref={sidebar}
          id={SIDEBAR_ID}
          aria-label={t("shell.sidebar.label")}
          inert={!visible}
          className={cn(
            "flex h-full flex-col bg-sidebar text-sidebar-foreground",
            narrow &&
              "absolute inset-y-0 left-0 z-40 border-r border-sidebar-border transition-transform duration-150 ease-out",
            narrow && (visible ? "translate-x-0 shadow-lg" : "-translate-x-full"),
          )}
          style={{ width: sidebarWidth }}
        >
          <div className="flex shrink-0 flex-col gap-1 px-2 pt-2 pb-1 empty:hidden">
            {renderSlot("workbench.sidebar.top", { dismissSidebar })}
          </div>
          <Separator className={cn("shrink-0", edges.top ? "bg-sidebar-border" : "bg-transparent")} />
          <ScrollArea
            ref={section}
            className="min-h-0 flex-1"
            onScrollCapture={(event) => {
              if (event.target instanceof Element) measure(event.target);
            }}
          >
            <div ref={content} className="flex flex-col gap-3 px-2 py-2">
              {renderSlot("workbench.sidebar.section", { dismissSidebar })}
            </div>
          </ScrollArea>
          <Separator className={cn("shrink-0", edges.bottom ? "bg-sidebar-border" : "bg-sidebar-border/60")} />
          <div className="flex shrink-0 flex-col gap-1 p-2 empty:hidden">
            {renderSlot("workbench.sidebar.bottom", { dismissSidebar })}
          </div>
        </nav>
      </div>
      {mode === "docked" ? (
        // biome-ignore lint/a11y/useSemanticElements: a focusable separator is a widget with a value; `hr` is not.
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_WIDTH.min}
          aria-valuemax={SIDEBAR_WIDTH.max}
          aria-valuenow={sidebarWidth}
          aria-label={t("shell.sidebar.resize")}
          aria-controls={SIDEBAR_ID}
          className="group absolute top-3.5 bottom-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none outline-none"
          style={{ left: sidebarWidth }}
          onPointerDown={onSidebarPointerDown}
          onPointerMove={onSidebarPointerMove}
          onPointerUp={onSidebarPointerUp}
          onPointerCancel={() => setSidebarDrag(null)}
          onDoubleClick={() => onSidebarResize(SIDEBAR_WIDTH.initial)}
          onKeyDown={onSidebarKeyDown}
        >
          <div
            className={cn(
              "mx-auto h-full w-0.5 group-hover:bg-ring group-focus-visible:bg-ring",
              sidebarDrag !== null && "bg-ring",
            )}
          />
        </div>
      ) : null}

      <div
        ref={workspaceRef}
        className={cn(
          "relative flex min-w-0 flex-1 overflow-hidden border-t border-border bg-background",
          mode === "docked" && "rounded-tl-xl border-l",
        )}
      >
        <div inert={mode === "overlay"} className="relative flex size-full min-w-0 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            <main inert={asideOverlay && asideVisible} className="isolate min-h-0 flex-1 overflow-hidden bg-background">
              {renderSlot("workbench.main")}
            </main>

            {hasBottom && terminalDock === "bottom" && bottomVisible && !(asideOverlay && asideVisible) ? (
              // biome-ignore lint/a11y/useSemanticElements: a focusable separator is a widget with a value; `hr` is not.
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="horizontal"
                aria-valuemin={BOTTOM_HEIGHT.min}
                aria-valuemax={maxBottomHeight}
                aria-valuenow={bottomHeight}
                aria-label={t("shell.bottom.resize")}
                aria-controls={BOTTOM_ID}
                className="group absolute inset-x-0 z-10 flex h-2 translate-y-1/2 cursor-row-resize touch-none items-center outline-none"
                style={{ bottom: bottomHeight }}
                onPointerDown={onBottomPointerDown}
                onPointerMove={onBottomPointerMove}
                onPointerUp={onBottomPointerUp}
                onPointerCancel={() => setBottomDrag(null)}
                onDoubleClick={() => onBottomResize(BOTTOM_HEIGHT.initial)}
                onKeyDown={onBottomKeyDown}
              >
                <div
                  className={cn(
                    "my-auto h-0.5 w-full group-hover:bg-ring group-focus-visible:bg-ring",
                    bottomDrag !== null && "bg-ring",
                  )}
                />
              </div>
            ) : null}

            {hasBottom && terminalDock === "bottom" ? (
              <div
                ref={bottomRef}
                id={BOTTOM_ID}
                inert={!bottomVisible || (asideOverlay && asideVisible)}
                className={cn(
                  "relative shrink-0 overflow-hidden bg-background transition-[height] duration-150 ease-out",
                  bottomVisible && "border-t border-border",
                  bottomDrag !== null && "transition-none",
                )}
                style={{ height: bottomVisible ? bottomHeight : 0 }}
              >
                <div className="size-full overflow-hidden" style={{ height: bottomHeight }}>
                  {renderSlot("workbench.bottom", { closeBottom })}
                </div>
              </div>
            ) : null}
          </div>

          {hasAside && !asideOverlay && asideVisible ? (
            // biome-ignore lint/a11y/useSemanticElements: a focusable separator is a widget with a value; `hr` is not.
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-valuemin={ASIDE_WIDTH.min}
              aria-valuemax={maxAsideWidth}
              aria-valuenow={asideWidth}
              aria-label={t("shell.aside.resize")}
              aria-controls={ASIDE_ID}
              className="group absolute inset-y-0 z-10 w-2 translate-x-1/2 cursor-col-resize touch-none outline-none"
              style={{ right: asideWidth }}
              onPointerDown={onAsidePointerDown}
              onPointerMove={onAsidePointerMove}
              onPointerUp={onAsidePointerUp}
              onPointerCancel={() => setAsideDrag(null)}
              onDoubleClick={() => onAsideResize(ASIDE_WIDTH.initial)}
              onKeyDown={onAsideKeyDown}
            >
              <div
                className={cn(
                  "mx-auto h-full w-0.5 group-hover:bg-ring group-focus-visible:bg-ring",
                  asideDrag !== null && "bg-ring",
                )}
              />
            </div>
          ) : null}

          {hasAside ? (
            <div
              className={cn(
                asideOverlay
                  ? "absolute inset-0 z-30 overflow-hidden"
                  : "relative shrink-0 overflow-hidden transition-[width] duration-150 ease-out",
                asideOverlay && !asideVisible && "pointer-events-none",
                !asideOverlay && asideDrag !== null && "transition-none",
              )}
              style={asideOverlay ? undefined : { width: asideVisible ? asideWidth : 0 }}
            >
              <aside
                ref={asideRef}
                id={ASIDE_ID}
                aria-label={t("shell.aside.label")}
                inert={!asideVisible}
                className={cn(
                  "size-full bg-background",
                  asideOverlay
                    ? cn(
                        "transition-transform duration-150 ease-out",
                        asideVisible ? "translate-x-0" : "pointer-events-none translate-x-full",
                      )
                    : "border-l border-border",
                )}
                style={asideOverlay ? undefined : { width: asideWidth }}
              >
                {renderSlot("workbench.aside", { narrow: asideOverlay, closeAside })}
              </aside>
            </div>
          ) : null}
        </div>

        {mode === "overlay" ? (
          // biome-ignore lint/a11y/noStaticElementInteractions: the scrim is a pointer shortcut; the keyboard closes the overlay with Esc or the toggle.
          // biome-ignore lint/a11y/useKeyWithClickEvents: same reason.
          <div className="absolute inset-0 z-35 bg-background/60" onClick={dismissSidebar} />
        ) : null}
      </div>
    </div>
  );
}
