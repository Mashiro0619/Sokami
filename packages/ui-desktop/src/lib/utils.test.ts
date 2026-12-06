// Tests for cn(): merge behaviour, custom @theme font-size tokens, and single-entry import guard.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CUSTOM_FONT_SIZE_TOKENS, cn } from "./utils.ts";

const SRC_ROOT = fileURLToPath(new URL("../", import.meta.url));
const THEME_CSS = readFileSync(new URL("../styles/theme.css", import.meta.url), "utf8");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

test("classes whose condition is false are dropped", () => {
  const active = false;
  assert.equal(cn("a", active && "b", undefined, null, "c"), "a c");
});

test("for conflicting Tailwind classes the later one wins", () => {
  assert.equal(cn("px-2", "px-4"), "px-4");
  assert.equal(cn("bg-muted text-sm", "bg-accent"), "text-sm bg-accent");
});

test("custom @theme font-size tokens replace font-size/leading without stripping text-color", () => {
  for (const token of CUSTOM_FONT_SIZE_TOKENS) {
    const cls = `text-${token}`;
    assert.equal(cn("text-sm text-muted-foreground", cls), `text-muted-foreground ${cls}`);
    assert.equal(cn("text-xs text-foreground", cls), `text-foreground ${cls}`);
    assert.equal(cn("text-destructive", cls), `text-destructive ${cls}`);
    assert.equal(cn(cls, "text-destructive"), `${cls} text-destructive`);
    assert.equal(cn(cls, "text-xs"), "text-xs");
    assert.equal(cn("text-sm leading-snug", cls), cls);
    assert.equal(cn(cls, "leading-relaxed"), `${cls} leading-relaxed`);
    assert.equal(cn("text-sm text-muted-foreground", `${cls}/6`), `text-muted-foreground ${cls}/6`);
  }
  assert.equal(
    cn("text-base md:text-sm text-foreground", "text-prose md:text-prose"),
    "text-foreground text-prose md:text-prose",
  );
  assert.equal(cn("text-sm text-muted-foreground", "text-success"), "text-sm text-success");
});

test("every --text-* token in theme.css @theme is registered in cn() as font-size", () => {
  const start = THEME_CSS.indexOf("@theme {");
  assert.notEqual(start, -1, "missing @theme block in theme.css");
  const end = THEME_CSS.indexOf("\n}", start);
  const block = THEME_CSS.slice(start, end);
  const declared = [...block.matchAll(/^\s*--text-([a-z0-9-]+):/gm)]
    .map((m) => String(m[1]))
    .filter((name) => !name.includes("--"));
  assert.ok(declared.length > 0, "expected custom --text-* declarations in @theme");
  for (const name of declared) {
    assert.equal(
      cn("text-sm text-muted-foreground", `text-${name}`),
      `text-muted-foreground text-${name}`,
      `--text-${name} must be registered in CUSTOM_FONT_SIZE_TOKENS`,
    );
  }
});

test("ui-desktop source files import cn through @sokami/ui-desktop/lib/utils instead of raw 'cn'", () => {
  const offenders: string[] = [];
  for (const file of walkTsFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).replaceAll("\\", "/");
    if (rel === "lib/utils.ts") continue;
    const text = readFileSync(file, "utf8");
    if (/from\s+["']cn(?:\/[^"']*)?["']/.test(text)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `direct 'cn' imports bypass custom @theme tokens: ${offenders.join(", ")}`);
});
