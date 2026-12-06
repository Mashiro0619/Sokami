import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasIntersectingOverlay, rectsIntersect } from "./occlusion.ts";

describe("browser overlay occlusion", () => {
  it("computes rectangle intersection accurately", () => {
    const base = { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 };
    assert.equal(rectsIntersect(base, { left: 50, top: 50, right: 150, bottom: 150, width: 100, height: 100 }), true);
    assert.equal(rectsIntersect(base, { left: 110, top: 10, right: 200, bottom: 110, width: 90, height: 100 }), false);
    assert.equal(rectsIntersect(base, { left: 20, top: 20, right: 20, bottom: 50, width: 0, height: 30 }), false);
  });

  it("ignores ancestor sheet-content and sibling sheet-overlay inside the same portal, while still detecting foreign modals", () => {
    class FakeEl {
      readonly slot: string;
      parentElement: FakeEl | null = null;
      readonly children: FakeEl[] = [];
      hidden = false;
      readonly rect = { left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 };
      constructor(slot: string) {
        this.slot = slot;
      }
      append(child: FakeEl): FakeEl {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      contains(other: unknown): boolean {
        let cur = other as FakeEl | null;
        while (cur !== null && cur !== undefined) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      matches(sel: string): boolean {
        return sel.includes(`[data-slot="${this.slot}"]`);
      }
      closest(sel: string): FakeEl | null {
        let cur: FakeEl | null = this;
        while (cur !== null) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      getAttribute(): string | null {
        return null;
      }
      hasAttribute(): boolean {
        return false;
      }
      getBoundingClientRect() {
        return this.rect;
      }
    }

    const portal = new FakeEl("sheet-portal");
    const backdrop = portal.append(new FakeEl("sheet-overlay"));
    const content = portal.append(new FakeEl("sheet-content"));
    const viewport = content.append(new FakeEl("browser-viewport"));
    const foreignDialog = new FakeEl("dialog-content");

    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origHTMLElement = globalThis.HTMLElement;
    let queried: FakeEl[] = [backdrop, content];
    try {
      (globalThis as Record<string, unknown>).HTMLElement = FakeEl;
      (globalThis as Record<string, unknown>).document = {
        hidden: false,
        querySelectorAll: () => queried,
      };
      (globalThis as Record<string, unknown>).window = {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      };

      const vpRect = { left: 20, top: 20, right: 400, bottom: 400, width: 380, height: 380 };
      // P1-2: Own SheetContent + sibling SheetOverlay in the same portal must NOT self-occlude!
      assert.equal(hasIntersectingOverlay(vpRect, viewport as unknown as HTMLElement), false);

      // A genuine dialog opened above the Sheet MUST still trigger occlusion!
      queried = [backdrop, content, foreignDialog];
      assert.equal(hasIntersectingOverlay(vpRect, viewport as unknown as HTMLElement), true);
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).HTMLElement = origHTMLElement;
    }
  });
});
