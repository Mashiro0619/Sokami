// Tests for scripts/check-boundaries.ts: plugin import boundaries and package.json dependency classification.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPluginBoundaries, parsePluginImports } from "./check-boundaries.ts";

function makeWorkspace(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sokami-boundaries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

test("parsePluginImports distinguishes type-only imports from value imports and ignores comments", () => {
  const source = [
    '// import { bad } from "@sokami/host-models";',
    '/* import { alsoBad } from "@sokami/host-models"; */',
    'import type { ModelService } from "@sokami/host-models";',
    'import { type Model, type ModelProtocol } from "@sokami/host-models/protocol";',
    'import { ModelErrorCode, type ModelError } from "@sokami/host-models/protocol";',
    'import { resolveModelProtocols } from "@sokami/host-models";',
    'export type { Foo } from "@sokami/desktop-shell";',
    'export { bar } from "@sokami/desktop-shell";',
    'const x = await import("@sokami/host-projects");',
  ].join("\n");

  assert.deepEqual(parsePluginImports(source), [
    { specifier: "@sokami/host-models", typeOnly: true, line: 3 },
    { specifier: "@sokami/host-models/protocol", typeOnly: true, line: 4 },
    { specifier: "@sokami/host-models/protocol", typeOnly: false, line: 5 },
    { specifier: "@sokami/host-models", typeOnly: false, line: 6 },
    { specifier: "@sokami/desktop-shell", typeOnly: true, line: 7 },
    { specifier: "@sokami/desktop-shell", typeOnly: false, line: 8 },
    { specifier: "@sokami/host-projects", typeOnly: false, line: 9 },
  ]);
});

test("checkPluginBoundaries allows valid type imports and host ./protocol constant imports", (t) => {
  const root = makeWorkspace(t, {
    "plugins/host/adapter/package.json": JSON.stringify({
      name: "@sokami/host-adapter",
      dependencies: { "@sokami/host-models": "workspace:*" },
      devDependencies: { "@sokami/host-storage": "workspace:*" },
    }),
    "plugins/host/adapter/src/index.ts": [
      'import type { ModelService } from "@sokami/host-models";',
      'import type { StorageService } from "@sokami/host-storage";',
      'import { ModelErrorCode } from "@sokami/host-models/protocol";',
      "export const code = ModelErrorCode.unknown;",
      "export type Refs = [ModelService, StorageService];",
    ].join("\n"),
    "plugins/host/adapter/src/adapter.test.ts": 'import { anything } from "@sokami/host-models"; export { anything };',
    "plugins/desktop/view/package.json": JSON.stringify({
      name: "@sokami/desktop-view",
      devDependencies: { "@sokami/host-models": "workspace:*", "@sokami/desktop-shell": "workspace:*" },
    }),
    "plugins/desktop/view/src/index.ts": [
      'import type { Model } from "@sokami/host-models/protocol";',
      'import type { ShellService } from "@sokami/desktop-shell";',
      "export type Props = [Model, ShellService];",
    ].join("\n"),
  });

  assert.deepEqual(checkPluginBoundaries(root), []);
});

test("checkPluginBoundaries rejects cross-plugin root value imports, desktop value imports, and misplaced dependencies", (t) => {
  const root = makeWorkspace(t, {
    "plugins/host/bad/package.json": JSON.stringify({
      name: "@sokami/host-bad",
      dependencies: { "@sokami/host-projects": "workspace:*" },
    }),
    "plugins/host/bad/src/index.ts": [
      'import { helper } from "@sokami/host-models";',
      'import type { ShellService } from "@sokami/desktop-shell";',
      "export { helper };",
      "export type S = ShellService;",
    ].join("\n"),
    "plugins/desktop/bad/package.json": JSON.stringify({
      name: "@sokami/desktop-bad",
      dependencies: { "@sokami/desktop-shell": "workspace:*" },
    }),
    "plugins/desktop/bad/src/index.ts": [
      'import type { ModelService } from "@sokami/host-models";',
      'import { ModelErrorCode } from "@sokami/host-models/protocol";',
      'import { something } from "@sokami/desktop-shell";',
      "export { ModelErrorCode, something };",
      "export type M = ModelService;",
    ].join("\n"),
  });

  const violations = checkPluginBoundaries(root);
  assert.equal(violations.length, 7);
  assert.ok(violations.some((v) => v.file === "plugins/host/bad/src/index.ts" && v.line === 1));
  assert.ok(violations.some((v) => v.file === "plugins/host/bad/src/index.ts" && v.line === 2));
  assert.ok(violations.some((v) => v.file === "plugins/host/bad/package.json"));
  assert.ok(violations.some((v) => v.file === "plugins/desktop/bad/src/index.ts" && v.line === 1));
  assert.ok(violations.some((v) => v.file === "plugins/desktop/bad/src/index.ts" && v.line === 2));
  assert.ok(violations.some((v) => v.file === "plugins/desktop/bad/src/index.ts" && v.line === 3));
  assert.ok(violations.some((v) => v.file === "plugins/desktop/bad/package.json"));
});
