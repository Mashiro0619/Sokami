// SettingsService: ctx.settings. The typed surface over the store; registrations belong to the calling plugin.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { SettingKey, SettingValues } from "@sokami/contracts";
import type { z } from "zod";
import type { SettingsStore } from "./store.ts";

/** What the owner of a Host key declares: the shape of its value and the value it has when nothing is saved. */
export interface SettingDefinition<K extends SettingKey> {
  /** Reject standalone settings/set writes when the owner validates a group together. */
  serviceOnly?: boolean;
  schema: z.ZodType<SettingValues[K]>;
  default: SettingValues[K];
}

/** `ctx.settings`. Every method is synchronous. */
export class SettingsService extends Service {
  private readonly store: SettingsStore;

  constructor(ctx: Context, store: SettingsStore) {
    super(ctx, "settings");
    this.store = store;
  }

  /**
   * Declares a key of the calling plugin and checks the saved value against the schema. The declaration is
   * withdrawn when the caller unloads. Throws when the key is not the caller's, is already declared, or the
   * default does not match the schema.
   */
  declare<K extends SettingKey>(key: K, definition: SettingDefinition<K>): () => void {
    const store = this.store;
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    const owner = this.ctx.fiber.name;
    return this.ctx.effect(() => store.declare(owner, key, definition));
  }

  /** The current value: the saved one, or the default. Does not read the database. Do not modify the result. */
  get<K extends SettingKey>(key: K): SettingValues[K] {
    return this.store.get(key) as SettingValues[K];
  }

  /**
   * Sets the value. Nothing happens when it equals the current one; otherwise it is saved, the key's listeners
   * run, and `settings/changed` is sent. Do not call it inside a `ctx.storage.transaction` callback.
   */
  set<K extends SettingKey>(key: K, value: SettingValues[K]): void {
    this.store.set(key, value);
  }

  /** Commit all changed values before refreshing any listener or connected window. */
  setMany(values: Partial<SettingValues>): void {
    this.store.setMany(values);
  }

  /** Calls `listener` with the new value on every change, until the caller unloads. Not called on registration. */
  watch<K extends SettingKey>(key: K, listener: (value: SettingValues[K]) => void): () => void {
    const store = this.store;
    return this.ctx.effect(() => store.watch(key, (value) => listener(value as SettingValues[K])));
  }

  /** Internal helper for `plugin-manager`: removes persisted keys matching `ext.<id>.` or `view.ext.<id>.`. */
  deleteByPrefix(prefix: string): number {
    return this.store.deleteByPrefix(prefix);
  }
}
