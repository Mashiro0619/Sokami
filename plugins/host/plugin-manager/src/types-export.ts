// Generates `<pluginsDir>/.sokami-types/{index.d.ts,tsconfig.base.json}` for local TS/TSX plugin authoring.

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

const INDEX_DTS = `// Auto-generated local type declarations for Sokami external plugins.
// Run "同步本地类型" in Settings → 插件 (or RPC \`plugin/syncTypes\`) to refresh.

/** Compile-time constants injected into compiled Host plugin bundles. */
declare const __SOKAMI_PLUGIN_ID__: string;
declare const __SOKAMI_PLUGIN_DIR__: string;

export interface SokamiLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface SokamiHostContext {
  readonly logger: SokamiLogger;
  effect(callback: () => void | (() => void | Promise<void>)): () => void;
  on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  get<T = unknown>(service: string): T | undefined;
  readonly rpc: {
    method<P = unknown, R = unknown>(
      name: string,
      definition: {
        params: { safeParse(raw: unknown): { success: true; data: P } | { success: false; error: unknown } };
        handler: (params: P, call: { connection: string; signal: AbortSignal }) => R | Promise<R>;
      },
    ): () => void;
    notify(name: string, payload: unknown): void;
    notifyTopic(topic: string, name: string, payload: unknown): void;
  };
  readonly storage: {
    migrate(plugin: string, migrations: readonly { version: number; sql: string }[]): void;
    prepare(sql: string): {
      run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
      get(...params: unknown[]): Record<string, unknown> | undefined;
      all(...params: unknown[]): Record<string, unknown>[];
    };
    transaction<T>(fn: () => T): T;
  };
  readonly settings: {
    declare(key: string, spec: { default: unknown; schema: unknown }): () => void;
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    watch(key: string, listener: (value: unknown) => void): () => void;
  };
  readonly credentials: {
    set(id: string, secret: string): Promise<void>;
    get(id: string): Promise<string>;
    delete(id: string): Promise<void>;
  };
  readonly tools: {
    register(tool: Record<string, unknown>): () => void;
  };
  readonly permissions: {
    askExternal?(request: {
      sessionId: string;
      turnId: string;
      toolName: string;
      title: string;
      description?: string;
      externalAgentName: string;
      choices: readonly { id: string; label: string; kind: "allow" | "allow_always" | "reject" }[];
      signal?: AbortSignal;
    }): Promise<{ outcome: "selected"; choiceId: string } | { outcome: "cancelled" }>;
  };
  readonly sessions: {
    registerTurnExecutor?(executor: Record<string, unknown>): () => void;
    transcript?(sessionId: string): readonly { role: "user" | "assistant"; text: string; createdAt: number; executor?: string }[];
  };
  readonly platform: {
    readonly appVersion: string;
    readonly disablePlugins: boolean;
    paths(): {
      readonly root: string;
      readonly data: string;
      readonly credentials: string;
      readonly logs: string;
      readonly plugins: string;
      readonly bundledExtensions?: string;
    };
  };
}

export interface SokamiDesktopContext {
  readonly logger: SokamiLogger;
  effect(callback: () => void | (() => void | Promise<void>)): () => void;
  readonly host: {
    request<R = unknown>(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<R>;
    onNotification<P = unknown>(name: string, listener: (payload: P) => void): () => void;
    onConnected(listener: () => void | Promise<void>): () => void;
  };
  readonly i18n: {
    register(locale: string, messages: Record<string, string>): () => void;
    t(key: string, params?: Record<string, string | number>): string;
  };
  readonly slots: {
    register(
      descriptor: {
        name: string;
        id?: string;
        key?: string;
        order?: number;
        meta?: Record<string, unknown>;
        inject?: () => Record<string, unknown>;
      },
      component: (props: Record<string, unknown>) => unknown,
    ): () => void;
  };
  readonly commands: {
    register(command: Record<string, unknown>): () => void;
  };
  readonly settings: {
    define(key: string, definition: { default: unknown; schema: unknown }): () => void;
    get(key: string): unknown;
    set(key: string, value: unknown): Promise<void>;
    registerPageGuard(pageKey: string, guard: Record<string, unknown>): () => void;
  };
  readonly native: {
    readonly appVersion: string;
    dialog: {
      pickFolder(options: { title: string }): Promise<string | null>;
      pickFiles(options: { title: string; multiple?: boolean; filters?: readonly { name: string; extensions: readonly string[] }[] }): Promise<string[]>;
    };
    shell: {
      openExternal(url: string): Promise<void>;
      showItemInFolder(path: string): Promise<void>;
      openFolder(which: "root" | "data" | "logs" | "plugins"): Promise<void>;
    };
    app: {
      relaunch(options?: { readonly safeMode?: boolean }): Promise<void>;
    };
  };
}

export interface SokamiManifest {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly permissions?: readonly (
    | "filesystem"
    | "shell"
    | "network"
    | "credentials"
    | "sessions"
    | "tools"
    | "storage"
    | "ui"
  )[];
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
`;

/** Writes `<pluginsDir>/.sokami-types/{index.d.ts,tsconfig.base.json}` atomically. */
export function syncPluginTypes(pluginsDir: string): { readonly dir: string; readonly files: readonly string[] } {
  const dir = join(pluginsDir, ".sokami-types");
  mkdirSync(dir, { recursive: true });
  const dtsPath = join(dir, "index.d.ts");
  const tsconfigPath = join(dir, "tsconfig.base.json");
  atomicWriteUtf8Sync(dtsPath, INDEX_DTS);
  atomicWriteUtf8Sync(tsconfigPath, TSCONFIG_BASE);
  return { dir, files: ["index.d.ts", "tsconfig.base.json"] };
}
