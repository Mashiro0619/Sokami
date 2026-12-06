// The `project/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId } from "@sokami/contracts";
import { z } from "zod";
import { ProjectLimits } from "./protocol.ts";
import type { ProjectRegistry } from "./registry.ts";

/** The longest path Windows can address. */
export const MAX_PATH_LENGTH = 32767;

const projectId = z.custom<ProjectId>((value) => isId("prj", value));
const folderPath = z.string().min(1).max(MAX_PATH_LENGTH);
// Checked on the trimmed text, handed on as it came: the service trims again.
const projectName = z.string().refine((value) => {
  const length = value.trim().length;
  return length >= 1 && length <= ProjectLimits.nameMaxLength;
}, `must be 1 to ${ProjectLimits.nameMaxLength} characters after trimming`);

/** The params schema of `project/list`. */
export const projectListSchema: z.ZodType<ParamsOf<"project/list">> = z.strictObject({});

/** The params schema of `project/add`. */
export const projectAddSchema: z.ZodType<ParamsOf<"project/add">> = z.strictObject({ path: folderPath });

/** The params schema of `project/rename`. */
export const projectRenameSchema: z.ZodType<ParamsOf<"project/rename">> = z.strictObject({
  projectId,
  name: projectName,
});

/** The params schema of `project/relocate`. */
export const projectRelocateSchema: z.ZodType<ParamsOf<"project/relocate">> = z.strictObject({
  projectId,
  path: folderPath,
});

/** The params schema of `project/remove`. */
export const projectRemoveSchema: z.ZodType<ParamsOf<"project/remove">> = z.strictObject({ projectId });

/** Registers the five methods. */
export function registerRpc(ctx: Context, registry: ProjectRegistry): void {
  ctx.rpc.method("project/list", {
    params: projectListSchema,
    allowRemote: true,
    // What `refresh()` resolves with was read after the last status changed: nothing is awaited in between.
    handler: async () => ({ projects: await registry.refresh() }),
  });
  ctx.rpc.method("project/add", {
    params: projectAddSchema,
    handler: ({ path }) => registry.add({ path }),
  });
  ctx.rpc.method("project/rename", {
    params: projectRenameSchema,
    handler: ({ projectId: id, name }) => ({ project: registry.rename(id, name) }),
  });
  ctx.rpc.method("project/relocate", {
    params: projectRelocateSchema,
    handler: async ({ projectId: id, path }) => ({ project: await registry.relocate(id, path) }),
  });
  ctx.rpc.method("project/remove", {
    params: projectRemoveSchema,
    handler: ({ projectId: id }) => {
      registry.remove(id);
      return {};
    },
  });
}
