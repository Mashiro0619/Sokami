// `settings/get` and `settings/set`: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import { type ParamsOf, SokamiError } from "@sokami/contracts";
import { z } from "zod";
import { MAX_KEY_LENGTH, MAX_VALUE_LENGTH, type SettingsStore } from "./store.ts";

/** The params schema of `settings/get`. */
export const settingsGetSchema: z.ZodType<ParamsOf<"settings/get">> = z.strictObject({});

/** `<plugin>.<name>`, `ext.<id>.<name>`, `view.<plugin>.<name>`, or `view.ext.<id>.<name>`. */
export const KEY_PATTERN =
  /^(?:view\.)?(?:ext\.[a-z][a-z0-9-]{2,31}|(?!view\.|ext\.)[a-z][a-z0-9-]*)\.[a-z][a-zA-Z0-9]*$/;

/** The params schema of `settings/set`. */
export const settingsSetSchema: z.ZodType<ParamsOf<"settings/set">> = z.strictObject({
  key: z.string().max(MAX_KEY_LENGTH).regex(KEY_PATTERN),
  value: z.json().refine((value) => JSON.stringify(value).length <= MAX_VALUE_LENGTH, "serialized value is too long"),
});

/** Registers both methods. The handlers are synchronous: a response reflects the state at its place in the stream. */
export function registerRpc(ctx: Context, store: SettingsStore): void {
  ctx.rpc.method("settings/get", {
    params: settingsGetSchema,
    handler: () => ({ values: store.values() }),
  });
  ctx.rpc.method("settings/set", {
    params: settingsSetSchema,
    handler: ({ key, value }, call) => {
      if (call.origin === "remote" && key.startsWith("remote.")) {
        throw new SokamiError("permission.forbidden", "Remote server settings can only be changed locally");
      }
      store.setFromConnection(key, value);
      return {};
    },
  });
}
