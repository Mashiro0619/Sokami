// Host plugin `model-pi-ai`: the model adapter built on pi-ai. Registers one adapter for three protocols with ctx.models.

import type { Context } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.models.
import type {} from "@sokami/host-models";
import { z } from "zod";
import { createAdapter } from "./adapter.ts";

export const name = "model-pi-ai";
export const inject = ["models"];

export const Config = z.strictObject({});

/** Registers the adapter; on unload the calls under way are aborted before the adapter is withdrawn. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const adapter = createAdapter({
    logger: { warn: (message, fields) => logger.warn(message, fields) },
    fetch: globalThis.fetch,
  });
  ctx.models.registerAdapter(adapter);
  // Registered after the adapter, so it runs first: the calls end as `interrupted` while the adapter is still there.
  ctx.effect(() => () => adapter.abortAll());
}
