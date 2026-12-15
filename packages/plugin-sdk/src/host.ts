// Official Host-side TypeScript SDK contracts for Sokami external and bundled plugins.

import type { z } from "zod";

export interface SokamiLogger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface SokamiPreparedStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
}

export interface SokamiStorage {
  migrate(plugin: string, migrations: ReadonlyArray<{ readonly version: number; readonly sql: string }>): void;
  prepare(sql: string): SokamiPreparedStatement;
  transaction?<T>(fn: () => T): T;
}

export interface SokamiRpcCallMeta {
  readonly connection: string;
  readonly signal: AbortSignal;
}

export interface SokamiRpc {
  method<P = unknown, R = unknown>(
    name: string,
    definition: {
      params:
        | z.ZodType<P>
        | { safeParse(raw: unknown): { success: true; data: P } | { success: false; error: unknown } };
      handler: (params: P, call: SokamiRpcCallMeta) => R | Promise<R>;
    },
  ): (() => void) | undefined;
  notify(name: string, payload: unknown): void;
  notifyTopic?(topic: string, name: string, payload: unknown): void;
  notifyOrigin?(origin: "local" | "remote", name: string, payload: unknown): void;
}

export interface SokamiSettings {
  declare(key: string, spec: { schema: z.ZodType | unknown; default: unknown }): (() => void) | undefined;
  get(key: string): unknown;
  set?(key: string, value: unknown): void;
  watch?(key: string, listener: (value: unknown) => void): () => void;
}

export interface SokamiCredentials {
  set(id: string, secret: string): Promise<void>;
  get(id: string): Promise<string>;
  delete(id: string): Promise<void>;
}

export interface SokamiTools {
  register(tool: Record<string, unknown>): () => void;
}

export interface SokamiExternalApprovalChoice {
  readonly id: string;
  readonly label: string;
  readonly kind: "allow" | "allow_always" | "reject";
}

export interface SokamiExternalApprovalRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly title: string;
  readonly description?: string;
  readonly command?: string;
  readonly paths?: string[];
  readonly riskLevel?: "low" | "medium" | "high" | "critical";
  readonly externalAgentName: string;
  readonly choices: ReadonlyArray<SokamiExternalApprovalChoice>;
  readonly signal?: AbortSignal;
}

export interface SokamiPendingApproval {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly command?: string;
  readonly paths?: readonly string[];
  readonly riskLevel: "low" | "medium" | "high" | "critical";
  readonly dangerousReason?: string;
  readonly reason: string;
  readonly canAlwaysAllow: boolean;
  readonly createdAt: number;
}

export interface SokamiPermissions {
  getMode?(sessionId?: string): string;
  initSessionMode?(sessionId: string, mode?: string, options?: { override?: boolean }): string;
  setMode?(mode: string, sessionId?: string, options?: { reason?: string }): string;
  listPending?(sessionId?: string): {
    readonly approvals: readonly SokamiPendingApproval[];
    readonly clarifications: readonly unknown[];
    readonly plans: readonly unknown[];
  };
  respondApproval?(
    input: {
      readonly approvalId: string;
      readonly decision: "allow_once" | "allow_session" | "allow_always" | "deny";
      readonly choiceId?: string;
      readonly reason?: string;
    },
    options?: { readonly origin?: "local" | "remote" },
  ): void;
  askExternal(
    request: SokamiExternalApprovalRequest,
  ): Promise<{ outcome: "selected"; choiceId: string } | { outcome: "cancelled" }>;
}

export interface SokamiExecutorRef {
  readonly kind: string;
  readonly id: string;
  readonly name?: string;
}

export interface SokamiDiffItem {
  readonly path: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly patch?: string;
}

export interface SokamiUsageSummary {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  readonly contextUsed?: number;
  readonly contextSize?: number;
  readonly costAmount?: number;
  readonly costCurrency?: string;
}

export interface SokamiActivityHandle {
  readonly itemId: string;
  readonly activityId: string;
  update(patch: {
    title?: string;
    detail?: string;
    output?: string;
    appendOutput?: string;
    diffs?: SokamiDiffItem[];
    status?: "running" | "completed" | "error" | "interrupted" | "unknown";
  }): void;
  complete(input: {
    status: "completed" | "error" | "interrupted" | "unknown";
    title?: string;
    detail?: string;
    output?: string;
    diffs?: SokamiDiffItem[];
  }): void;
}

export interface SokamiMessageHandle {
  readonly itemId: string;
  appendText(delta: string): void;
  appendThinking(delta: string): void;
  complete(input?: {
    text?: string;
    thinking?: string;
    handoffSummary?: string;
    outcome?: "completed" | "interrupted" | "failed";
    error?: string;
    usage?: SokamiUsageSummary;
  }): void;
}

export interface SokamiUserAttachment {
  readonly resourceId: string;
  readonly kind: "image" | "paste" | "file";
  readonly filename: string | null;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly inlineText?: string;
}

export interface SokamiTurnRunContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly cwd: string;
  readonly executor: SokamiExecutorRef;
  readonly input: {
    readonly text: string;
    readonly attachments?: readonly SokamiUserAttachment[];
    readonly extraContexts?: ReadonlyArray<{ readonly source: string; readonly text: string }>;
  };
  readonly signal: AbortSignal;
  priorTranscript(): Array<{
    turnId?: string;
    role: "user" | "assistant";
    text: string;
    executor?: SokamiExecutorRef;
  }>;
  recordInput(info: {
    prompt: string;
    handoffUsed?: boolean;
    handoffMessageCount?: number;
    handoffDeferred?: boolean;
    nativeThreadId?: string;
  }): void;
  startMessage(options?: { handoffSummary?: string }): SokamiMessageHandle;
  startActivity(input: { activityId: string; kind: string; title: string; detail?: string }): SokamiActivityHandle;
}

export interface SokamiTurnExecutor {
  readonly kind: string;
  validate?(ref: SokamiExecutorRef): void;
  runTurn(runCtx: SokamiTurnRunContext): Promise<{ status: "completed" | "interrupted" | "failed"; error?: string }>;
  forget?(sessionId: string): Promise<void> | void;
}

export interface SokamiHostSessionSummary {
  readonly lastTurn?: {
    readonly id: string;
    readonly status: "running" | "completed" | "interrupted" | "failed";
    readonly interruptReason?: "user" | "host_shutdown" | "host_restarted" | "schedule_timeout";
  } | null;
  readonly id: string;
  readonly projectId?: string | null;
  readonly modelId?: string;
  readonly title?: string;
  readonly executor?: SokamiExecutorRef | null;
}

export type SokamiUserMessageActor = "human" | "subagent" | "schedule" | "channel" | "system";

export interface SokamiSessions {
  registerTurnExecutor(executor: SokamiTurnExecutor): () => void;
  getSummary(sessionId: string): SokamiHostSessionSummary | undefined;
  list?(): readonly SokamiHostSessionSummary[];
  create?(input: {
    readonly projectId: string | null;
    readonly modelId: string;
    readonly protocol?: string | null;
    readonly reasoning: string;
    readonly executor?: SokamiExecutorRef | null;
  }): SokamiHostSessionSummary;
  startTurn?(
    sessionId: string,
    input: {
      readonly text: string;
      readonly attachments?: SokamiUserAttachment[];
      readonly extraContexts?: ReadonlyArray<{ readonly source: string; readonly text: string }>;
      readonly actor?: SokamiUserMessageActor;
    },
  ): string;
  startTurnAsync?(
    sessionId: string,
    input: {
      readonly text: string;
      readonly attachments?: SokamiUserAttachment[];
      readonly extraContexts?: ReadonlyArray<{ readonly source: string; readonly text: string }>;
      readonly actor?: SokamiUserMessageActor;
    },
  ): Promise<string>;
  hasBeforeUserMessageHooks?(): boolean;
  isRunning?(sessionId: string): boolean;
  /** Stop and wait for the actual session execution tree. Inspect each target before releasing a lock. */
  stopExecutions?(request: {
    scope: "session";
    sessionId: string;
    includeDescendants: boolean;
    /** Guard a specific turn, or pass null during startup before any turn exists. */
    expectedTurnId?: string | null;
    reason?: "schedule_timeout";
  }): Promise<{
    operationId: string;
    status: "stopping" | "settled" | "interrupted";
    results: readonly {
      sessionId: string;
      kind: "turn" | "compaction" | "job";
      id: string;
      state: "stopped" | "alreadyEnded" | "failed" | "unconfirmed";
      reason?: string;
    }[];
  }>;
  resolveCwd?(sessionId: string): string;
  transcript?(sessionId: string): readonly {
    readonly turnId?: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: number;
    readonly executor?: SokamiExecutorRef | string;
  }[];
}

export interface SokamiModels {
  listProviders(): readonly {
    readonly id: string;
    readonly name: string;
    readonly models: readonly { readonly id: string; readonly name: string }[];
  }[];
  getModel(id: string): { readonly id: string; readonly name: string; readonly providerId: string } | undefined;
}

export interface SokamiProjects {
  list(): readonly { readonly id: string; readonly name: string; readonly path: string }[];
  get(
    id: string,
  ): { readonly id: string; readonly name: string; readonly path: string; readonly removedAt?: number } | undefined;
}

export interface SokamiPlatformPaths {
  readonly root?: string;
  readonly data: string;
  readonly credentials: string;
  readonly logs: string;
  readonly plugins: string;
  readonly bundledExtensions?: string;
}

export interface SokamiPlatform {
  readonly appVersion?: string;
  readonly disablePlugins?: boolean;
  paths(): SokamiPlatformPaths;
  registerActivityProvider?(
    id: string,
    provider: () => { pluginInstalls?: number; items?: ReadonlyArray<{ kind: "plugin_install"; label: string }> },
  ): () => void;
  notifyActivityChanged?(): void;
}

export interface SokamiHostContext {
  readonly logger: SokamiLogger;
  readonly rpc: SokamiRpc;
  readonly storage: SokamiStorage;
  readonly settings: SokamiSettings;
  readonly credentials?: SokamiCredentials;
  readonly models?: SokamiModels;
  readonly projects?: SokamiProjects;
  readonly tools?: SokamiTools;
  readonly permissions: SokamiPermissions;
  readonly sessions: SokamiSessions;
  readonly platform: SokamiPlatform;
  effect(callback: () => (() => void | Promise<void>) | undefined): () => void;
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
  get?<T = unknown>(service: string): T | undefined;
}

export interface SokamiHostPluginDefinition<TConfig = unknown> {
  readonly name: string;
  readonly inject?: readonly string[];
  readonly Config?: z.ZodType<TConfig>;
  apply(ctx: SokamiHostContext, config: TConfig): void | Promise<void>;
}

/** Identity helper providing full TypeScript inference for Sokami external Host plugins. */
export function defineHostPlugin<TConfig = unknown>(
  definition: SokamiHostPluginDefinition<TConfig>,
): SokamiHostPluginDefinition<TConfig> {
  return definition;
}
