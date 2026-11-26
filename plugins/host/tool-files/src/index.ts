// Host plugin `tool-files`: registers built-in file & search tools (`read`, `list`, `glob`, `grep`, `write`, `edit`).

import type { Context } from "@deepseek-ai/cordis";
// Type only: brings in ctx.resources and ctx.tools declarations.
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { createFileTools } from "./tools.ts";

export {
  type AppliedEditResult,
  applyEditsToText,
  buildUnifiedDiff,
  detectTextFormat,
  type EditHunk,
} from "./edit-engine.ts";
export { type GrepMatch, parseRipgrepJson, resolveRipgrepBinary } from "./ripgrep.ts";
export { createFileTools, type FileToolsDeps } from "./tools.ts";

export const name = "tool-files";
export const inject = ["tools"];

export const Config = z.strictObject({});

/** Registers the six file and search tools onto `ctx.tools`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let resources:
    | Pick<ResourceService, "createFromBuffer" | "ensureImageVariant" | "get" | "isOwnedBySession" | "readBuffer">
    | undefined;
  ctx.plugin({
    name: "tool-files",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });
  const definitions = createFileTools({ tools: ctx.tools, getResources: () => resources });
  for (const def of definitions) {
    ctx.tools.register(def);
  }
}
