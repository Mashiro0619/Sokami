// Frozen shared module registry exposed to compiled external desktop plugin CJS-in-ESM factories.
// Guarantees a single live instance of React, Cordis, Zod, Lucide, Store, Contracts, and `@sokami/ui-desktop/*`.

import * as cordis from "@deepseek-ai/cordis";
import * as contracts from "@sokami/contracts";
import * as pluginSdk from "@sokami/plugin-sdk";
import * as pluginSdkDesktop from "@sokami/plugin-sdk/desktop";
import * as store from "@sokami/store";
import * as lucideReact from "lucide-react";
import * as react from "react";
import * as reactJsxDevRuntime from "react/jsx-dev-runtime";
import * as reactJsxRuntime from "react/jsx-runtime";
import * as reactDom from "react-dom";
import * as reactDomClient from "react-dom/client";
import * as zod from "zod";

const uiModules = import.meta.glob(
  [
    "../../../../packages/ui-desktop/src/components/*.{ts,tsx}",
    "../../../../packages/ui-desktop/src/composed/*.{ts,tsx}",
    "../../../../packages/ui-desktop/src/hooks/*.{ts,tsx}",
    "../../../../packages/ui-desktop/src/lib/*.{ts,tsx}",
    "!../../../../packages/ui-desktop/src/**/*.test.{ts,tsx}",
  ],
  { eager: true },
) as Record<string, unknown>;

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

function buildSharedModuleMap(): ReadonlyMap<string, unknown> {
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
    ["lucide-react", lucideReact],
    ["zod", zod],
  ];

  const entries = new Map<string, unknown>();
  for (const [key, mod] of rawEntries) {
    entries.set(key, freezeNamespace(mod));
  }

  const marker = "/packages/ui-desktop/src/";
  for (const [globPath, mod] of Object.entries(uiModules)) {
    const normalized = globPath.replaceAll("\\", "/");
    const idx = normalized.indexOf(marker);
    if (idx === -1) continue;
    const rel = normalized.slice(idx + marker.length).replace(/\.(?:tsx|ts)$/, "");
    entries.set(`@sokami/ui-desktop/${rel}`, freezeNamespace(mod));
  }

  return entries;
}

const SHARED_MODULES = buildSharedModuleMap();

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
  return [...SHARED_MODULES.keys()].sort();
}
