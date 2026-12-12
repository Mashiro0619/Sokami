// Settings declarations and layout serialization for the desktop plugin `panel`.

import type { JsonObject, JsonValue } from "@sokami/contracts";
import { z } from "zod";
import type { PanelTab } from "./types.ts";

export const PANEL_LAYOUT_KEY = "view.panel.layout";
export const PREFERRED_IDE_KEY = "view.panel.preferredIde";
export const CUSTOM_IDE_COMMAND_KEY = "view.panel.customIdeCommand";

/** Maximum UTF-8 byte length of a persisted tab's serialized `params` object. */
export const MAX_TAB_PARAMS_BYTES = 32 * 1024;
const MAX_TAB_KEY_LENGTH = 8192;
const MAX_GROUP_BYTES = 1024 * 1024;

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const jsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), jsonValueSchema);

export interface PersistedPanelTab {
  readonly kind: string;
  readonly key: string;
  readonly params: JsonObject;
}

export interface PersistedScopeLayout {
  readonly tabs: readonly PersistedPanelTab[];
  readonly active: { readonly kind: string; readonly key: string } | null;
}

export type PersistedPanelLayout = Readonly<Record<string, PersistedScopeLayout>>;

const persistedTabSchema = z.strictObject({
  kind: z.string().min(1).max(128),
  key: z.string().min(1).max(MAX_TAB_KEY_LENGTH),
  params: jsonObjectSchema,
});

export const persistedScopeSchema = z.strictObject({
  tabs: z.array(z.unknown()).transform((entries) =>
    entries.flatMap((entry) => {
      const result = persistedTabSchema.safeParse(entry);
      return result.success ? [result.data] : [];
    }),
  ),
  active: z
    .strictObject({
      kind: z.string().min(1).max(128),
      key: z.string().min(1).max(MAX_TAB_KEY_LENGTH),
    })
    .nullable()
    .catch(null),
});

export const panelLayoutSchema: z.ZodType<PersistedPanelLayout> = z.record(
  z.string().min(1).max(128),
  persistedScopeSchema,
);

export const preferredIdeSchema = z.string().max(128);
export const customIdeCommandSchema = z.string().max(1024);

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.panel.layout": PersistedPanelLayout;
    "view.panel.preferredIde": string;
    "view.panel.customIdeCommand": string;
  }
}

/** Measures UTF-8 byte size in both browser and Node runtimes without Node-only imports. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Never retain an invalid tab with empty parameters: it may need those parameters to resolve a file. */
export function serializeScopeLayout(
  group: { readonly tabs: readonly PanelTab[]; readonly activeId: string | null },
  parseId: (id: string) => { readonly kind: string; readonly key: string } | null,
  ephemeralKind: string,
): PersistedScopeLayout | null {
  const active = group.activeId === null ? null : parseId(group.activeId);
  const entries: PersistedPanelTab[] = [];
  const activeIndex = group.tabs.findIndex((tab) => tab.kind === active?.kind && tab.key === active.key);
  let remaining = MAX_GROUP_BYTES;
  function keep(index: number) {
    const tab = group.tabs[index];
    if (
      !tab ||
      tab.kind === ephemeralKind ||
      !tab.kind ||
      tab.kind.length > 128 ||
      !tab.key ||
      tab.key.length > MAX_TAB_KEY_LENGTH
    )
      return;
    const { kind, key, params } = tab;
    try {
      const bytes = utf8ByteLength(JSON.stringify(params));
      const size = bytes + utf8ByteLength(JSON.stringify([kind, key]));
      if (bytes > MAX_TAB_PARAMS_BYTES || size > remaining) return;
      remaining -= size;
      entries[index] = { kind, key, params };
    } catch {
      // A malformed external tab cannot invalidate other editors' saved positions.
    }
  }
  // Prefer the active document and the newest tabs under pressure. Restore their original display order.
  keep(activeIndex);
  for (let i = group.tabs.length - 1; i >= 0; i--) if (i !== activeIndex) keep(i);
  const tabs = entries.filter(Boolean);
  const first = tabs[0];
  if (!first) return null;
  return { tabs, active: entries[activeIndex] !== undefined ? active : { kind: first.kind, key: first.key } };
}
