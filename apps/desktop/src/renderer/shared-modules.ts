// Frozen shared module registry exposed to compiled external desktop plugin CJS-in-ESM factories.
// Guarantees a single live instance of React, Cordis, Zod, Lucide, Store, Contracts, and `@sokami/ui-desktop/*`.
// Heavy external-only namespaces (`lucide-react` full icon barrel and lazily loaded `@sokami/ui-desktop/*` modules)
// are loaded on demand via `ensureExternalSharedModules()` right before executing an external plugin factory so
// cold startup does not eagerly parse 2,000+ unused icons or duplicate worker-only Shiki bundles.

import * as cordis from "@deepseek-ai/cordis";
import * as contracts from "@sokami/contracts";
import * as pluginSdk from "@sokami/plugin-sdk";
import * as pluginSdkDesktop from "@sokami/plugin-sdk/desktop";
import * as store from "@sokami/store";
import * as react from "react";
import * as reactJsxDevRuntime from "react/jsx-dev-runtime";
import * as reactJsxRuntime from "react/jsx-runtime";
import * as reactDom from "react-dom";
import * as reactDomClient from "react-dom/client";
import * as zod from "zod";

const UI_MODULE_LOADERS = import.meta.glob([
  "../../../../packages/ui-desktop/src/components/*.{ts,tsx}",
  "../../../../packages/ui-desktop/src/composed/*.{ts,tsx}",
  "../../../../packages/ui-desktop/src/hooks/*.{ts,tsx}",
  "../../../../packages/ui-desktop/src/lib/*.{ts,tsx}",
  // Worker-only Shiki grammar loader must never be pulled into the main renderer chunk.
  "!../../../../packages/ui-desktop/src/lib/diff-highlighter.ts",
  "!../../../../packages/ui-desktop/src/**/*.test.{ts,tsx}",
]);

const UI_MARKER = "/packages/ui-desktop/src/";

function specifierForUiGlobPath(globPath: string): string | null {
  const normalized = globPath.replaceAll("\\", "/");
  const idx = normalized.indexOf(UI_MARKER);
  if (idx === -1) return null;
  const rel = normalized.slice(idx + UI_MARKER.length).replace(/\.(?:tsx|ts)$/, "");
  return `@sokami/ui-desktop/${rel}`;
}

function freezeNamespace(mod: unknown): unknown {
  if (typeof mod !== "object" || mod === null) return mod;
  if (Object.isFrozen(mod) && Object.getPrototypeOf(mod) === null) return mod;
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(mod)) {
    const desc = Object.getOwnPropertyDescriptor(mod, key);
    if (desc !== undefined) {
      Object.defineProperty(copy, key, desc);
    }
  }
  return Object.freeze(copy);
}

function buildCoreSharedModuleMap(): Map<string, unknown> {
  const rawEntries: [string, unknown][] = [
    ["react", react],
    ["react/jsx-runtime", reactJsxRuntime],
    ["react/jsx-dev-runtime", reactJsxDevRuntime],
    ["react-dom", reactDom],
    ["react-dom/client", reactDomClient],
    ["@deepseek-ai/cordis", cordis],
    ["@sokami/contracts", contracts],
    ["@sokami/plugin-sdk", pluginSdk],
    ["@sokami/plugin-sdk/desktop", pluginSdkDesktop],
    ["@sokami/store", store],
    ["zod", zod],
  ];

  const entries = new Map<string, unknown>();
  for (const [key, mod] of rawEntries) {
    entries.set(key, freezeNamespace(mod));
  }
  return entries;
}

const SHARED_MODULES = buildCoreSharedModuleMap();
let externalModulesPromise: Promise<void> | null = null;

/**
 * Loads the deferred external-plugin shared modules (`lucide-react` and `@sokami/ui-desktop/*`) once.
 * Invoked asynchronously by the external plugin loader before running any external CJS factory.
 */
export function ensureExternalSharedModules(): Promise<void> {
  if (externalModulesPromise !== null) return externalModulesPromise;
  const task = (async () => {
    const uiTasks = Object.entries(UI_MODULE_LOADERS).map(async ([globPath, load]) => {
      const specifier = specifierForUiGlobPath(globPath);
      if (specifier === null || SHARED_MODULES.has(specifier)) return;
      const mod = await load();
      SHARED_MODULES.set(specifier, freezeNamespace(mod));
    });
    const lucideTask = SHARED_MODULES.has("lucide-react")
      ? Promise.resolve()
      : import("lucide-react").then((mod) => {
          SHARED_MODULES.set("lucide-react", freezeNamespace(mod));
        });
    await Promise.all([lucideTask, ...uiTasks]);
  })().catch((error: unknown) => {
    externalModulesPromise = null;
    throw error;
  });
  externalModulesPromise = task;
  return task;
}

/** Synchronous frozen `require(id)` handed to compiled external desktop plugin factories. */
export const requireSharedModule: (specifier: string) => unknown = Object.freeze((specifier: string): unknown => {
  const hit = SHARED_MODULES.get(specifier);
  if (hit !== undefined) return hit;
  throw new Error(
    `external desktop plugin imported unsupported module "${specifier}". ` +
      "Bundle browser dependencies inside the plugin or use a shared Sokami module.",
  );
});

/** Lists all shared specifier keys available to external desktop plugins (for diagnostics/tests). */
export function listSharedModuleSpecifiers(): readonly string[] {
  const keys = new Set<string>([...SHARED_MODULES.keys(), "lucide-react"]);
  for (const globPath of Object.keys(UI_MODULE_LOADERS)) {
    const specifier = specifierForUiGlobPath(globPath);
    if (specifier !== null) keys.add(specifier);
  }
  return [...keys].sort();
}
