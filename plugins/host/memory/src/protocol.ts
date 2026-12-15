// The Host `memory` plugin contract: transparent Markdown memories, tombstones, optional distillation, and RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { MemoryTombstoneId, ModelId, ProjectId, SessionId } from "@sokami/contracts";

export type MemoryScope = "global" | "project";
export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemorySummary {
  readonly scope: MemoryScope;
  readonly projectId: ProjectId | null;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly type: MemoryType;
  readonly updatedAt: number;
  readonly filePath: string;
}

export interface MemoryDocument extends MemorySummary {
  readonly body: string;
}

export interface MemoryTombstone {
  readonly id: MemoryTombstoneId;
  readonly scope: MemoryScope;
  readonly projectId: ProjectId | null;
  readonly slug: string;
  readonly title: string;
  readonly contentHash: string;
  readonly deletedAt: number;
}

export const MemorySettingsKey = {
  distillationEnabled: "memory.distillationEnabled",
  distillationModel: "memory.distillationModel",
} as const;
export type MemorySettingsKey = (typeof MemorySettingsKey)[keyof typeof MemorySettingsKey];

export const MemoryErrorCode = {
  notFound: "memory.not_found",
  invalidSlug: "memory.invalid_slug",
  unsafePath: "memory.unsafe_path",
  noModel: "memory.no_model",
  distillFailed: "memory.distill_failed",
  conflict: "memory.conflict",
} as const;
export type MemoryErrorCode = (typeof MemoryErrorCode)[keyof typeof MemoryErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "memory.distillationEnabled": boolean;
    "memory.distillationModel": ModelId | null;
  }

  interface Methods {
    "memory/list": {
      params: { scope: MemoryScope; projectId?: ProjectId | null; ensureDir?: boolean };
      result: { rootDir: string; indexMarkdown: string; items: MemorySummary[] };
    };
    "memory/read": {
      params: { scope: MemoryScope; projectId?: ProjectId | null; slug: string };
      result: { document: MemoryDocument };
    };
    "memory/write": {
      params: {
        scope: MemoryScope;
        projectId?: ProjectId | null;
        slug: string;
        name: string;
        description: string;
        type: MemoryType;
        body: string;
      };
      result: { document: MemoryDocument };
    };
    "memory/delete": {
      params: { scope: MemoryScope; projectId?: ProjectId | null; slug: string };
      result: { tombstone: MemoryTombstone };
    };
    "memory/listTombstones": {
      params: { scope?: MemoryScope; projectId?: ProjectId | null };
      result: { tombstones: MemoryTombstone[] };
    };
    "memory/clearTombstone": {
      params: { id: MemoryTombstoneId };
      result: Record<string, never>;
    };
    "memory/distillSession": {
      params: { sessionId: SessionId };
      result: { savedCount: number; skippedTombstoneCount: number };
    };
  }

  interface Notifications {
    "memory/updated": { scope: MemoryScope; projectId: ProjectId | null };
  }
}
