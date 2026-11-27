// ToolService (`ctx.tools`): registry of Host tools, pre-execute guard chain, and budgeted execution.

import { type Context, Service } from "@deepseek-ai/cordis";
import { type JsonObject, SokamiError } from "@sokami/contracts";
import type { ModelToolDefinition } from "@sokami/host-models/protocol";
import type { ResourceService } from "@sokami/host-resources";
import { applyOutputBudget } from "./offload.ts";
import {
  classifyProtectedPath,
  isPathWithinRoot,
  type ProtectedPathResult,
  type ValidatedPath,
  type ValidatePathOptions,
  validateAndResolvePath,
} from "./path-guard.ts";
import {
  type ToolDefinition,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolGuard,
  type ToolPostExecuteHook,
  type ToolPreExecuteHook,
  type ToolResult,
  type ToolTargetDescriptor,
} from "./protocol.ts";

/** `ctx.tools`: shared tool registry and execution pipeline consumed by `sessions` and tool-providing plugins. */
export class ToolService extends Service {
  private readonly definitions = new Map<string, ToolDefinition>();
  private readonly guards: ToolGuard[] = [];
  private readonly preHooks: ToolPreExecuteHook[] = [];
  private readonly postHooks: ToolPostExecuteHook[] = [];
  private resources: Pick<ResourceService, "createFromBuffer" | "getBlobPath"> | undefined;

  constructor(ctx: Context, resources?: Pick<ResourceService, "createFromBuffer" | "getBlobPath">) {
    super(ctx, "tools");
    this.resources = resources;
  }

  /** Attaches or clears the optional resource store used for offloading oversized tool outputs. */
  setResources(resources: Pick<ResourceService, "createFromBuffer" | "getBlobPath"> | undefined): void {
    this.resources = resources;
  }

  /** Registers one tool definition as a disposable effect on the caller's context. */
  register(definition: ToolDefinition): () => void {
    const existing = this.definitions.get(definition.name);
    if (existing !== undefined) {
      throw new SokamiError(ToolErrorCode.duplicate, `Tool "${definition.name}" is already registered`, {
        details: { name: definition.name },
      });
    }
    return this.ctx.effect(() => {
      this.definitions.set(definition.name, definition);
      return () => {
        if (this.definitions.get(definition.name) === definition) {
          this.definitions.delete(definition.name);
        }
      };
    });
  }

  /** Registers a pre-execution guard (e.g. permissions / Plan / Guardian). Runs in registration order; first deny wins. */
  addGuard(guard: ToolGuard): () => void {
    return this.ctx.effect(() => {
      this.guards.push(guard);
      return () => {
        const index = this.guards.indexOf(guard);
        if (index !== -1) this.guards.splice(index, 1);
      };
    });
  }

  /** Registers a hook invoked strictly after all guards allow and before `tool.execute()` runs (e.g. change baseline capture). */
  addPreExecuteHook(hook: ToolPreExecuteHook): () => void {
    return this.ctx.effect(() => {
      this.preHooks.push(hook);
      return () => {
        const index = this.preHooks.indexOf(hook);
        if (index !== -1) this.preHooks.splice(index, 1);
      };
    });
  }

  /** Registers a hook invoked after `tool.execute()` returns and before output budget truncation (e.g. per-edit diagnostics). */
  addPostExecuteHook(hook: ToolPostExecuteHook): () => void {
    return this.ctx.effect(() => {
      this.postHooks.push(hook);
      return () => {
        const index = this.postHooks.indexOf(hook);
        if (index !== -1) this.postHooks.splice(index, 1);
      };
    });
  }

  get(name: string): ToolDefinition | undefined {
    return this.definitions.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.definitions.values()];
  }

  /** Validates and canonicalizes a path relative to `baseDir` via `realpath.native` and Windows safety rules. */
  validatePath(rawPath: string, baseDir: string, options?: ValidatePathOptions): ValidatedPath {
    return validateAndResolvePath(rawPath, baseDir, options);
  }

  /** Checks whether `targetRealPath` lies inside `rootDir` (case-insensitive on Windows with `(dev, ino)` fallback). */
  isWithinRoot(targetRealPath: string, rootDir: string): boolean {
    return isPathWithinRoot(targetRealPath, rootDir);
  }

  /** Classifies whether `lexicalPath` or `realPath` touches a protected boundary (`.git`, `.sokami`, `.env`, etc.). */
  classifyProtectedPath(
    lexicalPath: string,
    realPath: string,
    options: { workspaceRoot: string; sokamiDataRoot?: string; allowedSessionWorkspace?: string },
  ): ProtectedPathResult {
    return classifyProtectedPath(lexicalPath, realPath, options);
  }

  /** Returns model-facing tool declarations sorted deterministically by name (protects Prompt Cache stability). */
  listModelDefinitions(overrides?: ReadonlyMap<string, string>): ModelToolDefinition[] {
    return [...this.definitions.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({
        name: tool.name,
        description: overrides?.get(tool.name) ?? tool.description,
        parameters: tool.parameters,
      }));
  }

  /** Executes a single named tool through all registered guards and the output truncation/offload pipeline. */
  async execute(name: string, args: JsonObject, execCtx: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.definitions.get(name);
    if (tool === undefined) {
      return {
        content: [{ type: "text", text: `Unknown tool "${name}".` }],
        isError: true,
        outcome: "error",
      };
    }

    if (execCtx.signal.aborted) {
      return {
        content: [{ type: "text", text: "Tool execution was cancelled before starting." }],
        isError: true,
        outcome: "interrupted",
      };
    }

    let target: ToolTargetDescriptor;
    try {
      target = tool.describeTarget?.(args, execCtx.cwd) ?? {
        kind: tool.category === "execute" ? "shell_command" : tool.category === "write" ? "write_file" : "meta",
        summary: `${tool.name}(${JSON.stringify(args).slice(0, 120)})`,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Tool target inspection failed closed: ${msg}` }],
        isError: true,
        outcome: "denied",
      };
    }

    for (const guard of [...this.guards]) {
      let verdict: Awaited<ReturnType<ToolGuard>>;
      try {
        verdict = await guard({ tool, args, target, ctx: execCtx });
      } catch (error) {
        // Fail closed when any permission guard throws unexpectedly.
        const msg = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Permission check failed closed: ${msg}` }],
          isError: true,
          outcome: "denied",
        };
      }
      if (verdict.decision === "deny") {
        return {
          content: [{ type: "text", text: verdict.reason }],
          isError: true,
          outcome: verdict.outcome ?? "denied",
        };
      }
    }

    for (const hook of [...this.preHooks]) {
      try {
        await hook({ tool, args, target, ctx: execCtx });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pre-execute hook failed before running "${name}": ${message}` }],
          isError: true,
          outcome: "error",
        };
      }
    }

    let rawResult: ToolResult;
    try {
      rawResult = await tool.execute(args, execCtx);
    } catch (error) {
      if (execCtx.signal.aborted) {
        return {
          content: [{ type: "text", text: "Tool execution was stopped." }],
          isError: true,
          outcome: "interrupted",
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }],
        isError: true,
        outcome: "error",
      };
    }

    for (const hook of [...this.postHooks]) {
      try {
        const updated = await hook({ tool, args, target, ctx: execCtx, result: rawResult });
        if (updated !== undefined) rawResult = updated;
      } catch (error) {
        this.ctx.logger.warn("tool post-execute hook failed", { tool: name, error });
      }
    }

    return applyOutputBudget(rawResult, {
      ...(this.resources === undefined ? {} : { resources: this.resources }),
      sessionId: execCtx.sessionId,
      toolName: name,
      callId: execCtx.callId,
    });
  }
}
