// The Host `prompts` plugin contract: 3-layer prompt templates, AGENTS.md/CLAUDE.md discovery, RPCs & notifications.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { ProjectId } from "@sokami/contracts";

/** Customizable prompt slots: core system prompt, compaction prompt, auto-title prompt, or `tool:<name>` override. */
export type PromptSlot = "system" | "compaction" | "title" | `tool:${string}`;

export type PromptLayerScope = "global" | "project" | "preset";
export type PromptOverlayMode = "append" | "replace";

export interface PromptTemplateEntry {
  id: string;
  slot: PromptSlot;
  scope: PromptLayerScope;
  projectId: ProjectId | null;
  presetName: string | null;
  content: string;
  mode: PromptOverlayMode;
  updatedAt: number;
}

export interface DiscoveredRuleFile {
  /** Canonical absolute path on disk. */
  path: string;
  /** Filename (`AGENTS.md`, `AGENTS.override.md`, or `CLAUDE.md`). */
  filename: string;
  /** File content (bounded). */
  content: string;
  /** Whether the file was truncated to fit the per-file size cap. */
  truncated: boolean;
}

export interface ResolvedPromptResult {
  slot: PromptSlot;
  content: string;
  /** Deterministic SHA-256 hex digest of the resolved template text. */
  revision: string;
}

export const PromptErrorCode = {
  invalidSlot: "prompt.invalid_slot",
  invalidScope: "prompt.invalid_scope",
} as const;
export type PromptErrorCode = (typeof PromptErrorCode)[keyof typeof PromptErrorCode];

declare module "@sokami/contracts" {
  interface Methods {
    "prompt/list": {
      params: { projectId?: ProjectId | null };
      result: {
        defaults: Record<"system" | "compaction" | "title", string>;
        templates: PromptTemplateEntry[];
        activePreset: string | null;
        presets: string[];
      };
    };
    "prompt/set": {
      params: {
        slot: PromptSlot;
        scope: PromptLayerScope;
        projectId?: ProjectId | null;
        presetName?: string | null;
        content: string;
        mode: PromptOverlayMode;
      };
      result: { template: PromptTemplateEntry };
    };
    "prompt/reset": {
      params: {
        slot: PromptSlot;
        scope: PromptLayerScope;
        projectId?: ProjectId | null;
        presetName?: string | null;
      };
      result: Record<string, never>;
    };
    "prompt/setActivePreset": {
      params: { projectId?: ProjectId | null; presetName: string | null };
      result: { activePreset: string | null };
    };
    "prompt/discoverRules": {
      params: { projectPath: string };
      result: { files: DiscoveredRuleFile[] };
    };
  }

  interface Notifications {
    "prompt/updated": { slot: PromptSlot; revision: string };
  }
}
