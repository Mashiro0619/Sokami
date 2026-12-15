// Generates `<pluginsDir>/.sokami-types/{index.d.ts,tsconfig.base.json}` for local TS/TSX plugin authoring.
// Mirrors `@sokami/plugin-sdk` (`packages/plugin-sdk/src/{index,host,desktop}.ts`) so out-of-repo plugins
// enjoy identical TypeScript autocomplete and zero type drift.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteUtf8Sync } from "@sokami/text-io";

const TSCONFIG_BASE = `{
  "compilerOptions": {
    "target": "ES2024",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["./index.d.ts"]
  }
}
`;

export const PLUGIN_TYPES_INDEX_DTS = `// Auto-generated local type declarations for Sokami external plugins.
// Run "同步本地类型" in Settings → 插件 (or RPC \`plugin/syncTypes\`) to refresh.

/** Compile-time constants injected into compiled Host plugin bundles. */
declare const __SOKAMI_PLUGIN_ID__: string;
declare const __SOKAMI_PLUGIN_DIR__: string;

declare module "@sokami/plugin-sdk/host" {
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
        params: { safeParse(raw: unknown): { success: true; data: P } | { success: false; error: unknown } };
        handler: (params: P, call: SokamiRpcCallMeta) => R | Promise<R>;
      },
    ): (() => void) | void;
    notify(name: string, payload: unknown): void;
    notifyTopic?(topic: string, name: string, payload: unknown): void;
    notifyOrigin?(origin: "local" | "remote", name: string, payload: unknown): void;
  }

  export interface SokamiSettings {
    declare(key: string, spec: { schema: unknown; default: unknown }): (() => void) | void;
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

  export interface SokamiPermissions {
    getMode?(sessionId?: string): string;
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
    readonly tools?: SokamiTools;
    readonly permissions: SokamiPermissions;
    readonly sessions: SokamiSessions;
    readonly platform: SokamiPlatform;
    effect(callback: () => (() => void | Promise<void>) | undefined | void): () => void;
    on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
    get?<T = unknown>(service: string): T | undefined;
  }

  export interface SokamiHostPluginDefinition<TConfig = unknown> {
    readonly name: string;
    readonly inject?: readonly string[];
    readonly Config?: unknown;
    apply(ctx: SokamiHostContext, config: TConfig): void | Promise<void>;
  }

  export function defineHostPlugin<TConfig = unknown>(
    definition: SokamiHostPluginDefinition<TConfig>,
  ): SokamiHostPluginDefinition<TConfig>;
}

declare module "@sokami/plugin-sdk/desktop" {
  import type { SokamiDiffItem, SokamiExecutorRef, SokamiLogger, SokamiUsageSummary } from "@sokami/plugin-sdk/host";

  export type SokamiTranslateFn = (key: string, params?: Record<string, string | number>) => string;
  export type SokamiUseSourceFn<T> = <R = T>(selector?: (state: T) => R) => R;

  export interface SokamiTarget {
    readonly kind: "session" | "new";
    readonly sessionId?: string;
    readonly projectId?: string | null;
  }

  export interface SokamiSessionSummary {
    readonly id: string;
    readonly projectId: string | null;
    readonly executor?: SokamiExecutorRef | null;
  }

  export interface SokamiExecutorMessageItem {
    readonly type: "executorMessage";
    readonly id: string;
    readonly executor: SokamiExecutorRef;
    readonly startedAt: number;
    readonly completedAt?: number;
    readonly text: string;
    readonly thinking?: string;
    readonly handoffSummary?: string;
    readonly outcome?: "completed" | "interrupted" | "failed";
    readonly error?: string;
    readonly usage?: SokamiUsageSummary;
  }

  export interface SokamiExecutorActivityItem {
    readonly type: "executorActivity";
    readonly id: string;
    readonly activityId: string;
    readonly executor: SokamiExecutorRef;
    readonly kind: string;
    readonly title: string;
    readonly status: "running" | "completed" | "error" | "interrupted" | "unknown";
    readonly detail?: string;
    readonly output?: string;
    readonly diffs?: readonly SokamiDiffItem[];
    readonly startedAt: number;
    readonly completedAt?: number;
    readonly durationMs?: number;
  }

  export interface SokamiDesktopContext {
    readonly logger?: SokamiLogger;
    readonly host: {
      readonly connection: { getSnapshot(): { readonly state: string }; subscribe(fn: () => void): () => void };
      request<R = unknown>(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<R>;
      onNotification<P = unknown>(name: string, listener: (payload: P) => void): () => void;
      onConnected(listener: () => void | Promise<void>): () => void;
    };
    readonly sessions: {
      readonly listSource: { getSnapshot(): readonly SokamiSessionSummary[]; subscribe(fn: () => void): () => void };
      get(id: string): SokamiSessionSummary | undefined;
    };
    readonly settings: {
      define?(key: string, definition: { default: unknown; schema: unknown }): () => void;
      get?(key: string): unknown;
      source(key: string): { getSnapshot(): unknown; subscribe(fn: () => void): () => void };
      set(key: string, value: unknown): Promise<void>;
      registerPageGuard?(pageKey: string, guard: Record<string, unknown>): () => void;
    };
    readonly slots: {
      register(descriptor: Record<string, unknown>, component: (props: never) => unknown): () => void;
    };
    readonly commands: {
      register?(command: Record<string, unknown>): () => void;
      run<R = unknown>(id: string, args?: unknown): Promise<R>;
    };
    readonly i18n: {
      readonly t: SokamiTranslateFn;
      register(locale: string, messages: Record<string, string>): (() => void) | void;
    };
    readonly native?: {
      readonly appVersion: string;
      readonly dialog: {
        pickFolder(options: { title: string }): Promise<string | null>;
        pickFiles(options: {
          title: string;
          multiple?: boolean;
          filters?: readonly { name: string; extensions: readonly string[] }[];
        }): Promise<string[]>;
      };
      readonly shell: {
        openExternal(url: string): Promise<void>;
        showItemInFolder(path: string): Promise<void>;
        openFolder(which: "root" | "data" | "logs" | "plugins"): Promise<void>;
      };
      readonly app: {
        relaunch(options?: { readonly safeMode?: boolean }): Promise<void>;
      };
    };
    plugin(def: { name: string; inject: readonly string[]; apply(inner: unknown): void }): void;
    effect(callback: () => (() => void | Promise<void>) | undefined | void): () => void;
  }

  export interface SokamiDesktopPluginDefinition {
    readonly name: string;
    readonly inject?: readonly string[];
    apply(ctx: SokamiDesktopContext): void | Promise<void>;
  }

  export function defineDesktopPlugin(definition: SokamiDesktopPluginDefinition): SokamiDesktopPluginDefinition;
}

declare module "@sokami/plugin-sdk" {
  export type SokamiPluginPermission =
    | "filesystem"
    | "shell"
    | "network"
    | "credentials"
    | "sessions"
    | "tools"
    | "storage"
    | "ui";

  export interface SokamiManifest {
    readonly manifestVersion: 1;
    readonly id: string;
    readonly displayName: string;
    readonly description?: string;
    readonly icon?: string;
    readonly permissions?: readonly SokamiPluginPermission[];
    readonly platforms?: readonly string[];
    readonly host?: string;
    readonly desktop?:
      | string
      | {
          readonly entry: string;
          readonly styles?: readonly string[];
          readonly assets?: string;
        };
  }

  export * from "@sokami/plugin-sdk/desktop";
  export * from "@sokami/plugin-sdk/host";
}

export type {
  SokamiDesktopContext,
  SokamiHostContext,
  SokamiLogger,
  SokamiManifest,
} from "@sokami/plugin-sdk";
`;

/** Writes `<pluginsDir>/.sokami-types/{index.d.ts,tsconfig.base.json}` atomically. */
export function syncPluginTypes(pluginsDir: string): { readonly dir: string; readonly files: readonly string[] } {
  const dir = join(pluginsDir, ".sokami-types");
  mkdirSync(dir, { recursive: true });
  const dtsPath = join(dir, "index.d.ts");
  const tsconfigPath = join(dir, "tsconfig.base.json");
  atomicWriteUtf8Sync(dtsPath, PLUGIN_TYPES_INDEX_DTS);
  atomicWriteUtf8Sync(tsconfigPath, TSCONFIG_BASE);
  return { dir, files: ["index.d.ts", "tsconfig.base.json"] };
}
