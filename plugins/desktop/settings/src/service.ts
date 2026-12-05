// SettingsService: ctx.settings. Puts the registered key types on the model and the caller's name on `define`.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { JsonValue, SettingKey, SettingValues } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import type { SettingsCore, SettingsStatus } from "./model.ts";
import type { SettingsModel, SettingsPageGuard, ViewSettingDefinition, ViewSettingKey } from "./types.ts";

/** `ctx.settings`. */
export class SettingsService extends Service implements SettingsModel {
  readonly status: Source<SettingsStatus>;
  private readonly model: SettingsCore;
  private readonly registerGuard: (pageKey: string, guard: SettingsPageGuard) => () => void;

  constructor(
    ctx: Context,
    model: SettingsCore,
    registerGuard: (pageKey: string, guard: SettingsPageGuard) => () => void,
  ) {
    super(ctx, "settings");
    this.model = model;
    this.registerGuard = registerGuard;
    this.status = model.status;
  }

  define<K extends ViewSettingKey>(key: K, definition: ViewSettingDefinition<K>): () => void {
    const model = this.model;
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    const plugin = this.ctx.fiber.name;
    return this.ctx.effect(() => model.define(plugin, key, definition));
  }

  get<K extends SettingKey>(key: K): SettingValues[K] | undefined {
    // Host keys were validated by the Host, `view.` keys by their schema: the registered type holds.
    return this.model.get(key) as SettingValues[K] | undefined;
  }

  set<K extends SettingKey>(key: K, value: SettingValues[K]): Promise<void> {
    // A setting's value is JSON; the registry of value types does not say so.
    return this.model.set(key, value as JsonValue);
  }

  source<K extends SettingKey>(key: K): Source<SettingValues[K] | undefined> {
    return this.model.source(key) as Source<SettingValues[K] | undefined>;
  }

  registerPageGuard(pageKey: string, guard: SettingsPageGuard): () => void {
    const registerGuard = this.registerGuard;
    return this.ctx.effect(() => registerGuard(pageKey, guard));
  }
}
