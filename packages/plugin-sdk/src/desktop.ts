// Official Desktop GUI TypeScript SDK contracts for Sokami external and bundled plugins.

import type { Source } from "@sokami/store";
import type { ComponentType } from "react";
import type { SokamiDiffItem, SokamiExecutorRef, SokamiLogger, SokamiUsageSummary } from "./host.ts";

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

export interface SokamiDesktopHostClient {
  readonly connection: Source<{ readonly state: string }>;
  request<R = unknown>(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<R>;
  onNotification<P = unknown>(name: string, listener: (payload: P) => void): () => void;
  onConnected(listener: () => void | Promise<void>): () => void;
}

export interface SokamiDesktopSessionsClient {
  readonly listSource: Source<readonly SokamiSessionSummary[]>;
  get(id: string): SokamiSessionSummary | undefined;
}

export interface SokamiDesktopSettingsClient {
  define?(key: string, definition: { default: unknown; schema: unknown }): () => void;
  get?(key: string): unknown;
  source(key: string): Source<unknown>;
  set(key: string, value: unknown): Promise<void>;
  registerPageGuard?(pageKey: string, guard: Record<string, unknown>): () => void;
}

export interface SokamiDesktopSlotsClient {
  register(
    descriptor: {
      name: string;
      id?: string;
      key?: string;
      order?: number;
      meta?: Record<string, unknown>;
      sources?: Record<string, Source<unknown>>;
      inject?: () => Record<string, unknown>;
      [extra: string]: unknown;
    },
    component: ComponentType<never>,
  ): () => void;
}

export interface SokamiDesktopCommandsClient {
  register?(command: Record<string, unknown>): () => void;
  run<R = unknown>(id: string, args?: unknown): Promise<R>;
}

export interface SokamiDesktopI18nClient {
  readonly t: SokamiTranslateFn;
  register(locale: string, messages: Record<string, string>): (() => void) | undefined;
}

export interface SokamiDesktopNativeClient {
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
}

export interface SokamiDesktopContext {
  readonly logger?: SokamiLogger;
  readonly host: SokamiDesktopHostClient;
  readonly sessions: SokamiDesktopSessionsClient;
  readonly settings: SokamiDesktopSettingsClient;
  readonly slots: SokamiDesktopSlotsClient;
  readonly commands: SokamiDesktopCommandsClient;
  readonly i18n: SokamiDesktopI18nClient;
  readonly native?: SokamiDesktopNativeClient;
  plugin(def: { name: string; inject: readonly string[]; apply(inner: unknown): void }): void;
  effect(callback: () => (() => void | Promise<void>) | undefined): () => void;
}

export interface SokamiDesktopPluginDefinition {
  readonly name: string;
  readonly inject?: readonly string[];
  apply(ctx: SokamiDesktopContext): void | Promise<void>;
}

/** Identity helper providing full TypeScript inference for Sokami external Desktop GUI plugins. */
export function defineDesktopPlugin(definition: SokamiDesktopPluginDefinition): SokamiDesktopPluginDefinition {
  return definition;
}
