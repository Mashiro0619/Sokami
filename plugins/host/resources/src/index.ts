// Host plugin `resources`: content-addressed blob store, tool output offloading and lazy image downscaling.
// Provides ctx.resources and resource/*.

import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
// Type only: they bring in the declarations of the injected Host services.
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-storage";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { registerRpc } from "./rpc.ts";
import { ResourceService } from "./service.ts";
import { createResourceStore } from "./store.ts";

export { guessMimeType, type SniffedImage, sniffImage } from "./image-meta.ts";
export { type ImageResizer, type ResizedImageOutput, resizeImageWithPhoton } from "./image-resize.ts";
export type { ImageVariantLimits, ImageVariantResult, ResourceKind, ResourceMeta } from "./protocol.ts";
export { ResourceErrorCode, ResourceLimits } from "./protocol.ts";
export type { ResourceService } from "./service.ts";
export type { CreateBufferInput, CreateFileInput, ResourceStore } from "./store.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    resources: ResourceService;
  }
}

export const name = "resources";
export const inject = ["platform", "storage", "rpc"];

export const Config = z.strictObject({});

/** Runs the migration, registers the RPC methods and provides `ctx.resources`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  ctx.storage.migrate("resources", [initial]);
  const paths = ctx.platform.paths();
  const rootDir = join(paths.data, "resources");
  const store = createResourceStore({
    storage: ctx.storage,
    rootDir,
    blockedRoots: [paths.data, paths.credentials, paths.logs],
    now: Date.now,
    warn: (message, fields) => logger.warn(message, fields),
  });
  registerRpc(ctx, store);
  new ResourceService(ctx, store);
  // Periodically sweep unattached draft uploads & post-crash orphan files on startup (non-blocking).
  void store.gcOrphans().catch((error) => {
    logger.warn("startup resource orphan GC failed", { error: String(error) });
  });
}
