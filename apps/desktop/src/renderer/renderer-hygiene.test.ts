import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), "utf8");
}

describe("Renderer bundle, transcript scrolling, and overlay subscription invariants", () => {
  it("defers full lucide-react & ui-desktop external shared modules and excludes worker-only diff-highlighter", () => {
    const sharedModules = readRepoFile("apps/desktop/src/renderer/shared-modules.ts");
    assert.ok(!sharedModules.includes('import * as lucideReact from "lucide-react"'));
    assert.ok(sharedModules.includes("ensureExternalSharedModules"));
    assert.ok(sharedModules.includes("!../../../../packages/ui-desktop/src/lib/diff-highlighter.ts"));
    assert.ok(!sharedModules.includes("eager: true"));

    const viteConfig = readRepoFile("apps/desktop/electron.vite.config.ts");
    assert.ok(viteConfig.includes("minify: true"));
    assert.ok(viteConfig.includes("manualChunks("));
  });

  it("prevents dual-engine scroll races, honors pointerdown lock release, and avoids role=log screen-reader storms", () => {
    const scroller = readRepoFile("packages/ui-desktop/src/components/message-scroller.tsx");
    assert.ok(scroller.includes('role = "group"'));
    assert.ok(scroller.includes('"aria-live": ariaLive = "off"'));

    const mainArea = readRepoFile("plugins/desktop/conversation/src/components/main-area.tsx");
    assert.ok(mainArea.includes("autoScroll={false}"));
    assert.ok(mainArea.includes("useCallback("));
    assert.ok(mainArea.includes("useMemo("));

    const subagentTab = readRepoFile("plugins/desktop/conversation/src/components/subagents-panel-tab.tsx");
    assert.ok(subagentTab.includes("autoScroll={false}"));

    const transcript = readRepoFile("plugins/desktop/conversation/src/components/transcript.tsx");
    assert.ok(transcript.includes("onPointerDown="));
    assert.ok(transcript.includes("anchorEnd: !pointerDragging"));
  });

  it("lazy-mounts closed overlay subscription subtrees in search, context inspector, and command palette", () => {
    const searchDialog = readRepoFile("plugins/desktop/search/src/components/search-dialog.tsx");
    assert.ok(searchDialog.includes("if (!overlay.open) return null;"));

    const contextModal = readRepoFile("plugins/desktop/context/src/components/context-inspector-modal.tsx");
    assert.ok(contextModal.includes("if (!open) return null;"));

    const commandPalette = readRepoFile("plugins/desktop/palette/src/components/command-palette.tsx");
    assert.ok(commandPalette.includes("if (!open && !rendered) return null;"));
  });

  it("preserves RiskOverlay focus restoration, Browser settings registration, and electronLanguages trimming", () => {
    const riskDialog = readRepoFile("plugins/desktop/permissions/src/components/risk-confirm-dialog.tsx");
    assert.equal(riskDialog.includes("return confirm === null ? null :"), false);
    assert.ok(riskDialog.includes("mode={confirm?.mode ?? null}"));

    const modeSelector = readRepoFile("plugins/desktop/permissions/src/components/mode-selector.tsx");
    assert.ok(modeSelector.includes("focusableWhenDisabled"));

    const browserEntry = readRepoFile("plugins/desktop/browser/src/index.ts");
    const browserSettingsMatches = browserEntry.match(/name:\s*"settings\.page"/gu) ?? [];
    assert.equal(browserSettingsMatches.length, 1, "browser must register settings.page exactly once");
    assert.ok(browserEntry.includes('key: "browser"'));

    const desktopPkg = readRepoFile("apps/desktop/package.json");
    assert.ok(desktopPkg.includes('"electronLanguages"'));
  });

  it("never registers duplicate slot (name, key) or (name, id) entries across desktop plugins", () => {
    const desktopDir = resolve(REPO_ROOT, "plugins/desktop");
    const seen = new Map<string, string>();
    for (const entry of readdirSync(desktopDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let source: string;
      try {
        source = readRepoFile(`plugins/desktop/${entry.name}/src/index.ts`);
      } catch {
        continue;
      }
      const pattern = /slots\.register\(\s*\{[\s\S]*?name:\s*"([^"]+)"(?:[\s\S]{0,160}?(?:key|id):\s*"([^"]+)")?/gu;
      for (const match of source.matchAll(pattern)) {
        const slotName = match[1];
        const slotKey = match[2];
        if (!slotName || !slotKey) continue;
        const composite = `${slotName}::${slotKey}`;
        const existing = seen.get(composite);
        assert.equal(
          existing,
          undefined,
          `Duplicate slot registration ${composite} in ${entry.name} (already registered by ${existing})`,
        );
        seen.set(composite, entry.name);
      }
    }
    assert.ok(seen.has("settings.page::browser"), "settings.page::browser must be registered");
  });
});
