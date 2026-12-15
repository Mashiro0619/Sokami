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
  ToolLimits,
  type ToolOutputIndexer,
  type ToolPostExecuteHook,
  type ToolPreExecuteHook,
  type ToolPreGuardHook,
  type ToolResult,
  type ToolScopeContext,
  type ToolTargetDescriptor,
} from "./protocol.ts";

/** Built-in interactive or self-timed tools that manage their own waiting / cancellation lifecycle. */
const SELF_TIMED_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "shell_wait",
  "wait_agents",
  "ask_user",
  "exit_plan_mode",
]);

/** `ctx.tools`: shared tool registry and execution pipeline consumed by `sessions` and tool-providing plugins. */
export class ToolService extends Service {
  private readonly definitions = new Map<string, ToolDefinition>();
  private readonly dynamicProviders: DynamicToolProvider[] = [];
  private readonly preGuardHooks: ToolPreGuardHook[] = [];
  private readonly guards: ToolGuard[] = [];
  private readonly preHooks: ToolPreExecuteHook[] = [];
  private readonly postHooks: ToolPostExecuteHook[] = [];
  private resources: Pick<ResourceService, "createFromBuffer" | "getBlobPath"> | undefined;
  private outputIndexer: ToolOutputIndexer | undefined;
  private defaultExecutionTimeoutMs: number = ToolLimits.defaultExecutionTimeoutMs;

  constructor(
    ctx: Context,
    resources?: Pick<ResourceService, "createFromBuffer" | "getBlobPath">,
    options?: { readonly defaultExecutionTimeoutMs?: number },
  ) {
    super(ctx, "tools");
    this.resources = resources;
    if (options?.defaultExecutionTimeoutMs !== undefined) {
      this.defaultExecutionTimeoutMs = Math.max(0, options.defaultExecutionTimeoutMs);
    }
  }

  /** Attaches or clears the optional resource store used for offloading oversized tool outputs. */
  setResources(resources: Pick<ResourceService, "createFromBuffer" | "getBlobPath"> | undefined): void {
    this.resources = resources;
  }

  /** Registers an optional FTS5 tool-output indexer (disposable effect) consumed by `applyOutputBudget`. */
  registerOutputIndexer(indexer: ToolOutputIndexer): () => void {
    return this.ctx.effect(() => {
      this.outputIndexer = indexer;
      return () => {
        if (this.outputIndexer === indexer) this.outputIndexer = undefined;
      };
    });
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

  private registerInList<T>(list: T[], item: T): () => void {
    return this.ctx.effect(() => {
      list.push(item);
      return () => {
        const index = list.indexOf(item);
        if (index !== -1) list.splice(index, 1);
      };
    });
  }

  /** Registers a dynamic per-session tool provider (e.g. deferred MCP tools, toggleable web_fetch, depth-gated subagents). */
  registerDynamicProvider(provider: DynamicToolProvider): () => void {
    return this.registerInList(this.dynamicProviders, provider);
  }

  /** Registers a lifecycle hook invoked BEFORE permission guards (e.g. `PreToolUse`). Cannot bypass guards. */
  addPreGuardHook(hook: ToolPreGuardHook): () => void {
    return this.registerInList(this.preGuardHooks, hook);
  }

  /** Registers a pre-execution guard (e.g. permissions / Plan / Guardian). Runs in registration order; first deny wins. */
  addGuard(guard: ToolGuard): () => void {
    return this.registerInList(this.guards, guard);
  }

  /** Registers a hook invoked strictly after all guards allow and before `tool.execute()` runs (e.g. change baseline capture). */
  addPreExecuteHook(hook: ToolPreExecuteHook): () => void {
    return this.registerInList(this.preHooks, hook);
  }

  /** Registers a hook invoked after `tool.execute()` returns and before output budget truncation (e.g. per-edit diagnostics). */
  addPostExecuteHook(hook: ToolPostExecuteHook): () => void {
    return this.registerInList(this.postHooks, hook);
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
    const hookContext: ToolHookContextEntry[] = [];
    let guardDetails: JsonObject | undefined;
    const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
    const fail = (
      text: string,
      outcome: NonNullable<ToolResult["outcome"]>,
      includeGuardDetails = true,
      includeHookContext = true,
    ): ToolResult => ({
      content: [{ type: "text", text }],
      isError: true,
      outcome,
      ...(includeGuardDetails && guardDetails !== undefined ? { details: guardDetails } : {}),
      ...(includeHookContext && hookContext.length > 0 ? { hookContext } : {}),
    });

    const tool = this.getForSession(name, scope);
    if (tool === undefined) return fail(`Unknown tool "${name}".`, "error", false, false);
    if (execCtx.signal.aborted)
      return fail("Tool execution was cancelled before starting.", "interrupted", false, false);

    const describe = (currentArgs: JsonObject): ToolTargetDescriptor =>
      tool.describeTarget?.(currentArgs, execCtx.cwd, execCtx.sessionId) ?? {
        kind: tool.category === "execute" ? "shell_command" : tool.category === "write" ? "write_file" : "meta",
        summary: `${tool.name}(${JSON.stringify(currentArgs).slice(0, 120)})`,
      };

    let effectiveArgs = args;
    let argsRewritten = false;
    let target: ToolTargetDescriptor;
    try {
      target = describe(effectiveArgs);
    } catch (error) {
      return fail(`Tool target inspection failed closed: ${errorText(error)}`, "denied", false, false);
    }

    const cancelledResult = (): ToolResult => fail("Tool execution was cancelled before starting.", "interrupted");

    let forcedAsk = false;
    let forcedAskReason: string | undefined;

    for (const preGuard of [...this.preGuardHooks]) {
      if (execCtx.signal.aborted) return cancelledResult();
      let verdict: Awaited<ReturnType<ToolPreGuardHook>>;
      try {
        verdict = await preGuard({ tool, args: effectiveArgs, target, ctx: execCtx });
      } catch (error) {
        return fail(`Pre-tool hook failed closed: ${errorText(error)}`, "denied", false);
      }
      if (execCtx.signal.aborted) return cancelledResult();
      if (verdict === undefined) continue;
      if (verdict.additionalContext !== undefined && verdict.additionalContext.trim() !== "") {
        hookContext.push({ source: verdict.source ?? "hook:PreToolUse", text: verdict.additionalContext });
      }
      if (verdict.decision === "deny") {
        return fail(verdict.reason, verdict.outcome ?? "denied", false);
      }
      if (verdict.updatedArgs !== undefined) {
        if (
          typeof verdict.updatedArgs !== "object" ||
          verdict.updatedArgs === null ||
          Array.isArray(verdict.updatedArgs)
        ) {
          return fail("Pre-tool hook returned invalid updatedArgs (must be a JSON object).", "denied", false);
        }
        effectiveArgs = verdict.updatedArgs;
        argsRewritten = true;
        try {
          target = describe(effectiveArgs);
        } catch (error) {
          return fail(`Re-inspecting hook-updated tool arguments failed closed: ${errorText(error)}`, "denied", false);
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
        return fail(`Permission check failed closed: ${errorText(error)}`, "denied");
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
        return fail(verdict.reason, verdict.outcome ?? "denied");
      }
    }
    execCtx.onPhase?.(null);

    for (const hook of [...this.preHooks]) {
      if (execCtx.signal.aborted) return cancelledResult();
      try {
        await hook({ tool, args: effectiveArgs, target, ctx: execCtx });
      } catch (error) {
        return fail(`Pre-execute hook failed before running "${name}": ${errorText(error)}`, "error");
      }
      if (execCtx.signal.aborted) return cancelledResult();
    }

    if (execCtx.signal.aborted) return cancelledResult();

    const effectiveTimeoutMs =
      tool.timeoutMs !== undefined
        ? Math.max(0, tool.timeoutMs)
        : SELF_TIMED_TOOLS.has(name)
          ? 0
          : this.defaultExecutionTimeoutMs;

    let rawResult: ToolResult;
    if (effectiveTimeoutMs > 0) {
      const timeoutController = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<ToolResult>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          timeoutController.abort(new Error(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms`));
          resolve(fail(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms.`, "error", false, false));
        }, effectiveTimeoutMs);
        timer.unref?.();
      });
      const combinedSignal = AbortSignal.any([execCtx.signal, timeoutController.signal]);
      const timedCtx: ToolExecutionContext = { ...execCtx, signal: combinedSignal };
      try {
        const execPromise = Promise.resolve()
          .then(() => tool.execute(effectiveArgs, timedCtx))
          .catch((error: unknown) => {
            if (timedOut) {
              return fail(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms.`, "error", false, false);
            }
            return execCtx.signal.aborted
              ? fail("Tool execution was stopped.", "interrupted", false, false)
              : fail(`Tool "${name}" failed: ${errorText(error)}`, "error", false, false);
          });
        rawResult = await Promise.race([execPromise, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } else {
      try {
        rawResult = await tool.execute(effectiveArgs, execCtx);
      } catch (error) {
        rawResult = execCtx.signal.aborted
          ? fail("Tool execution was stopped.", "interrupted", false, false)
          : fail(`Tool "${name}" failed: ${errorText(error)}`, "error", false, false);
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
      ...(this.outputIndexer === undefined ? {} : { outputIndexer: this.outputIndexer }),
      sessionId: execCtx.sessionId,
      toolName: name,
      callId: execCtx.callId,
      stepId: execCtx.stepId,
      turnId: execCtx.turnId,
    });
  }
}
