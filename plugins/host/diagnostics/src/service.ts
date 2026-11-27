// DiagnosticsService: orchestrates Tier 1 runners + optional Tier 2 LSP + post-edit tool enrichment.

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type JsonObject, type ProjectId, SokamiError } from "@sokami/contracts";
import type { LspService } from "@sokami/host-lsp";
import type { ProjectService } from "@sokami/host-projects";
import type { ToolResult } from "@sokami/host-tools/protocol";
import { finalizeDiagnostics, type RawDiagnostic } from "./parsers.ts";
import {
  type DiagnosticItem,
  type DiagnosticRunnerInfo,
  DiagnosticsErrorCode,
  type ProjectDiagnosticsSnapshot,
} from "./protocol.ts";
import { detectProjectRunners, runFastFileDiagnostics, runProjectDiagnostics } from "./runners.ts";

export interface DiagnosticsServiceDeps {
  projects: Pick<ProjectService, "get" | "list">;
  lsp?: Pick<LspService, "isEnabled" | "diagnoseFile">;
  isEnabled(): boolean;
  isAutoAfterEdit(): boolean;
  getCustomCommand(): string;
  notifyUpdated(snapshot: ProjectDiagnosticsSnapshot): void;
}

function normalizePathKey(path: string): string {
  const norm = resolve(path);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function canonicalExistingPathKey(path: string): string {
  let abs = resolve(path);
  if (existsSync(abs)) {
    try {
      abs = realpathSync.native(abs);
    } catch {
      // Keep resolved path.
    }
  }
  const norm = abs.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isPathInsideRoot(projectRoot: string, targetPath: string): boolean {
  const rootKey = canonicalExistingPathKey(projectRoot);
  const targetKey = canonicalExistingPathKey(targetPath);
  return targetKey === rootKey || targetKey.startsWith(`${rootKey}/`);
}

function countBySeverity(items: readonly DiagnosticItem[]): { errorCount: number; warningCount: number } {
  let errorCount = 0;
  let warningCount = 0;
  for (const item of items) {
    if (item.severity === "error") errorCount += 1;
    else if (item.severity === "warning") warningCount += 1;
  }
  return { errorCount, warningCount };
}

/** Formats concise diagnostic summary appended to `tool.result` so the LLM can immediately self-fix errors. */
export function formatDiagnosticsForModel(items: readonly DiagnosticItem[]): string {
  if (items.length === 0) return "";
  const shown = items.slice(0, 10);
  const lines = shown.map((item) => {
    const loc = item.col !== undefined ? `${item.relPath}:${item.line}:${item.col}` : `${item.relPath}:${item.line}`;
    const tag = item.code !== undefined ? `[${item.source}/${item.code}]` : `[${item.source}]`;
    return `- ${item.severity.toUpperCase()} ${loc} ${tag}: ${item.message}`;
  });
  const more = items.length > shown.length ? `\n... and ${items.length - shown.length} more diagnostic(s).` : "";
  return `\n\n<diagnostics>\nDiagnostics detected after editing:\n${lines.join("\n")}${more}\n</diagnostics>`;
}

function toJsonDiagnostics(items: readonly DiagnosticItem[]): JsonObject[] {
  return items.slice(0, 10).map((item) => ({
    relPath: item.relPath,
    line: item.line,
    ...(item.col !== undefined ? { col: item.col } : {}),
    severity: item.severity,
    message: item.message,
    source: item.source,
    ...(item.code !== undefined ? { code: item.code } : {}),
  }));
}

export class DiagnosticsService extends Service {
  private readonly deps: DiagnosticsServiceDeps;
  private readonly snapshots = new Map<ProjectId, ProjectDiagnosticsSnapshot>();

  constructor(ctx: Context, deps: DiagnosticsServiceDeps) {
    super(ctx, "diagnostics");
    this.deps = deps;
  }

  private getProjectRoot(projectId: ProjectId): string {
    const project = this.deps.projects.get(projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError(DiagnosticsErrorCode.projectNotFound, `Project "${projectId}" does not exist`);
    }
    return project.path;
  }

  private findProjectIdByPath(dirPath: string): ProjectId | null {
    const norm = normalizePathKey(dirPath);
    let bestId: ProjectId | null = null;
    let bestLen = -1;
    for (const project of this.deps.projects.list()) {
      const pNorm = normalizePathKey(project.path);
      if ((norm === pNorm || norm.startsWith(`${pNorm}\\`) || norm.startsWith(`${pNorm}/`)) && pNorm.length > bestLen) {
        bestId = project.id;
        bestLen = pNorm.length;
      }
    }
    return bestId;
  }

  list(projectId: ProjectId): ProjectDiagnosticsSnapshot {
    this.getProjectRoot(projectId);
    return (
      this.snapshots.get(projectId) ?? {
        projectId,
        updatedAt: 0,
        running: false,
        runnersUsed: [],
        items: [],
        errorCount: 0,
        warningCount: 0,
      }
    );
  }

  async runners(projectId: ProjectId): Promise<readonly DiagnosticRunnerInfo[]> {
    const root = this.getProjectRoot(projectId);
    const detected = await detectProjectRunners(root, this.deps.getCustomCommand());
    return detected.infos;
  }

  async run(
    projectId: ProjectId,
    options?: { filePath?: string; runnerIds?: readonly string[] },
  ): Promise<ProjectDiagnosticsSnapshot> {
    const root = this.getProjectRoot(projectId);
    if (!this.deps.isEnabled()) {
      return this.commitSnapshot(projectId, [], []);
    }

    let targetAbsFile: string | undefined;
    if (options?.filePath !== undefined) {
      targetAbsFile = resolve(root, options.filePath);
      if (!isPathInsideRoot(root, targetAbsFile)) {
        throw new SokamiError(DiagnosticsErrorCode.invalidPath, `File "${options.filePath}" is outside project root`, {
          details: { projectId, filePath: options.filePath },
        });
      }
    }

    const prev = this.list(projectId);
    const runningSnap: ProjectDiagnosticsSnapshot = { ...prev, running: true };
    this.snapshots.set(projectId, runningSnap);
    this.deps.notifyUpdated(runningSnap);

    try {
      if (targetAbsFile !== undefined) {
        const { runnersUsed, items } = await this.diagnoseSingleFile(root, targetAbsFile);
        const targetKey = normalizePathKey(targetAbsFile);
        const kept = prev.items.filter((item) => normalizePathKey(item.filePath) !== targetKey);
        const merged = finalizeDiagnostics(root, [...kept, ...items]);
        return this.commitSnapshot(projectId, runnersUsed, merged);
      }

      const res = await runProjectDiagnostics(root, this.deps.getCustomCommand(), options?.runnerIds);
      const finalized = finalizeDiagnostics(root, res.items);
      return this.commitSnapshot(projectId, res.runnersUsed, finalized);
    } catch (error) {
      const restored: ProjectDiagnosticsSnapshot = { ...prev, running: false };
      this.snapshots.set(projectId, restored);
      this.deps.notifyUpdated(restored);
      throw error;
    }
  }

  /** Runs fast Tier 1 + optional Tier 2 LSP diagnostics on one file. */
  async diagnoseSingleFile(
    projectRoot: string,
    absFilePath: string,
  ): Promise<{ runnersUsed: string[]; items: RawDiagnostic[] }> {
    const [tier1, tier2] = await Promise.all([
      runFastFileDiagnostics(projectRoot, absFilePath, this.deps.getCustomCommand()),
      this.deps.lsp?.isEnabled() ? this.deps.lsp.diagnoseFile(projectRoot, absFilePath) : Promise.resolve([]),
    ]);
    const runnersUsed = [...tier1.runnersUsed];
    if (tier2.length > 0 && !runnersUsed.includes("lsp")) runnersUsed.push("lsp");
    return {
      runnersUsed,
      items: [...tier1.items, ...tier2],
    };
  }

  /**
   * Post-execute hook for `edit` and `write` tools:
   * - Runs fast single-file diagnostics + optional LSP on modified files.
   * - Updates cached project snapshot & notifies clients.
   * - Enriches `result.content` & `result.details.diagnostics` when errors/warnings exist.
   */
  async enrichAfterEdit(cwd: string, modifiedPaths: readonly string[], result: ToolResult): Promise<ToolResult> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit() || result.isError || modifiedPaths.length === 0) {
      return result;
    }

    const projectId = this.findProjectIdByPath(cwd);
    const root = projectId !== null ? this.getProjectRoot(projectId) : cwd;

    const allRaw: RawDiagnostic[] = [];
    const runnersSet = new Set<string>();
    const modifiedKeys = new Set<string>();

    for (const rawPath of modifiedPaths.slice(0, 5)) {
      const absFile = resolve(root, rawPath);
      modifiedKeys.add(normalizePathKey(absFile));
      const { runnersUsed, items } = await this.diagnoseSingleFile(root, absFile);
      for (const r of runnersUsed) runnersSet.add(r);
      allRaw.push(...items);
    }

    const fileDiagnostics = finalizeDiagnostics(root, allRaw);

    if (projectId !== null) {
      const prev = this.list(projectId);
      const kept = prev.items.filter((item) => !modifiedKeys.has(normalizePathKey(item.filePath)));
      const merged = finalizeDiagnostics(root, [...kept, ...fileDiagnostics]);
      this.commitSnapshot(projectId, [...runnersSet], merged);
    }

    const notable = fileDiagnostics.filter((item) => item.severity === "error" || item.severity === "warning");
    if (notable.length === 0) return result;

    const summaryText = formatDiagnosticsForModel(notable);
    const nextContent = [...result.content];
    const lastTextIdx = nextContent.findLastIndex((part) => part.type === "text");
    if (lastTextIdx !== -1) {
      const prevPart = nextContent[lastTextIdx];
      if (prevPart !== undefined && prevPart.type === "text") {
        nextContent[lastTextIdx] = { type: "text", text: `${prevPart.text}${summaryText}` };
      }
    } else {
      nextContent.push({ type: "text", text: summaryText.trimStart() });
    }

    return {
      ...result,
      content: nextContent,
      details: {
        ...(result.details ?? {}),
        diagnostics: toJsonDiagnostics(notable),
      },
    };
  }

  dropProject(projectId: ProjectId): void {
    this.snapshots.delete(projectId);
  }

  private commitSnapshot(
    projectId: ProjectId,
    runnersUsed: readonly string[],
    items: readonly DiagnosticItem[],
  ): ProjectDiagnosticsSnapshot {
    const { errorCount, warningCount } = countBySeverity(items);
    const snap: ProjectDiagnosticsSnapshot = {
      projectId,
      updatedAt: Date.now(),
      running: false,
      runnersUsed,
      items,
      errorCount,
      warningCount,
    };
    this.snapshots.set(projectId, snap);
    this.deps.notifyUpdated(snap);
    return snap;
  }
}
