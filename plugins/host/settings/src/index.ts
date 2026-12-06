// Host plugin `settings`: application-level settings in one key-value table. Provides ctx.settings and settings/*.

import type { Context } from "@deepseek-ai/cordis";
// Type only: they bring in the declarations of ctx.rpc and ctx.storage.
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-storage";
import { initial } from "./migrations/0001-initial.ts";
import { registerRpc } from "./rpc.ts";
import { SettingsService } from "./service.ts";
import { createStore } from "./store.ts";

export type { SettingDefinition, SettingsService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    settings: SettingsService;
  }
}

export const name = "settings";
export const inject = ["storage", "rpc"];

/** Runs the migration, loads the saved values, registers the methods and provides the service. */
export function apply(ctx: Context): void {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  ctx.storage.migrate("settings", [initial]);
  const store = createStore({
    storage: ctx.storage,
    notify: (key, value) => rpc.notifyOrigin("local", "settings/changed", { key, value }),
    warn: (message, fields) => logger.warn(message, fields),
    error: (message, fields) => logger.error(message, fields),
    now: Date.now,
  });
  registerRpc(ctx, store);
  new SettingsService(ctx, store);
}
