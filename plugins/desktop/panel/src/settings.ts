// Settings declarations and layout serialization for the desktop plugin `panel`.

import type { JsonObject, JsonValue } from "@sokami/contracts";
import { z } from "zod";
import type { PanelTab } from "./types.ts";

export const PANEL_LAYOUT_KEY = "view.panel.layout";
export const PREFERRED_IDE_KEY = "view.panel.preferredIde";
export const CUSTOM_IDE_COMMAND_KEY = "view.panel.customIdeCommand";

/** Maximum UTF-8 byte length of a persisted tab's serialized `params` object. */
export const MAX_TAB_PARAMS_BYTES = 2048;
const MAX_TABS_PER_SCOPE = 32;
const MAX_SCOPES = 64;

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
  key: z.string().min(1).max(1024),
  params: jsonObjectSchema,
});

const persistedScopeSchema = z.strictObject({
  tabs: z.array(persistedTabSchema).max(MAX_TABS_PER_SCOPE),
  active: z
    .strictObject({
      kind: z.string().min(1).max(128),
      key: z.string().min(1).max(1024),
    })
    .nullable(),
});

export const panelLayoutSchema: z.ZodType<PersistedPanelLayout> = z
  .record(z.string().min(1).max(128), persistedScopeSchema)
  .refine((record) => Object.keys(record).length <= MAX_SCOPES, "too many panel scopes");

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

/** Sanitizes params for persistence, returning `{}` if serialization fails or exceeds 2 KiB. */
export function sanitizePersistedParams(params: JsonObject): JsonObject {
  try {
    const encoded = JSON.stringify(params);
    if (encoded === undefined || utf8ByteLength(encoded) > MAX_TAB_PARAMS_BYTES) return {};
    return params;
  } catch {
    return {};
  }
}

/** Serializes in-memory tab groups into the bounded persisted layout shape, omitting ephemeral tabs. */
export function serializePanelLayout(
  groups: ReadonlyMap<string, { readonly tabs: readonly PanelTab[]; readonly activeId: string | null }>,
  parseId: (id: string) => { readonly kind: string; readonly key: string } | null,
  ephemeralKind?: string,
): PersistedPanelLayout {
  const out: Record<string, PersistedScopeLayout> = {};
  let scopeCount = 0;
  for (const [scopeId, group] of groups) {
    const persisted = ephemeralKind === undefined ? group.tabs : group.tabs.filter((tab) => tab.kind !== ephemeralKind);
    if (persisted.length === 0) continue;
    if (scopeCount >= MAX_SCOPES) break;
    const tabs: PersistedPanelTab[] = persisted.slice(0, MAX_TABS_PER_SCOPE).map((tab) => ({
      kind: tab.kind,
      key: tab.key,
      params: sanitizePersistedParams(tab.params),
    }));
    const activeParsed = group.activeId === null ? null : parseId(group.activeId);
    const active =
      activeParsed !== null && tabs.some((tab) => tab.kind === activeParsed.kind && tab.key === activeParsed.key)
        ? activeParsed
        : tabs[0] !== undefined
          ? { kind: tabs[0].kind, key: tabs[0].key }
          : null;
    out[scopeId] = { tabs, active };
    scopeCount += 1;
  }
  return out;
}
