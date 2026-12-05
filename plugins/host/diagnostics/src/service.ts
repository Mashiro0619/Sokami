// DiagnosticsService: orchestrates Tier 1 runners + optional Tier 2 LSP + post-edit tool enrichment.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type JsonObject, type ProjectId, SokamiError } from "@sokami/contracts";
import type { LspService } from "@sokami/host-lsp";
import type { ProjectService } from "@sokami/host-projects";
import type { ToolResult } from "@sokami/host-tools/protocol";
import { canonicalPathKey as canonicalExistingPathKey, isWithinPath } from "@sokami/text-io";
import { finalizeDiagnostics, type RawDiagnostic } from "./parsers.ts";
import {
  type DiagnosticItem,
  type DiagnosticRunnerError,
  type DiagnosticRunnerInfo,
  DiagnosticsErrorCode,
  type ProjectDiagnosticsSnapshot,
} from "./protocol.ts";
import {
  authorizeDiagnosticRunners,
  detectProjectRunners,
  type RunnerExecutionAuthorization,
  runFastFileDiagnostics,
  runProjectDiagnostics,
} from "./runners.ts";

export interface DiagnosticsServiceDeps {
  projects: Pick<ProjectService, "get" | "list">;
  lsp?: Pick<LspService, "isEnabled" | "diagnoseFile"> & Partial<Pick<LspService, "stopProject" | "recheckOpenFiles">>;
  isEnabled(): boolean;
  isAutoAfterEdit(): boolean;
  getCustomCommand(): string;
  getTrustedProjects?(): Readonly<Record<string, string>>;
  setTrustedProjects?(value: Record<string, string>): void;
  notifyUpdated(snapshot: ProjectDiagnosticsSnapshot): void;
}

function normalizePathKey(path: string): string {
  const norm = resolve(path);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

const isPathInsideRoot = (projectRoot: string, targetPath: string): boolean =>
  isWithinPath(targetPath, projectRoot, { canonicalize: true });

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
  private readonly trustGenerations = new Map<ProjectId, number>();

  private getTrustGen(projectId: ProjectId): number {
    return this.trustGenerations.get(projectId) ?? 0;
  }

  private bumpTrustGen(projectId: ProjectId): number {
    const next = this.getTrustGen(projectId) + 1;
    this.trustGenerations.set(projectId, next);
    return next;
  }
  private readonly memoryTrusted = new Map<ProjectId, string>();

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

  private readTrustedProjects(): Readonly<Record<string, string>> {
    if (this.deps.getTrustedProjects !== undefined) {
      return this.deps.getTrustedProjects();
    }
    return Object.fromEntries(this.memoryTrusted.entries());
  }

  private writeTrustedProjects(next: Record<string, string>): void {
    if (this.deps.setTrustedProjects !== undefined) {
      this.deps.setTrustedProjects(next);
      return;
    }
    this.memoryTrusted.clear();
    for (const [key, value] of Object.entries(next)) {
      this.memoryTrusted.set(key as ProjectId, value);
    }
  }

  isProjectTrusted(projectId: ProjectId): boolean {
    const project = this.deps.projects.get(projectId);
    if (project === undefined || "removedAt" in project) return false;
    const stored = this.readTrustedProjects()[projectId];
    return typeof stored === "string" && stored !== "" && stored === canonicalExistingPathKey(project.path);
  }

  async setProjectTrust(projectId: ProjectId, trusted: boolean): Promise<ProjectDiagnosticsSnapshot> {
    const root = this.getProjectRoot(projectId);
    this.bumpTrustGen(projectId);
    const next = { ...this.readTrustedProjects() };
    if (trusted) {
      next[projectId] = canonicalExistingPathKey(root);
    } else {
      delete next[projectId];
    }
    this.writeTrustedProjects(next);

    const prev = this.list(projectId);
    const snap: ProjectDiagnosticsSnapshot = trusted
      ? {
          ...prev,
          projectTrusted: true,
          blockedProjectRunners: [],
        }
      : {
          projectId,
          updatedAt: prev.updatedAt,
          running: false,
          projectTrusted: false,
          blockedProjectRunners: [],
          runnersUsed: [],
          items: [],
          errorCount: 0,
          warningCount: 0,
        };
    this.snapshots.set(projectId, snap);
    this.deps.notifyUpdated(snap);
    if (!trusted) {
      await this.deps.lsp?.stopProject?.(projectId)?.catch(() => {});
    }
    return snap;
  }

  private findProjectIdByPath(dirPath: string): ProjectId | null {
    const norm = normalizePathKey(dirPath);
    let bestId: ProjectId | null = null;
    let bestLen = -1;
    for (const project of this.deps.projects.list()) {
      const pNorm = normalizePathKey(project.path);
      const matches =
        norm === pNorm ||
        (pNorm.endsWith("\\") || pNorm.endsWith("/")
          ? norm.startsWith(pNorm)
          : norm.startsWith(`${pNorm}\\`) || norm.startsWith(`${pNorm}/`));
      if (matches && pNorm.length > bestLen) {
        bestId = project.id;
        bestLen = pNorm.length;
      }
    }
    return bestId;
  }

  list(projectId: ProjectId): ProjectDiagnosticsSnapshot {
    this.getProjectRoot(projectId);
    const projectTrusted = this.isProjectTrusted(projectId);
    const existing = this.snapshots.get(projectId);
    if (existing !== undefined) {
      return existing.projectTrusted === projectTrusted ? existing : { ...existing, projectTrusted };
    }
    return {
      projectId,
      updatedAt: 0,
      running: false,
      projectTrusted,
      blockedProjectRunners: [],
      runnersUsed: [],
      items: [],
      errorCount: 0,
      warningCount: 0,
    };
  }

  async runners(projectId: ProjectId): Promise<readonly DiagnosticRunnerInfo[]> {
    const root = this.getProjectRoot(projectId);
    const detected = await detectProjectRunners(root, this.deps.getCustomCommand());
    return detected.infos;
  }

  async run(
    projectId: ProjectId,
    options?: { filePath?: string; runnerIds?: readonly string[]; rootOverride?: string },
  ): Promise<ProjectDiagnosticsSnapshot> {
    const projectRoot = this.getProjectRoot(projectId);
    const root = options?.rootOverride ?? projectRoot;
    const trustGen = this.getTrustGen(projectId);
    const projectTrusted = this.isProjectTrusted(projectId);
    if (!this.deps.isEnabled()) {
      return this.commitSnapshot(projectId, [], [], { projectTrusted, blockedProjectRunners: [] });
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

    const authorization: RunnerExecutionAuthorization = {
      allowProjectBinaries: projectTrusted,
      allowProjectCode: projectTrusted,
    };

    if (!projectTrusted) {
      const detected = await detectProjectRunners(root, this.deps.getCustomCommand());
      const authorized = authorizeDiagnosticRunners(detected, authorization);
      const requestedFilter =
        options?.runnerIds !== undefined && options.runnerIds.length > 0 ? new Set(options.runnerIds) : null;
      const blocked = authorized.blocked.filter((id) => requestedFilter === null || requestedFilter.has(id));
      if (blocked.length > 0) {
        if (this.getTrustGen(projectId) === trustGen) {
          const prev = this.list(projectId);
          const blockedSnap: ProjectDiagnosticsSnapshot = {
            ...prev,
            running: false,
            projectTrusted: false,
            blockedProjectRunners: blocked,
          };
          this.snapshots.set(projectId, blockedSnap);
          this.deps.notifyUpdated(blockedSnap);
        }
        throw new SokamiError(
          DiagnosticsErrorCode.projectUntrusted,
          `Project diagnostics require explicit trust before running project executables (${blocked.join(", ")})`,
          { details: { projectId, blockedRunners: blocked } },
        );
      }
    }

    if (this.getTrustGen(projectId) !== trustGen) {
      return this.list(projectId);
    }
    const prev = this.list(projectId);
    const runningSnap: ProjectDiagnosticsSnapshot = { ...prev, running: true, projectTrusted };
    this.snapshots.set(projectId, runningSnap);
    this.deps.notifyUpdated(runningSnap);

    try {
      if (targetAbsFile !== undefined) {
        const targetKey = normalizePathKey(targetAbsFile);
        const kept = prev.items.filter((item) => normalizePathKey(item.filePath) !== targetKey);
        if (!existsSync(targetAbsFile)) {
          const merged = finalizeDiagnostics(projectRoot, kept);
          return this.commitSnapshot(projectId, prev.runnersUsed, merged, {
            projectTrusted,
            blockedProjectRunners: prev.blockedProjectRunners,
            ...(prev.runnerErrors !== undefined ? { runnerErrors: prev.runnerErrors } : {}),
          });
        }
        const { runnersUsed, blockedRunners, items } = await this.diagnoseSingleFile(root, targetAbsFile, {
          ...authorization,
          allowLsp: projectTrusted,
        });
        if (this.getTrustGen(projectId) !== trustGen) {
          return this.list(projectId);
        }
        const mergedRunners = Array.from(new Set([...prev.runnersUsed, ...runnersUsed]));
        const merged = finalizeDiagnostics(root, [...kept, ...items]);
        return this.commitSnapshot(projectId, mergedRunners, merged, {
          projectTrusted,
          blockedProjectRunners: blockedRunners,
          ...(prev.runnerErrors !== undefined ? { runnerErrors: prev.runnerErrors } : {}),
        });
      }

      const includeLsp =
        projectTrusted &&
        this.deps.lsp?.isEnabled() === true &&
        (options?.runnerIds === undefined || options.runnerIds.length === 0 || options.runnerIds.includes("lsp"));
      const [res, lspItems] = await Promise.all([
        runProjectDiagnostics(root, this.deps.getCustomCommand(), authorization, options?.runnerIds),
        includeLsp && this.deps.lsp?.recheckOpenFiles !== undefined
          ? this.deps.lsp.recheckOpenFiles(root)
          : Promise.resolve([]),
      ]);
      if (this.getTrustGen(projectId) !== trustGen) {
        return this.list(projectId);
      }
      const runnersUsed = [...res.runnersUsed];
      if (lspItems.length > 0 && !runnersUsed.includes("lsp")) runnersUsed.push("lsp");
      const finalized = finalizeDiagnostics(root, [...res.items, ...lspItems]);
      return this.commitSnapshot(projectId, runnersUsed, finalized, {
        projectTrusted,
        blockedProjectRunners: res.blockedRunners,
        runnerErrors: res.runnerErrors,
      });
    } catch (error) {
      if (this.getTrustGen(projectId) === trustGen) {
        const restored: ProjectDiagnosticsSnapshot = { ...prev, running: false, projectTrusted };
        this.snapshots.set(projectId, restored);
        this.deps.notifyUpdated(restored);
      }
      throw error;
    }
  }

  /** Runs fast Tier 1 + optional Tier 2 LSP diagnostics on one file, enforcing execution authorization. */
  async diagnoseSingleFile(
    projectRoot: string,
    absFilePath: string,
    authorization: RunnerExecutionAuthorization & { readonly allowLsp?: boolean },
  ): Promise<{ runnersUsed: string[]; blockedRunners: string[]; items: RawDiagnostic[] }> {
    const allowLsp = authorization.allowLsp ?? authorization.allowProjectCode;
    const [tier1, tier2] = await Promise.all([
      runFastFileDiagnostics(projectRoot, absFilePath, this.deps.getCustomCommand(), authorization),
      allowLsp && this.deps.lsp?.isEnabled()
        ? this.deps.lsp.diagnoseFile(projectRoot, absFilePath)
        : Promise.resolve([]),
    ]);
    const runnersUsed = [...tier1.runnersUsed];
    if (tier2.length > 0 && !runnersUsed.includes("lsp")) runnersUsed.push("lsp");
    return {
      runnersUsed,
      blockedRunners: tier1.blockedRunners,
      items: [...tier1.items, ...tier2],
    };
  }

  /**
   * Post-execute hook for `edit` and `write` tools:
   * - Enforces project trust before executing project-local binaries or project-code diagnostic runners.
   * - Runs authorized fast single-file diagnostics + optional LSP on modified files.
   * - Updates cached project snapshot & notifies clients.
   * - Enriches `result.content` & `result.details.diagnostics` when errors/warnings exist.
   */
  async enrichAfterEdit(cwd: string, modifiedPaths: readonly string[], result: ToolResult): Promise<ToolResult> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit() || result.isError || modifiedPaths.length === 0) {
      return result;
    }

    const projectId = this.findProjectIdByPath(cwd);
    const trustGen = projectId !== null ? this.getTrustGen(projectId) : 0;
    const root = projectId !== null ? this.getProjectRoot(projectId) : cwd;
    const projectTrusted = projectId !== null && this.isProjectTrusted(projectId);
    const authorization = {
      allowProjectBinaries: projectTrusted,
      allowProjectCode: projectTrusted,
      allowLsp: projectTrusted,
    };

    const allRaw: RawDiagnostic[] = [];
    const runnersSet = new Set<string>();
    const blockedSet = new Set<string>();
    const modifiedKeys = new Set<string>();

    for (const rawPath of modifiedPaths.slice(0, 5)) {
      const absFile = resolve(root, rawPath);
      modifiedKeys.add(normalizePathKey(absFile));
      const { runnersUsed, blockedRunners, items } = await this.diagnoseSingleFile(root, absFile, authorization);
      for (const r of runnersUsed) runnersSet.add(r);
      for (const b of blockedRunners) blockedSet.add(b);
      allRaw.push(...items);
    }

    const fileDiagnostics = finalizeDiagnostics(root, allRaw);

    if (projectId !== null && this.getTrustGen(projectId) === trustGen) {
      const prev = this.list(projectId);
      const kept = prev.items.filter((item) => !modifiedKeys.has(normalizePathKey(item.filePath)));
      const merged = finalizeDiagnostics(root, [...kept, ...fileDiagnostics]);
      const mergedRunners = Array.from(new Set([...prev.runnersUsed, ...runnersSet]));
      this.commitSnapshot(projectId, mergedRunners, merged, {
        projectTrusted,
        blockedProjectRunners: [...blockedSet],
        ...(prev.runnerErrors !== undefined ? { runnerErrors: prev.runnerErrors } : {}),
        preserveUpdatedAt: runnersSet.size === 0 && blockedSet.size > 0 && prev.updatedAt === 0,
      });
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
    this.bumpTrustGen(projectId);
    this.snapshots.delete(projectId);
    const existing = this.readTrustedProjects();
    if (projectId in existing) {
      const next = { ...existing };
      delete next[projectId];
      this.writeTrustedProjects(next);
    }
  }

  /** Silently refreshes diagnostics for one saved/reverted file (including deleting stale items when removed). */
  async refreshFile(projectId: ProjectId, absFilePath: string, rootOverride?: string): Promise<void> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit()) return;
    if (!this.isProjectTrusted(projectId)) return;
    try {
      const projectRoot = this.getProjectRoot(projectId);
      const effectiveRoot =
        rootOverride ?? (isPathInsideRoot(projectRoot, absFilePath) ? projectRoot : dirname(absFilePath));
      await this.run(projectId, {
        filePath: absFilePath,
        ...(effectiveRoot !== projectRoot ? { rootOverride: effectiveRoot } : {}),
      });
    } catch {
      // Background refresh must not throw unhandled rejections on transient file delete or disconnect.
    }
  }

  /** Refreshes diagnostics for edited/reverted files belonging to a registered trusted project (or removes deleted ones). */
  async refreshFilesInDir(cwd: string, absFilePaths: readonly string[], explicitProjectId?: ProjectId): Promise<void> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit() || absFilePaths.length === 0) return;
    const projectId = explicitProjectId ?? this.findProjectIdByPath(cwd);
    if (projectId === null || !this.isProjectTrusted(projectId)) return;
    const projectRoot = this.getProjectRoot(projectId);
    const rootOverride = isPathInsideRoot(projectRoot, cwd) ? undefined : cwd;
    for (const filePath of absFilePaths.slice(0, 12)) {
      await this.refreshFile(projectId, filePath, rootOverride);
    }
  }

  private commitSnapshot(
    projectId: ProjectId,
    runnersUsed: readonly string[],
    items: readonly DiagnosticItem[],
    meta: {
      readonly projectTrusted: boolean;
      readonly blockedProjectRunners: readonly string[];
      readonly runnerErrors?: readonly DiagnosticRunnerError[];
      readonly preserveUpdatedAt?: boolean;
    },
  ): ProjectDiagnosticsSnapshot {
    const { errorCount, warningCount } = countBySeverity(items);
    const snap: ProjectDiagnosticsSnapshot = {
      projectId,
      updatedAt: meta.preserveUpdatedAt === true ? 0 : Date.now(),
      running: false,
      projectTrusted: meta.projectTrusted,
      blockedProjectRunners: meta.blockedProjectRunners,
      runnersUsed,
      ...(meta.runnerErrors !== undefined && meta.runnerErrors.length > 0 ? { runnerErrors: meta.runnerErrors } : {}),
      items,
      errorCount,
      warningCount,
    };
    this.snapshots.set(projectId, snap);
    this.deps.notifyUpdated(snap);
    return snap;
  }
}
