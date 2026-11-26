// The workbench view: the sidebar with its three regions and resize handle, and the main area.

import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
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
import { SIDEBAR_ID, SIDEBAR_TOGGLE_ID, type WorkbenchProps } from "../entries.ts";
import { sidebarMode } from "../model.ts";
import { clampSidebarWidth, SIDEBAR_WIDTH } from "../view-store.ts";

const FOCUSABLE = 'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** A drag of the resize handle: where it started and the width it has reached. */
interface Drag {
  readonly startX: number;
  readonly from: number;
  readonly width: number;
}

/** The sidebar stays in the document in all three modes, so its components keep their state. */
export function Workbench({ narrow, t, useStore, onSidebarResize, dismissSidebar, renderSlot }: WorkbenchProps) {
  const savedWidth = useStore((state) => state.sidebarWidth);
  const collapsed = useStore((state) => state.sidebarCollapsed);
  const overlayOpen = useStore((state) => state.overlayOpen);
  const mode = sidebarMode(narrow, collapsed, overlayOpen);
  const visible = mode !== "hidden";

  // The width during a drag is the component's own; the store and the setting change once, when the drag ends.
  const [drag, setDrag] = useState<Drag | null>(null);
  const width = drag?.width ?? savedWidth;

  const sidebar = useRef<HTMLElement>(null);
  const wasVisible = useRef(visible);
  // Focus is the browser's: into the overlay when it opens, to the toggle when the sidebar it was in goes away.
  useLayoutEffect(() => {
    const element = sidebar.current;
    if (element !== null && visible !== wasVisible.current) {
      if (visible && mode === "overlay") element.querySelector<HTMLElement>(FOCUSABLE)?.focus();
      if (!visible && element.contains(document.activeElement)) document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
    }
    wasVisible.current = visible;
  }, [visible, mode]);

  // Whether the scrolled region's content is cut off by the region above or below it.
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const section = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const measure = useCallback((viewport: Element): void => {
    const top = viewport.scrollTop > 0;
    const bottom = viewport.scrollTop + viewport.clientHeight < viewport.scrollHeight - 1;
    setEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);
  // The sizes are the browser's: measured again when the region or its content changes size.
  useEffect(() => {
    const viewport = section.current?.querySelector('[data-slot="scroll-area-viewport"]');
    if (viewport === null || viewport === undefined) return;
    const observer = new ResizeObserver(() => measure(viewport));
    observer.observe(viewport);
    if (content.current !== null) observer.observe(content.current);
    return () => observer.disconnect();
  }, [measure]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    // No text selection while dragging; the default would also have given the handle the focus.
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ startX: event.clientX, from: savedWidth, width: savedWidth });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag === null) return;
    setDrag({ ...drag, width: clampSidebarWidth(drag.from + event.clientX - drag.startX) });
  };
  const onPointerUp = (): void => {
    if (drag === null) return;
    if (drag.width !== drag.from) onSidebarResize(drag.width);
    setDrag(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      if (drag === null) return;
      event.preventDefault();
      setDrag(null);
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
    // Handled here: the key is not dispatched as a command.
    event.preventDefault();
    onSidebarResize(clampSidebarWidth(target));
  };

  return (
    <div className="relative flex size-full overflow-hidden">
      <div
        className={cn(
          "shrink-0 transition-[width] duration-150 ease-out",
          !narrow && "overflow-hidden",
          drag !== null && "transition-none",
        )}
        style={{ width: mode === "docked" ? width : 0 }}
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
          style={{ width }}
        >
          <div className="flex shrink-0 flex-col gap-1 px-2 pt-2 pb-1 empty:hidden">
            {renderSlot("workbench.sidebar.top", { dismissSidebar })}
          </div>
          <div className={cn("h-px shrink-0", edges.top && "bg-sidebar-border")} />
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
          <div className={cn("h-px shrink-0", edges.bottom ? "bg-sidebar-border" : "bg-sidebar-border/60")} />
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
          aria-valuenow={width}
          aria-label={t("shell.sidebar.resize")}
          aria-controls={SIDEBAR_ID}
          className="group absolute inset-y-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none outline-none"
          style={{ left: width }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => setDrag(null)}
          onDoubleClick={() => onSidebarResize(SIDEBAR_WIDTH.initial)}
          onKeyDown={onKeyDown}
        >
          <div
            className={cn(
              "mx-auto h-full w-0.5 group-hover:bg-ring group-focus-visible:bg-ring",
              drag !== null && "bg-ring",
            )}
          />
        </div>
      ) : null}
      <div className="relative min-w-0 flex-1">
        <main
          inert={mode === "overlay"}
          className={cn("isolate size-full border-t border-border bg-background", mode === "docked" && "border-l")}
        >
          {renderSlot("workbench.main")}
        </main>
        {mode === "overlay" ? (
          // biome-ignore lint/a11y/noStaticElementInteractions: the scrim is a pointer shortcut; the keyboard closes the overlay with Esc or the toggle.
          // biome-ignore lint/a11y/useKeyWithClickEvents: same reason.
          <div className="absolute inset-0 bg-background/60" onClick={dismissSidebar} />
        ) : null}
      </div>
    </div>
  );
}
