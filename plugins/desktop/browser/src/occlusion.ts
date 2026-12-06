// Pure overlay occlusion detector preventing native Electron WebContentsView z-order bleeding above modals/popovers.

const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="dialog-content"]',
  '[data-slot="alert-dialog-overlay"]',
  '[data-slot="alert-dialog-content"]',
  '[data-slot="sheet-overlay"]',
  '[data-slot="sheet-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="select-content"]',
  '[data-slot="combobox-content"]',
  '[data-slot="command-dialog"]',
  '[data-slot="hover-card-content"]',
  "[data-sonner-toast]",
].join(",");

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export function rectsIntersect(a: RectLike, b: RectLike): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function isOverlayOrContains(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(OVERLAY_SELECTOR) || node.querySelector(OVERLAY_SELECTOR) !== null;
}

/** Fast mutation filter so streaming chat text inside `<main>` does not trigger viewport reflow checks every frame. */
export function mutationsMayAffectOverlays(records: readonly MutationRecord[]): boolean {
  for (const rec of records) {
    if (rec.type === "attributes") {
      if (rec.target instanceof Element && rec.target.matches(OVERLAY_SELECTOR)) return true;
      continue;
    }
    if (rec.type === "childList") {
      for (const added of rec.addedNodes) {
        if (isOverlayOrContains(added)) return true;
      }
      for (const removed of rec.removedNodes) {
        if (isOverlayOrContains(removed)) return true;
      }
    }
  }
  return false;
}

/**
 * Returns `true` when any visible portal/backdrop/overlay element intersects the target native browser viewport rect.
 * Treats opening transitions (`data-starting-style` / `data-open`) as occluding immediately so views never flash above
 * fading-in modals, and ignores dismissed/exiting overlays (`data-closed` / `data-ending-style` / `data-removed`).
 */
export function hasIntersectingOverlay(viewportRect: RectLike, ignoreContainer?: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden) return true;
  if (viewportRect.width < 10 || viewportRect.height < 10) return true;
  // P1-2: When the workbench panel itself lives inside a narrow-screen `<SheetContent>`, ignore our own ancestor
  // sheet/dialog wrapper AND its sibling `[data-slot="sheet-overlay"]` backdrop inside the same portal!
  const ownSheetContent = ignoreContainer?.closest('[data-slot="sheet-content"]') ?? null;
  const ownSheetPortal =
    ownSheetContent?.closest('[data-slot="sheet-portal"]') ?? ownSheetContent?.parentElement ?? null;

  const overlays = document.querySelectorAll(OVERLAY_SELECTOR);
  for (const el of overlays) {
    if (ignoreContainer !== null && ignoreContainer !== undefined) {
      if (ignoreContainer.contains(el) || el.contains(ignoreContainer)) continue;
      if (
        ownSheetPortal !== null &&
        el.matches('[data-slot="sheet-overlay"]') &&
        (el.closest('[data-slot="sheet-portal"]') === ownSheetPortal || el.parentElement === ownSheetPortal)
      ) {
        continue;
      }
    }
    if (!(el instanceof HTMLElement)) continue;
    if (
      el.hidden ||
      el.getAttribute("data-state") === "closed" ||
      el.hasAttribute("data-closed") ||
      el.hasAttribute("data-ending-style") ||
      el.getAttribute("data-removed") === "true" ||
      el.getAttribute("data-visible") === "false"
    ) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (!rectsIntersect(viewportRect, rect)) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const isEntering = el.hasAttribute("data-starting-style") || el.hasAttribute("data-open");
    if (!isEntering && Number.parseFloat(style.opacity) === 0) continue;
    return true;
  }
  return false;
}
