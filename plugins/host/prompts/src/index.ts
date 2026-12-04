// PromptService (`ctx.prompts`), SQLite template store, 3-layer merging, RPCs, and AGENTS.md discovery.

import { createHash } from "node:crypto";
import { type Context, Service } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, SokamiError } from "@sokami/contracts";
import type { RpcService } from "@sokami/host-rpc";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import { discoverNestedRules, discoverRootRules, formatRuleFilesForContext } from "./agents-discovery.ts";
import { DEFAULT_PROMPTS } from "./defaults.ts";
import { initial } from "./migrations/0001-initial.ts";
import {
  type DiscoveredRuleFile,
  PromptErrorCode,
  type PromptLayerScope,
  type PromptOverlayMode,
  type PromptSlot,
  type PromptTemplateEntry,
  type ResolvedPromptResult,
} from "./protocol.ts";

interface TemplateRow {
  id: string;
  slot: string;
  scope: string;
  project_id: string | null;
  preset_name: string | null;
  content: string;
  mode: string;
  updated_at: number;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function templateId(
  slot: PromptSlot,
  scope: PromptLayerScope,
  projectId: ProjectId | null,
  presetName: string | null,
): string {
  return `${scope}:${projectId ?? ""}:${presetName ?? ""}:${slot}`;
}

function isPromptSlot(value: unknown): value is PromptSlot {
  if (typeof value !== "string") return false;
  if (value === "system" || value === "compaction" || value === "title") return true;
  return value.startsWith("tool:") && value.length > 5 && value.length <= 80;
}

function applyLayer(base: string, entry: PromptTemplateEntry | undefined): string {
  if (entry === undefined) return base;
  const trimmed = entry.content.trim();
  if (trimmed === "") return base;
  if (entry.mode === "replace") return trimmed;
  return base === "" ? trimmed : `${base}\n\n${trimmed}`;
}

export interface SystemRenderContext {
  date: string;
  os: string;
  project: { name: string; path: string } | null;
  hasTools: boolean;
  /** Active session working directory (always included when standalone or inside a Worktree). */
  cwd?: string;
  /** Human-readable active shell description (e.g. `Windows PowerShell 5.1 (UTF-8)`). */
  shell?: string;
}

export interface RenderedSystemPrompt {
  /** Canonical full static system prompt (`parts.join("\n\n")`). */
  content: string;
  /** 1 or 2 static segments (`[globalBase]` or `[globalBase, projectAndPreset]`) for Anthropic dual breakpoints. */
  parts: string[];
  /** Short SHA-256 revision of the merged static system template. */
  revision: string;
}

/** Formats per-session / volatile environment lines for injection as an append-only `context.message(source: "environment")`. */
export function formatEnvironmentContext(env: SystemRenderContext): string {
  const envLines = [
    "Environment:",
    `- Date: ${env.date}`,
    `- Operating system: ${env.os}`,
    env.hasTools
      ? "- Tools: You have workspace tools available (`read`, `list`, `glob`, `grep`, `write`, `edit`, `shell`, etc.)."
      : "- Tools: No tools are attached in this session.",
  ];
  if (env.project !== null) {
    envLines.push(`- Project: ${env.project.name} (${env.project.path})`);
  }
  if (env.cwd !== undefined && env.cwd !== "" && env.cwd !== env.project?.path) {
    envLines.push(`- Working directory: ${env.cwd}`);
  }
  if (env.shell !== undefined && env.shell !== "") {
    envLines.push(`- Shell: ${env.shell}`);
  }
  return envLines.join("\n");
}

/**
 * Computes a compact delta between two `formatEnvironmentContext` snapshots so mid-session date/cwd/shell
 * updates append only the changed lines instead of repeating unchanged fields. Returns `null` when identical.
 */
export function diffEnvironmentContext(previous: string, next: string): string | null {
  const prevTrim = previous.trim();
  const nextTrim = next.trim();
  if (prevTrim === nextTrim) return null;
  const parseEntries = (text: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
      const m = /^- ([^:]+):\s*(.*)$/.exec(line);
      if (m?.[1] !== undefined) map.set(m[1], m[2] ?? "");
    }
    return map;
  };
  const prevMap = parseEntries(prevTrim);
  const nextMap = parseEntries(nextTrim);
  const changes: string[] = [];
  for (const [key, value] of nextMap) {
    if (prevMap.get(key) !== value) changes.push(`- ${key}: ${value}`);
  }
  for (const key of prevMap.keys()) {
    if (!nextMap.has(key)) changes.push(`- ${key}: (removed)`);
  }
  return changes.length === 0 ? null : `Environment updated:\n${changes.join("\n")}`;
}

/** `ctx.prompts`: 3-layer prompt resolution (`default` -> `global` -> `project` -> `preset`) & `AGENTS.md` discovery. */
export class PromptService extends Service {
  private readonly storage: StorageService;
  private readonly rpc: Pick<RpcService, "notify">;
  private readonly now: () => number;

  private readonly stmtListAll;
  private readonly stmtUpsert;
  private readonly stmtDelete;
  private readonly stmtGetPreset;
  private readonly stmtSetPreset;
  private readonly stmtListPresets;

  constructor(ctx: Context, deps: { storage: StorageService; rpc: Pick<RpcService, "notify">; now?: () => number }) {
    super(ctx, "prompts");
    this.storage = deps.storage;
    this.rpc = deps.rpc;
    this.now = deps.now ?? Date.now;

    this.stmtListAll = this.storage.prepare("SELECT * FROM prompts_template ORDER BY updated_at DESC");
    this.stmtUpsert = this.storage.prepare(
      "INSERT INTO prompts_template (id, slot, scope, project_id, preset_name, content, mode, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET content = excluded.content, mode = excluded.mode, updated_at = excluded.updated_at",
    );
    this.stmtDelete = this.storage.prepare("DELETE FROM prompts_template WHERE id = ?");
    this.stmtGetPreset = this.storage.prepare("SELECT preset_name FROM prompts_active_preset WHERE scope_key = ?");
    this.stmtSetPreset = this.storage.prepare(
      "INSERT INTO prompts_active_preset (scope_key, preset_name, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(scope_key) DO UPDATE SET preset_name = excluded.preset_name, updated_at = excluded.updated_at",
    );
    this.stmtListPresets = this.storage.prepare(
      "SELECT DISTINCT preset_name FROM prompts_template WHERE scope = 'preset' AND preset_name IS NOT NULL ORDER BY preset_name ASC",
    );
  }

  listTemplates(projectId?: ProjectId | null): PromptTemplateEntry[] {
    const rows = this.stmtListAll.all() as unknown as TemplateRow[];
    const out: PromptTemplateEntry[] = [];
    for (const row of rows) {
      if (!isPromptSlot(row.slot)) continue;
      if (row.scope !== "global" && row.scope !== "project" && row.scope !== "preset") continue;
      if (row.mode !== "append" && row.mode !== "replace") continue;
      const pid = row.project_id !== null && isId("prj", row.project_id) ? row.project_id : null;
      if (projectId !== undefined && row.scope === "project" && pid !== projectId) continue;
      out.push({
        id: row.id,
        slot: row.slot,
        scope: row.scope,
        projectId: pid,
        presetName: row.preset_name,
        content: row.content,
        mode: row.mode,
        updatedAt: row.updated_at,
      });
    }
    return out;
  }

  listPresets(): string[] {
    const rows = this.stmtListPresets.all() as Array<{ preset_name?: unknown }>;
    return rows.map((r) => r.preset_name).filter((n): n is string => typeof n === "string" && n !== "");
  }

  getActivePreset(projectId?: ProjectId | null): string | null {
    if (projectId !== undefined && projectId !== null) {
      const projRow = this.stmtGetPreset.get(`project:${projectId}`) as { preset_name?: unknown } | undefined;
      // An explicit project row (even with `preset_name = null`) overrides the global preset so projects can opt out!
      if (projRow !== undefined) {
        return typeof projRow.preset_name === "string" && projRow.preset_name !== "" ? projRow.preset_name : null;
      }
    }
    const globalRow = this.stmtGetPreset.get("global") as { preset_name?: unknown } | undefined;
    return typeof globalRow?.preset_name === "string" && globalRow.preset_name !== "" ? globalRow.preset_name : null;
  }

  setActivePreset(presetName: string | null, projectId?: ProjectId | null): string | null {
    const key = projectId !== undefined && projectId !== null ? `project:${projectId}` : "global";
    const cleaned = presetName?.trim() || null;
    this.stmtSetPreset.run(key, cleaned, this.now());
    const resolved = this.resolveSlot("system", projectId ?? null);
    this.rpc.notify("prompt/updated", { slot: "system", revision: resolved.revision });
    return cleaned;
  }

  setTemplate(input: {
    slot: PromptSlot;
    scope: PromptLayerScope;
    projectId?: ProjectId | null;
    presetName?: string | null;
    content: string;
    mode: PromptOverlayMode;
  }): PromptTemplateEntry {
    if (!isPromptSlot(input.slot)) {
      throw new SokamiError(PromptErrorCode.invalidSlot, `Invalid prompt slot: ${String(input.slot)}`);
    }
    if (input.scope === "project" && (input.projectId === undefined || input.projectId === null)) {
      throw new SokamiError(PromptErrorCode.invalidScope, "Project scope requires a projectId");
    }
    if (
      input.scope === "preset" &&
      (input.presetName === undefined || input.presetName === null || input.presetName.trim() === "")
    ) {
      throw new SokamiError(PromptErrorCode.invalidScope, "Preset scope requires a presetName");
    }
    const pid = input.scope === "project" ? (input.projectId ?? null) : null;
    const preset = input.scope === "preset" ? (input.presetName?.trim() ?? null) : null;
    const id = templateId(input.slot, input.scope, pid, preset);
    const updatedAt = this.now();
    this.stmtUpsert.run(id, input.slot, input.scope, pid, preset, input.content, input.mode, updatedAt);
    const entry: PromptTemplateEntry = {
      id,
      slot: input.slot,
      scope: input.scope,
      projectId: pid,
      presetName: preset,
      content: input.content,
      mode: input.mode,
      updatedAt,
    };
    const resolved = this.resolveSlot(input.slot, pid);
    this.rpc.notify("prompt/updated", { slot: input.slot, revision: resolved.revision });
    return entry;
  }

  resetTemplate(input: {
    slot: PromptSlot;
    scope: PromptLayerScope;
    projectId?: ProjectId | null;
    presetName?: string | null;
  }): void {
    const pid = input.scope === "project" ? (input.projectId ?? null) : null;
    const preset = input.scope === "preset" ? (input.presetName?.trim() ?? null) : null;
    this.stmtDelete.run(templateId(input.slot, input.scope, pid, preset));
    const resolved = this.resolveSlot(input.slot, pid);
    this.rpc.notify("prompt/updated", { slot: input.slot, revision: resolved.revision });
  }

  private resolveSlotFromCached(
    slot: PromptSlot,
    projectId: ProjectId | null,
    templates: readonly PromptTemplateEntry[],
    activePreset: string | null,
  ): ResolvedPromptResult {
    const matching = templates.filter((t) => t.slot === slot);
    const globalLayer = matching.find((t) => t.scope === "global");
    const projectLayer =
      projectId === null ? undefined : matching.find((t) => t.scope === "project" && t.projectId === projectId);
    const presetLayer =
      activePreset === null ? undefined : matching.find((t) => t.scope === "preset" && t.presetName === activePreset);

    let content = slot === "system" || slot === "compaction" || slot === "title" ? DEFAULT_PROMPTS[slot] : "";
    content = applyLayer(content, globalLayer);
    content = applyLayer(content, projectLayer);
    content = applyLayer(content, presetLayer);

    return { slot, content, revision: sha256Short(content) };
  }

  /** Resolves the effective template for `slot` by merging built-in default -> global -> project -> active preset. */
  resolveSlot(slot: PromptSlot, projectId: ProjectId | null = null): ResolvedPromptResult {
    return this.resolveSlotFromCached(slot, projectId, this.listTemplates(), this.getActivePreset(projectId));
  }

  /**
   * Renders the cross-session static system prompt split into 1 or 2 cacheable segments (`[globalBase]` or
   * `[globalBase, projectAndPreset]`). Volatile fields (`date`, `cwd`, `project.path`, `shell`) are intentionally
   * omitted here and emitted via `renderEnvironment()` as an append-only `context.message` so sessions & worktrees
   * share the exact same KV-cache prefix.
   */
  renderSystem(projectId: ProjectId | null, _env?: SystemRenderContext): RenderedSystemPrompt {
    const templates = this.listTemplates();
    const activePreset = this.getActivePreset(projectId);
    const matching = templates.filter((t) => t.slot === "system");
    const globalLayer = matching.find((t) => t.scope === "global");
    const projectLayer =
      projectId === null ? undefined : matching.find((t) => t.scope === "project" && t.projectId === projectId);
    const presetLayer =
      activePreset === null ? undefined : matching.find((t) => t.scope === "preset" && t.presetName === activePreset);

    const globalPart = applyLayer(DEFAULT_PROMPTS.system, globalLayer);
    const projectText = projectLayer?.content.trim() ?? "";
    const presetText = presetLayer?.content.trim() ?? "";

    let parts: string[];
    if (presetText !== "" && presetLayer?.mode === "replace") {
      parts = [presetText];
    } else if (projectText !== "" && projectLayer?.mode === "replace") {
      parts = [presetText !== "" ? `${projectText}\n\n${presetText}` : projectText];
    } else {
      const scoped: string[] = [];
      if (projectText !== "") scoped.push(projectText);
      if (presetText !== "") scoped.push(presetText);
      parts = scoped.length > 0 ? [globalPart, scoped.join("\n\n")] : [globalPart];
    }
    const content = parts.join("\n\n");
    return { content, parts, revision: sha256Short(content) };
  }

  /** Renders the volatile per-session environment block (`Date`, `OS`, `Project`, `cwd`, `Shell`). */
  renderEnvironment(env: SystemRenderContext): string {
    return formatEnvironmentContext(env);
  }

  /** Returns custom `tool:<name>` description overrides merged across layers in a single DB scan. */
  resolveToolDescriptionOverrides(projectId: ProjectId | null): ReadonlyMap<string, string> {
    const allToolTemplates = this.listTemplates().filter((t) => t.slot.startsWith("tool:"));
    const slots = new Set<PromptSlot>(allToolTemplates.map((t) => t.slot));
    const activePreset = this.getActivePreset(projectId);
    const map = new Map<string, string>();
    for (const slot of slots) {
      const resolved = this.resolveSlotFromCached(slot, projectId, allToolTemplates, activePreset);
      if (resolved.content.trim() !== "") {
        map.set(slot.slice("tool:".length), resolved.content);
      }
    }
    return map;
  }

  discoverRootRules(projectPath: string): DiscoveredRuleFile[] {
    return discoverRootRules(projectPath);
  }

  discoverNestedRules(
    projectPath: string,
    touchedPaths: readonly string[],
    alreadyLoadedPaths: ReadonlySet<string>,
  ): DiscoveredRuleFile[] {
    return discoverNestedRules(projectPath, touchedPaths, alreadyLoadedPaths);
  }

  formatRules(files: readonly DiscoveredRuleFile[], baseRoot?: string): string {
    return formatRuleFilesForContext(files, baseRoot);
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    prompts: PromptService;
  }
}

export const name = "prompts";
export const inject = ["storage", "rpc"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value));
const promptSlotSchema = z.custom<PromptSlot>(isPromptSlot);

const listSchema: z.ZodType<ParamsOf<"prompt/list">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
});

const setSchema: z.ZodType<ParamsOf<"prompt/set">> = z.strictObject({
  slot: promptSlotSchema,
  scope: z.enum(["global", "project", "preset"]),
  projectId: projectIdSchema.nullable().exactOptional(),
  presetName: z.string().min(1).max(64).nullable().exactOptional(),
  content: z.string().max(100_000),
  mode: z.enum(["append", "replace"]),
});

const resetSchema: z.ZodType<ParamsOf<"prompt/reset">> = z.strictObject({
  slot: promptSlotSchema,
  scope: z.enum(["global", "project", "preset"]),
  projectId: projectIdSchema.nullable().exactOptional(),
  presetName: z.string().min(1).max(64).nullable().exactOptional(),
});

const setPresetSchema: z.ZodType<ParamsOf<"prompt/setActivePreset">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  presetName: z.string().min(1).max(64).nullable(),
});

const discoverSchema: z.ZodType<ParamsOf<"prompt/discoverRules">> = z.strictObject({
  projectPath: z.string().min(1).max(4096),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.storage.migrate("prompts", [initial]);
  const service = new PromptService(ctx, { storage: ctx.storage, rpc: ctx.rpc });

  ctx.rpc.method("prompt/list", {
    params: listSchema,
    handler: ({ projectId }) => ({
      defaults: { ...DEFAULT_PROMPTS },
      templates: service.listTemplates(projectId),
      activePreset: service.getActivePreset(projectId),
      presets: service.listPresets(),
    }),
  });
  ctx.rpc.method("prompt/set", {
    params: setSchema,
    handler: (params) => ({ template: service.setTemplate(params) }),
  });
  ctx.rpc.method("prompt/reset", {
    params: resetSchema,
    handler: (params) => {
      service.resetTemplate(params);
      return {};
    },
  });
  ctx.rpc.method("prompt/setActivePreset", {
    params: setPresetSchema,
    handler: ({ projectId, presetName }) => ({
      activePreset: service.setActivePreset(presetName, projectId),
    }),
  });
  ctx.rpc.method("prompt/discoverRules", {
    params: discoverSchema,
    handler: ({ projectPath }) => ({
      files: service.discoverRootRules(projectPath),
    }),
  });
}
