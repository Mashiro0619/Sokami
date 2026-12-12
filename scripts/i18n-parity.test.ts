// Automated bilingual parity check covering every desktop plugin dictionary (`zh-CN` ↔ `en-US`),
// main-process and early renderer boot string tables, and bundled `extensions/acp` dictionaries.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DESKTOP_PLUGINS_DIR = join(REPO_ROOT, "plugins", "desktop");
const I18N_PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const STRINGS_PLACEHOLDER_RE = /\{(\w+)\}/g;
const HAN_CHAR_RE = /\p{Script=Han}/u;
/** Explicit native language autonym keys allowed to contain Chinese script in `en-US` dictionaries. */
const ALLOWED_EN_AUTONYM_KEYS: ReadonlySet<string> = new Set(["shell.about.languageZh", "sidebar.langZh"]);

type MessageEntry = string | { readonly [form: string]: string | undefined; readonly other: string };

function extractPlaceholders(template: string, pattern: RegExp): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(pattern)) {
    const name = match[1];
    if (name !== undefined) found.add(name);
  }
  return [...found].sort();
}

function assertTablesMatch(
  label: string,
  zh: Record<string, MessageEntry>,
  en: Record<string, MessageEntry>,
  pattern: RegExp = I18N_PLACEHOLDER_RE,
): void {
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  const missingInEn = zhKeys.filter((key) => !Object.hasOwn(en, key));
  const extraInEn = enKeys.filter((key) => !Object.hasOwn(zh, key));
  assert.deepEqual(missingInEn, [], `${label}: missing en-US keys: ${missingInEn.join(", ")}`);
  assert.deepEqual(extraInEn, [], `${label}: extra en-US keys: ${extraInEn.join(", ")}`);

  for (const key of zhKeys) {
    const zVal = zh[key];
    const eVal = en[key];
    assert.ok(zVal !== undefined && eVal !== undefined, `${label}: undefined entry for ${key}`);
    const baseTemplate = typeof zVal === "string" ? zVal : zVal.other;
    const basePlaceholders = extractPlaceholders(baseTemplate, pattern);
    const allowedSet = new Set(basePlaceholders);

    if (typeof eVal === "string") {
      if (typeof zVal !== "string") assert.fail(`${label}: ${key} should be PluralForms in en-US`);
      assert.ok(eVal.trim().length > 0, `${label}: ${key} is empty in en-US`);
      if (!ALLOWED_EN_AUTONYM_KEYS.has(key)) {
        assert.equal(HAN_CHAR_RE.test(eVal), false, `${label}: untranslated CJK text in en-US key ${key} ("${eVal}")`);
      }
      assert.deepEqual(
        extractPlaceholders(eVal, pattern),
        basePlaceholders,
        `${label}: placeholder mismatch on ${key} (zh="${zVal}" vs en="${eVal}")`,
      );
    } else {
      if (typeof eVal !== "object" || eVal === null) {
        assert.fail(`${label}: ${key} has invalid en-US entry`);
      }
      if (typeof zVal === "string" && !allowedSet.has("count")) {
        assert.fail(`${label}: ${key} cannot use PluralForms in en-US without {count} placeholder`);
      }
      assert.equal(typeof eVal.other, "string", `${label}: ${key} missing .other in en-US`);
      assert.ok(eVal.other.trim().length > 0, `${label}: ${key}.other is empty in en-US`);
      assert.deepEqual(
        extractPlaceholders(eVal.other, pattern),
        basePlaceholders,
        `${label}: placeholder mismatch on plural ${key}.other`,
      );
      for (const [form, text] of Object.entries(eVal)) {
        if (typeof text !== "string") continue;
        assert.ok(text.trim().length > 0, `${label}: ${key}.${form} is empty in en-US`);
        if (!ALLOWED_EN_AUTONYM_KEYS.has(key)) {
          assert.equal(
            HAN_CHAR_RE.test(text),
            false,
            `${label}: untranslated CJK text in en-US plural ${key}.${form} ("${text}")`,
          );
        }
        for (const token of extractPlaceholders(text, pattern)) {
          assert.ok(allowedSet.has(token), `${label}: unexpected placeholder {${token}} on plural ${key}.${form}`);
        }
      }
    }
  }
}

/** Evaluates a pure string-literal object block (`const NAME: Record<string, string> = { ... };`) without importing TSX UI deps. */
function extractStringRecordBlock(source: string, marker: string, fileLabel: string): Record<string, string> {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker} in ${fileLabel}`);
  const braceStart = source.indexOf("{", start);
  const end = source.indexOf("\n};", braceStart);
  assert.ok(end > braceStart, `unterminated ${marker} in ${fileLabel}`);
  const literal = source.slice(braceStart, end + 2);
  // Check for duplicate keys in source text before parsing.
  const seen = new Set<string>();
  for (const m of literal.matchAll(/^\s*"([^"]+)":/gm)) {
    const key = m[1] ?? "";
    assert.ok(!seen.has(key), `${fileLabel}: duplicate key "${key}" in ${marker}`);
    seen.add(key);
  }
  const parsed = JSON.parse(literal.replace(/,(\s*\})/g, "$1")) as unknown;
  assert.ok(typeof parsed === "object" && parsed !== null, `${fileLabel}: invalid literal for ${marker}`);
  return parsed as Record<string, string>;
}

describe("i18n zh-CN / en-US dictionary parity", () => {
  it("keeps every desktop plugin zh-CN and en-US dictionary aligned and registered", async () => {
    const names = readdirSync(DESKTOP_PLUGINS_DIR).sort();
    let checked = 0;

    for (const name of names) {
      const zhPath = join(DESKTOP_PLUGINS_DIR, name, "src", "locales", "zh-CN.ts");
      if (!existsSync(zhPath)) continue;
      const enPath = join(DESKTOP_PLUGINS_DIR, name, "src", "locales", "en-US.ts");
      assert.ok(existsSync(enPath), `plugins/desktop/${name}: missing src/locales/en-US.ts`);

      const zhMod = (await import(pathToFileURL(zhPath).href)) as { zhCN: Record<string, MessageEntry> };
      const enMod = (await import(pathToFileURL(enPath).href)) as { enUS: Record<string, MessageEntry> };
      assert.ok(zhMod.zhCN !== undefined, `plugins/desktop/${name}: zh-CN.ts must export zhCN`);
      assert.ok(enMod.enUS !== undefined, `plugins/desktop/${name}: en-US.ts must export enUS`);
      assertTablesMatch(`plugins/desktop/${name}`, zhMod.zhCN, enMod.enUS);

      const indexPath = join(DESKTOP_PLUGINS_DIR, name, "src", "index.ts");
      const indexSource = readFileSync(indexPath, "utf8");
      const nameMatch = /export\s+const\s+name\s*=\s*["']([^"']+)["']/.exec(indexSource);
      assert.ok(nameMatch?.[1], `plugins/desktop/${name}/src/index.ts must export const name = "..."`);
      const pluginName = nameMatch[1];
      const expectedPrefix = `${pluginName}.`;
      const foreignKeys = Object.keys(zhMod.zhCN).filter((key) => !key.startsWith(expectedPrefix));
      assert.deepEqual(
        foreignKeys,
        [],
        `plugins/desktop/${name}: dictionary keys must start with "${expectedPrefix}" (would throw i18n.foreign_key at boot): ${foreignKeys.join(", ")}`,
      );
      assert.match(
        indexSource,
        /register\(\s*(?:name\s*,\s*)?["']en-US["']\s*,\s*enUS\s*\)/,
        `plugins/desktop/${name}/src/index.ts must register en-US dictionary`,
      );
      checked += 1;
    }

    assert.ok(checked >= 31, `expected at least 31 desktop plugin dictionaries, checked ${checked}`);
  });

  it("keeps desktop main and early renderer boot string tables aligned", async () => {
    const mainMod = (await import(
      pathToFileURL(join(REPO_ROOT, "apps", "desktop", "src", "main", "strings.ts")).href
    )) as { strings: Record<string, string>; enUS: Record<string, string> };
    assertTablesMatch("apps/desktop/src/main/strings.ts", mainMod.strings, mainMod.enUS, STRINGS_PLACEHOLDER_RE);

    const rendererMod = (await import(
      pathToFileURL(join(REPO_ROOT, "apps", "desktop", "src", "renderer", "strings.ts")).href
    )) as { strings: Record<string, string>; enUS: Record<string, string> };
    assertTablesMatch(
      "apps/desktop/src/renderer/strings.ts",
      rendererMod.strings,
      rendererMod.enUS,
      STRINGS_PLACEHOLDER_RE,
    );
  });

  it("keeps bundled extensions/acp, channels, and schedules ZH/EN dictionaries aligned (keys, values, placeholders, prefixes)", () => {
    const acpLabel = "extensions/acp/src/desktop.tsx";
    const acpSrc = readFileSync(join(REPO_ROOT, "extensions", "acp", "src", "desktop.tsx"), "utf8");
    const acpZh = extractStringRecordBlock(acpSrc, "const ZH_CN: Record<string, string> = {", acpLabel);
    const acpEn = extractStringRecordBlock(acpSrc, "const EN_US: Record<string, string> = {", acpLabel);
    assert.ok(Object.keys(acpZh).length > 50, "expected ext.acp keys");
    assertTablesMatch(acpLabel, acpZh, acpEn);
    assert.match(acpSrc, /ctx\.i18n\.register\("en-US",\s*EN_US\)/);

    for (const extId of ["channels", "schedules"] as const) {
      const fileLabel = `extensions/${extId}/src/desktop.tsx`;
      const src = readFileSync(join(REPO_ROOT, "extensions", extId, "src", "desktop.tsx"), "utf8");
      const zh = extractStringRecordBlock(src, "const zhCN: Record<string, string> = {", fileLabel);
      const en = extractStringRecordBlock(src, "const enUS: Record<string, string> = {", fileLabel);
      assert.ok(Object.keys(zh).length >= 15, `expected ext.${extId} keys`);
      const prefix = `ext.${extId}.`;
      const foreign = Object.keys(zh).filter((k) => !k.startsWith(prefix));
      assert.deepEqual(foreign, [], `${fileLabel}: all keys must start with "${prefix}"`);
      assertTablesMatch(fileLabel, zh, en);
      assert.match(src, /ctx\.i18n\.register\("en-US",\s*enUS\)/);
    }
  });

  it("keeps apps/web/src/i18n.ts zhCN and enUS dictionaries aligned without untranslated CJK", async () => {
    const webMod = (await import(pathToFileURL(join(REPO_ROOT, "apps", "web", "src", "i18n.ts")).href)) as {
      zhCN: Record<string, string>;
      enUS: Record<string, string>;
    };
    assert.ok(Object.keys(webMod.zhCN).length >= 140, "expected apps/web i18n keys");
    assertTablesMatch("apps/web/src/i18n.ts", webMod.zhCN, webMod.enUS, I18N_PLACEHOLDER_RE);
  });
});
