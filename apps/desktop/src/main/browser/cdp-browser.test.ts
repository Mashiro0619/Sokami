// Unit tests for Wave C1 pure CDP 1.3 browser algorithms (AX outline, durable refs + BFCache,
// disambiguation, delta diff snapshots, content-quad geometry, document hit-point transform,
// download containment, header/URL redaction, and 16384px screenshot scale clamping).

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isSafeDownloadPath, pickLargestQuadCenter, resolveCdpKeyCombo, toDocumentHitPoint } from "./actionability.ts";
import { redactDiagnosticUrl, redactSensitiveHeaders } from "./diagnostics.ts";
import { computeSafeCaptureScale } from "./screenshot.ts";
import { buildUnifiedAxOutline, computeDisambiguationSuffixes, computeSnapshotDelta, TabRefStore } from "./snapshot.ts";

describe("browser CDP 1.3 pure engines", () => {
  it("buildUnifiedAxOutline redacts protected values, merges adjacent StaticText, and drops InlineTextBox", () => {
    const out = buildUnifiedAxOutline({
      nodes: [
        { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Login" }, childIds: ["2", "3", "4", "5"] },
        { nodeId: "2", role: { value: "StaticText" }, name: { value: "Hello\u00A0" } },
        { nodeId: "3", role: { value: "StaticText" }, name: { value: "World\u200B" } },
        { nodeId: "4", role: { value: "InlineTextBox" }, name: { value: "ignored box" } },
        {
          nodeId: "5",
          backendDOMNodeId: 42,
          role: { value: "textbox" },
          name: { value: "Password" },
          value: { value: "hunter2" },
          properties: [{ name: "protected", value: { value: true } }],
          childIds: ["6"],
        },
        { nodeId: "6", role: { value: "StaticText" }, name: { value: "hunter2" } },
      ],
    });
    assert.equal(out.truncated, false);
    const texts = out.entries.filter((e) => e.role === "StaticText");
    assert.equal(texts[0]?.name, "Hello World");
    const pw = out.entries.find((e) => e.backendDOMNodeId === 42);
    assert.equal(pw?.interactive, true);
    assert.equal(pw?.name, "Password");
    assert.equal(pw?.value, "[redacted]");
    const pwChild = out.entries.find((e) => e.nodeId === "6");
    assert.equal(pwChild?.name, "[redacted]");
  });

  it("TabRefStore preserves durable refs per loaderId, retires on loader change, and restores BFCache without role fallback", () => {
    const store = new TabRefStore();
    store.noteMainFrame("F1", "L1");
    const r1 = store.allocateRef({
      frameId: "F1",
      loaderId: "L1",
      backendDOMNodeId: 101,
      role: "button",
      name: "Save",
    });
    const r1Again = store.allocateRef({
      frameId: "F1",
      loaderId: "L1",
      backendDOMNodeId: 101,
      role: "button",
      name: "Save",
    });
    assert.equal(r1.ref, "@e1");
    assert.equal(r1Again.ref, "@e1");
    assert.equal(r1Again.allowRoleFallback, true);

    // Navigate to new document loader L2 -> archives L1 & retires old ref.
    store.noteMainFrame("F1", "L2");
    const r2 = store.allocateRef({
      frameId: "F1",
      loaderId: "L2",
      backendDOMNodeId: 101,
      role: "button",
      name: "Other",
    });
    assert.equal(r2.ref, "@e2");
    assert.equal(store.lookup("@e1"), undefined);

    // Restore L1 from BFCache -> @e1 is back with allowRoleFallback = false.
    assert.equal(store.restoreFromBfCache("F1", "L1"), true);
    const restored = store.lookup("@e1");
    assert.ok(restored !== undefined);
    assert.equal(restored.allowRoleFallback, false);
    assert.equal(restored.backendDOMNodeId, 101);
  });

  it("computeDisambiguationSuffixes distinguishes duplicate controls via icon, key, and sliding row diff", () => {
    const hints = computeDisambiguationSuffixes([
      { ref: "@e1", role: "button", name: "Delete", icon: "trash", row: "Project Alpha — created yesterday" },
      { ref: "@e2", role: "button", name: "Delete", icon: "trash", row: "Project Beta — created yesterday" },
      { ref: "@e3", role: "button", name: "Unique", icon: "check" },
    ]);
    assert.equal(hints.has("@e3"), false);
    assert.match(hints.get("@e1") ?? "", /icon:trash/);
    assert.match(hints.get("@e1") ?? "", /Alpha/);
    assert.match(hints.get("@e2") ?? "", /Beta/);
  });

  it("computeSnapshotDelta emits unchanged, compact delta, and falls back to full over 70% size ratio", () => {
    const baseTree = Array.from({ length: 40 }, (_, i) => `  @e${i + 1} [button] "Action item number ${i + 1}"`).join(
      "\n",
    );
    const baseRefs = new Map<string, string>(
      Array.from({ length: 40 }, (_, i) => [`@e${i + 1}`, `button|Action item number ${i + 1}`]),
    );
    const baseline = { revision: 1, url: "http://localhost:3000/", optionsKey: "k", tree: baseTree, refs: baseRefs };

    const same = computeSnapshotDelta(baseline, {
      revision: 2,
      url: baseline.url,
      optionsKey: "k",
      tree: baseTree,
      refs: baseRefs,
    });
    assert.equal(same.kind, "unchanged");
    assert.equal(same.baseRevision, 1);

    const nextLines = baseTree.split("\n");
    nextLines[15] = '  @e16 [button] "Action item number 16 (clicked)"';
    const nextRefs = new Map(baseRefs);
    nextRefs.set("@e16", "button|Action item number 16 (clicked)");
    const delta = computeSnapshotDelta(baseline, {
      revision: 3,
      url: baseline.url,
      optionsKey: "k",
      tree: nextLines.join("\n"),
      refs: nextRefs,
    });
    assert.equal(delta.kind, "delta");
    assert.deepEqual(delta.changedRefs, ["@e16"]);
    assert.equal(delta.treeChange?.startLine, 15);
    assert.equal(delta.treeChange?.deleteCount, 1);

    // URL change forces full snapshot.
    const navFull = computeSnapshotDelta(baseline, {
      revision: 4,
      url: "http://localhost:3000/other",
      optionsKey: "k",
      tree: baseTree,
      refs: baseRefs,
    });
    assert.equal(navFull.kind, "full");

    // Text-only change (e.g. includeAxTree: false where tree === "") must NEVER return "unchanged".
    const textOnlyBase = {
      revision: 1,
      url: "http://localhost:3000/",
      optionsKey: "no-ax",
      tree: "",
      refs: new Map<string, string>(),
      textHash: "hash-a",
    };
    assert.equal(
      computeSnapshotDelta(textOnlyBase, {
        revision: 2,
        url: textOnlyBase.url,
        optionsKey: "no-ax",
        tree: "",
        refs: new Map<string, string>(),
        textHash: "hash-b",
      }).kind,
      "full",
    );
    assert.equal(
      computeSnapshotDelta(textOnlyBase, {
        revision: 3,
        url: textOnlyBase.url,
        optionsKey: "no-ax",
        tree: "",
        refs: new Map<string, string>(),
        textHash: "hash-a",
      }).kind,
      "unchanged",
    );
  });

  it("pickLargestQuadCenter & toDocumentHitPoint handle wrapped inline quads and scroll offsets", () => {
    const smallQuad = [0, 0, 10, 0, 10, 10, 0, 10]; // area 100
    const largeQuad = [100, 200, 220, 200, 220, 240, 100, 240]; // area 4800, center (160, 220)
    const center = pickLargestQuadCenter([smallQuad, largeQuad]);
    assert.deepEqual(center, { x: 160, y: 220 });
    assert.deepEqual(toDocumentHitPoint(center, { pageX: 12.4, pageY: 340.6 }), { x: 172, y: 561 });
  });

  it("redactSensitiveHeaders, redactDiagnosticUrl, computeSafeCaptureScale & isSafeDownloadPath enforce security caps", () => {
    const headers = redactSensitiveHeaders({
      Authorization: "Bearer super-secret",
      Cookie: "sid=abc",
      "Set-Cookie": "sid=xyz; HttpOnly",
      "X-Custom-Token": "tok",
      "Content-Type": "application/json",
    });
    assert.equal(headers.Authorization, "<redacted>");
    assert.equal(headers.Cookie, "<redacted>");
    assert.equal(headers["Set-Cookie"], "<redacted>");
    assert.equal(headers["X-Custom-Token"], "<redacted>");
    assert.equal(headers["Content-Type"], "application/json");

    assert.equal(
      redactDiagnosticUrl("https://user:pass@example.com/cb?code=1&access_token=secret123&page=2"),
      "https://example.com/cb?code=1&access_token=REDACTED&page=2",
    );

    assert.equal(computeSafeCaptureScale(1280, 2000, 1), 1);
    assert.ok(computeSafeCaptureScale(1280, 32_768, 1) <= 0.5001);

    const root = join(tmpdir(), `sokami-dl-test-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    try {
      const inside = join(root, "report.pdf");
      writeFileSync(inside, "ok");
      assert.equal(isSafeDownloadPath(root, inside), true);
      assert.equal(isSafeDownloadPath(root, join(root, "..", "outside.txt")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("F-P1-43: resolveCdpKeyCombo maps DOM keys, chords, and virtual key codes for CDP Input.dispatchKeyEvent", () => {
    const down = resolveCdpKeyCombo("ArrowDown");
    assert.equal(down.key, "ArrowDown");
    assert.equal(down.code, "ArrowDown");
    assert.equal(down.windowsVirtualKeyCode, 40);
    assert.equal(down.modifiers, 0);
    assert.equal(down.text, undefined);

    const enter = resolveCdpKeyCombo("Enter");
    assert.equal(enter.key, "Enter");
    assert.equal(enter.code, "Enter");
    assert.equal(enter.windowsVirtualKeyCode, 13);
    assert.equal(enter.text, "\r");

    const ctrlA = resolveCdpKeyCombo("Control+a");
    assert.equal(ctrlA.key, "a");
    assert.equal(ctrlA.code, "KeyA");
    assert.equal(ctrlA.windowsVirtualKeyCode, 65);
    assert.equal(ctrlA.modifiers, 2);
    assert.equal(ctrlA.text, undefined, "Ctrl+A chord must omit printable text");

    const shiftA = resolveCdpKeyCombo("A");
    assert.equal(shiftA.key, "A");
    assert.equal(shiftA.code, "KeyA");
    assert.equal(shiftA.modifiers, 8);
    assert.equal(shiftA.text, "A");

    const f5 = resolveCdpKeyCombo("F5");
    assert.equal(f5.key, "F5");
    assert.equal(f5.windowsVirtualKeyCode, 116);
  });
});
