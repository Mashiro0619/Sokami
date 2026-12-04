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
  type DynamicToolProvider,
  type ToolDefinition,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolGuard,
  type ToolHookContextEntry,
  type ToolPostExecuteHook,
  type ToolPreExecuteHook,
  type ToolPreGuardHook,
  type ToolResult,
  type ToolScopeContext,
  type ToolTargetDescriptor,
} from "./protocol.ts";

/** `ctx.tools`: shared tool registry and execution pipeline consumed by `sessions` and tool-providing plugins. */
export class ToolService extends Service {
  private readonly definitions = new Map<string, ToolDefinition>();
  private readonly dynamicProviders: DynamicToolProvider[] = [];
  private readonly preGuardHooks: ToolPreGuardHook[] = [];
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

  /** Registers a dynamic per-session tool provider (e.g. deferred MCP tools, toggleable web_fetch, depth-gated subagents). */
  registerDynamicProvider(provider: DynamicToolProvider): () => void {
    return this.ctx.effect(() => {
      this.dynamicProviders.push(provider);
      return () => {
        const index = this.dynamicProviders.indexOf(provider);
        if (index !== -1) this.dynamicProviders.splice(index, 1);
      };
    });
  }

  /** Registers a lifecycle hook invoked BEFORE permission guards (e.g. `PreToolUse`). Cannot bypass guards. */
  addPreGuardHook(hook: ToolPreGuardHook): () => void {
    return this.ctx.effect(() => {
      this.preGuardHooks.push(hook);
      return () => {
        const index = this.preGuardHooks.indexOf(hook);
        if (index !== -1) this.preGuardHooks.splice(index, 1);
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

  /** Looks up a static or session-scoped dynamic tool by name. Static registrations win on name collision. */
  getForSession(name: string, scope?: ToolScopeContext): ToolDefinition | undefined {
    const direct = this.definitions.get(name);
    if (direct !== undefined) return direct;
    if (scope === undefined) return undefined;
    for (const provider of [...this.dynamicProviders]) {
      try {
        for (const def of provider(scope)) {
          if (def.name === name) return def;
        }
      } catch (error) {
        this.ctx.logger.warn("dynamic tool provider failed during lookup", { name, error });
      }
    }
    return undefined;
  }

  list(): ToolDefinition[] {
    return [...this.definitions.values()];
  }

  /** Lists static tools merged with dynamic tools available for `scope` (static tools take precedence). */
  listForSession(scope?: ToolScopeContext): ToolDefinition[] {
    const merged = new Map<string, ToolDefinition>(this.definitions);
    if (scope !== undefined) {
      for (const provider of [...this.dynamicProviders]) {
        try {
          for (const def of provider(scope)) {
            if (!merged.has(def.name)) {
              merged.set(def.name, def);
            }
          }
        } catch (error) {
          this.ctx.logger.warn("dynamic tool provider failed during list", { error });
        }
      }
    }
    return [...merged.values()];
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

  /**
   * Returns model-facing tool declarations for `scope` sorted deterministically (locale-independent UTF-16 code-point
   * order). When `baselineOrder` is supplied, previously declared tools keep their exact prefix positions while newly
   * added dynamic tools (e.g. `mcp_load_tools`) are appended at the tail so the existing KV-cache tool prefix stays intact.
   */
  resolveModelDefinitions(
    scope?: ToolScopeContext,
    overrides?: ReadonlyMap<string, string>,
    baselineOrder?: readonly string[],
  ): ModelToolDefinition[] {
    const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const baselineIndex =
      baselineOrder !== undefined && baselineOrder.length > 0
        ? new Map<string, number>(baselineOrder.map((name, idx) => [name, idx]))
        : undefined;
    return this.listForSession(scope)
      .sort((a, b) => {
        if (baselineIndex !== undefined) {
          const ia = baselineIndex.get(a.name);
          const ib = baselineIndex.get(b.name);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
        }
        return compareCodePoints(a.name, b.name);
      })
      .map((tool) => ({
        name: tool.name,
        description: overrides?.get(tool.name) ?? tool.description,
        parameters: tool.parameters,
      }));
  }

  /** Returns model-facing static tool declarations sorted deterministically by name (protects Prompt Cache stability). */
  listModelDefinitions(overrides?: ReadonlyMap<string, string>): ModelToolDefinition[] {
    return this.resolveModelDefinitions(undefined, overrides);
  }

  /** Executes a single named tool through pre-guard hooks, permission guards, pre/post hooks, and output budgeting. */
  async execute(name: string, args: JsonObject, execCtx: ToolExecutionContext): Promise<ToolResult> {
    const scope: ToolScopeContext = {
      sessionId: execCtx.sessionId,
      projectId: execCtx.projectId ?? null,
      cwd: execCtx.cwd,
      ...(execCtx.delegationDepth === undefined ? {} : { delegationDepth: execCtx.delegationDepth }),
    };
    const tool = this.getForSession(name, scope);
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

    const describe = (currentArgs: JsonObject): ToolTargetDescriptor =>
      tool.describeTarget?.(currentArgs, execCtx.cwd) ?? {
        kind: tool.category === "execute" ? "shell_command" : tool.category === "write" ? "write_file" : "meta",
        summary: `${tool.name}(${JSON.stringify(currentArgs).slice(0, 120)})`,
      };

    let effectiveArgs = args;
    let argsRewritten = false;
    let target: ToolTargetDescriptor;
    try {
      target = describe(effectiveArgs);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Tool target inspection failed closed: ${msg}` }],
        isError: true,
        outcome: "denied",
      };
    }

    const hookContext: ToolHookContextEntry[] = [];
    let guardDetails: JsonObject | undefined;
    const cancelledResult = (): ToolResult => ({
      content: [{ type: "text", text: "Tool execution was cancelled before starting." }],
      isError: true,
      outcome: "interrupted",
      ...(guardDetails === undefined ? {} : { details: guardDetails }),
      ...(hookContext.length > 0 ? { hookContext } : {}),
    });

    let forcedAsk = false;
    let forcedAskReason: string | undefined;

    for (const preGuard of [...this.preGuardHooks]) {
      if (execCtx.signal.aborted) return cancelledResult();
      let verdict: Awaited<ReturnType<ToolPreGuardHook>>;
      try {
        verdict = await preGuard({ tool, args: effectiveArgs, target, ctx: execCtx });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pre-tool hook failed closed: ${msg}` }],
          isError: true,
          outcome: "denied",
          ...(hookContext.length > 0 ? { hookContext } : {}),
        };
      }
      if (execCtx.signal.aborted) return cancelledResult();
      if (verdict === undefined) continue;
      if (verdict.additionalContext !== undefined && verdict.additionalContext.trim() !== "") {
        hookContext.push({ source: verdict.source ?? "hook:PreToolUse", text: verdict.additionalContext });
      }
      if (verdict.decision === "deny") {
        return {
          content: [{ type: "text", text: verdict.reason }],
          isError: true,
          outcome: verdict.outcome ?? "denied",
          ...(hookContext.length > 0 ? { hookContext } : {}),
        };
      }
      if (verdict.updatedArgs !== undefined) {
        if (
          typeof verdict.updatedArgs !== "object" ||
          verdict.updatedArgs === null ||
          Array.isArray(verdict.updatedArgs)
        ) {
          return {
            content: [{ type: "text", text: "Pre-tool hook returned invalid updatedArgs (must be a JSON object)." }],
            isError: true,
            outcome: "denied",
            ...(hookContext.length > 0 ? { hookContext } : {}),
          };
        }
        effectiveArgs = verdict.updatedArgs;
        argsRewritten = true;
        try {
          target = describe(effectiveArgs);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `Re-inspecting hook-updated tool arguments failed closed: ${msg}` }],
            isError: true,
            outcome: "denied",
            ...(hookContext.length > 0 ? { hookContext } : {}),
          };
        }
      }
      if (verdict.decision === "ask") {
        forcedAsk = true;
        if (verdict.reason !== undefined && verdict.reason.trim() !== "") {
          forcedAskReason = verdict.reason;
        }
      }
      if (forcedAsk) {
        target = {
          ...target,
          forceAsk: true,
          ...(forcedAskReason === undefined ? {} : { forceAskReason: forcedAskReason }),
        };
      }
    }

    for (const guard of [...this.guards]) {
      if (execCtx.signal.aborted) {
        execCtx.onPhase?.(null);
        return cancelledResult();
      }
      let verdict: Awaited<ReturnType<ToolGuard>>;
      try {
        verdict = await guard({ tool, args: effectiveArgs, target, ctx: execCtx });
      } catch (error) {
        execCtx.onPhase?.(null);
        // Fail closed when any permission guard throws unexpectedly.
        const msg = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Permission check failed closed: ${msg}` }],
          isError: true,
          outcome: "denied",
          ...(guardDetails === undefined ? {} : { details: guardDetails }),
          ...(hookContext.length > 0 ? { hookContext } : {}),
        };
      }
      if (verdict.details !== undefined) {
        guardDetails = { ...(guardDetails ?? {}), ...verdict.details };
      }
      if (execCtx.signal.aborted) {
        execCtx.onPhase?.(null);
        return cancelledResult();
      }
      if (verdict.decision === "deny") {
        execCtx.onPhase?.(null);
        return {
          content: [{ type: "text", text: verdict.reason }],
          isError: true,
          outcome: verdict.outcome ?? "denied",
          ...(guardDetails === undefined ? {} : { details: guardDetails }),
          ...(hookContext.length > 0 ? { hookContext } : {}),
        };
      }
    }
    execCtx.onPhase?.(null);

    for (const hook of [...this.preHooks]) {
      if (execCtx.signal.aborted) return cancelledResult();
      try {
        await hook({ tool, args: effectiveArgs, target, ctx: execCtx });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pre-execute hook failed before running "${name}": ${message}` }],
          isError: true,
          outcome: "error",
          ...(guardDetails === undefined ? {} : { details: guardDetails }),
          ...(hookContext.length > 0 ? { hookContext } : {}),
        };
      }
      if (execCtx.signal.aborted) return cancelledResult();
    }

    if (execCtx.signal.aborted) return cancelledResult();

    let rawResult: ToolResult;
    try {
      rawResult = await tool.execute(effectiveArgs, execCtx);
    } catch (error) {
      if (execCtx.signal.aborted) {
        rawResult = {
          content: [{ type: "text", text: "Tool execution was stopped." }],
          isError: true,
          outcome: "interrupted",
        };
      } else {
        const message = error instanceof Error ? error.message : String(error);
        rawResult = {
          content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }],
          isError: true,
          outcome: "error",
        };
      }
    }

    for (const hook of [...this.postHooks]) {
      try {
        const updated = await hook({ tool, args: effectiveArgs, target, ctx: execCtx, result: rawResult });
        if (updated !== undefined) rawResult = updated;
      } catch (error) {
        this.ctx.logger.warn("tool post-execute hook failed", { tool: name, error });
      }
    }

    if (guardDetails !== undefined || argsRewritten) {
      rawResult = {
        ...rawResult,
        details: {
          ...(guardDetails ?? {}),
          ...(rawResult.details ?? {}),
          ...(argsRewritten ? { hookUpdatedArgs: effectiveArgs } : {}),
        },
      };
    }

    if (hookContext.length > 0) {
      const merged = [...hookContext, ...(rawResult.hookContext ?? [])];
      rawResult = { ...rawResult, hookContext: merged };
    }

    if (tool.selfManagedOutputBudget === true) {
      return rawResult;
    }

    return applyOutputBudget(rawResult, {
      ...(this.resources === undefined ? {} : { resources: this.resources }),
      sessionId: execCtx.sessionId,
      toolName: name,
      callId: execCtx.callId,
    });
  }
}
