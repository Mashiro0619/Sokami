// Host plugin `tools`: shared tool registry, pre-execute guard pipeline, output offloading and Windows path guards.
// Provides ctx.tools.

import type { Context } from "@deepseek-ai/cordis";
// Type only: brings in ctx.resources declaration.
import type {} from "@sokami/host-resources";
import { z } from "zod";
import { ToolService } from "./service.ts";

export { applyOutputBudget, truncateTextHeadTail } from "./offload.ts";
export {
  classifyProtectedPath,
  isPathWithinRoot,
  isUncPath,
  isWindowsDriveRelative,
  type PathRejectReason,
  type ProtectedPathResult,
  stripWindowsExtendedPrefix,
  type ValidatedPath,
  type ValidatePathOptions,
  validateAndResolvePath,
} from "./path-guard.ts";
export type {
  DynamicToolProvider,
  ToolBehavioralAnnotations,
  ToolCategory,
  ToolConcurrency,
  ToolDefinition,
  ToolExecutionContext,
  ToolGuard,
  ToolGuardDecision,
  ToolHookContextEntry,
  ToolPostExecuteHook,
  ToolPreExecuteHook,
  ToolPreGuardDecision,
  ToolPreGuardHook,
  ToolResult,
  ToolScopeContext,
  ToolTargetDescriptor,
} from "./protocol.ts";
export { ToolErrorCode, ToolLimits } from "./protocol.ts";
export type { ToolService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    tools: ToolService;
  }
}

export const name = "tools";
export const inject: readonly string[] = [];

export const Config = z.strictObject({});

/** Provides `ctx.tools`. Tool implementations register themselves from separate plugins. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const service = new ToolService(ctx);
  ctx.plugin({
    name: "tools",
    inject: ["resources"],
    apply(inner: Context) {
      service.setResources(inner.resources);
      inner.effect(() => () => service.setResources(undefined));
    },
  });
}
