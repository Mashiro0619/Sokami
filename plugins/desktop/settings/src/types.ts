// The public types of the desktop plugin `settings`: ctx.settings.

import type { SettingKey, SettingValues } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import type { z } from "zod";
import type { SettingsStatus } from "./model.ts";

export type { SettingsStatus } from "./model.ts";

/** A setting the Host does not interpret: owned, declared and validated by one desktop plugin. */
export type ViewSettingKey = Extract<SettingKey, `view.${string}`>;

/** What the owner of a `view.` key declares. */
export interface ViewSettingDefinition<K extends ViewSettingKey> {
  schema: z.ZodType<SettingValues[K]>;
  default: SettingValues[K];
}

/** Unsaved-changes guard registered by a settings page so switching tabs or closing asks before discarding. */
export interface SettingsPageGuard {
  isDirty(): boolean;
  discard?(): void;
}

/** `ctx.settings`: the mirror of the Host's settings on the interface's side. */
export interface SettingsModel {
  /** Whether the initial values have arrived. */
  readonly status: Source<SettingsStatus>;
  /** Declares one of the calling plugin's `view.` keys; undone when the caller unloads. Throws on a programming error. */
  define<K extends ViewSettingKey>(key: K, definition: ViewSettingDefinition<K>): () => void;
  /** The current value from memory; `undefined` means "not known now". Throws for an undeclared `view.` key. */
  get<K extends SettingKey>(key: K): SettingValues[K] | undefined;
  /** One `settings/set`. The mirror changes when the Host's notification arrives, not before. */
  set<K extends SettingKey>(key: K, value: SettingValues[K]): Promise<void>;
  /** The source of one key; the same object for the same key. */
  source<K extends SettingKey>(key: K): Source<SettingValues[K] | undefined>;
  /** Registers an unsaved-changes guard for a `settings.page` slot entry; undone on caller unload or returned disposer. */
  registerPageGuard(pageKey: string, guard: SettingsPageGuard): () => void;
}
