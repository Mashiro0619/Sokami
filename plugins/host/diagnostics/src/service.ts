// DiagnosticsService: orchestrates Tier 1 static diagnostic runners and post-edit tool enrichment.

import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type JsonObject, KeyedMutex, type ProjectId, SokamiError } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import type { ToolResult } from "@sokami/host-tools/protocol";
import { canonicalPathKey as canonicalExistingPathKey, isWithinPath, sha256Hex } from "@sokami/text-io";
import { finalizeDiagnostics } from "./parsers.ts";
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
  isEnabled(): boolean;
  isAutoAfterEdit(): boolean;
  getCustomCommand(): string;
  getTrustedProjects?(): Readonly<Record<string, string>>;
  setTrustedProjects?(value: Record<string, string>): void;
  runFastFile?: typeof runFastFileDiagnostics;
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

interface WorkspaceChecks {
  key: string;
  root: string;
  projectId: ProjectId;
  snapshot: ProjectDiagnosticsSnapshot;
  files: Map<string, symbol>;
  processes: Map<string, AbortController>;
  controller: AbortController;
  scans: Map<string, Promise<ProjectDiagnosticsSnapshot>>;
  projectRun: Set<string> | undefined;
}

type InspectedFile = {
  key: string;
  filePath: string;
  items: DiagnosticItem[];
  errors: readonly DiagnosticRunnerError[];
  runners: string[];
  blocked: string[];
  removed?: boolean;
};

// A small bounded read also detects equal-size rewrites with restored mtimes.
async function revision(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) throw new Error("The diagnostic target is no longer a regular file");
    const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    if (info.size > 2097152n) return identity;
    const handle = await open(path, "r");
    try {
      const bytes = Buffer.allocUnsafe(Number(info.size) + 1);
      const read = await handle.read(bytes);
      return `${identity}:${sha256Hex(bytes.subarray(0, read.bytesRead))}`;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class DiagnosticsService extends Service {
  private readonly deps: DiagnosticsServiceDeps;
  private readonly workspaces = new Map<string, WorkspaceChecks>();
  private readonly scans = new KeyedMutex();
  private readonly waitingFiles: Array<() => void> = [];
  private readonly waitingScans: Array<() => void> = [];
  private running = 0;
  private consecutiveFiles = 0;
  private nextRevision = 0;
  private memoryTrusted: Record<string, string> = {};

  constructor(ctx: Context, deps: DiagnosticsServiceDeps) {
    super(ctx, "diagnostics");
    this.deps = deps;
  }

  private async schedule<T>(task: () => Promise<T>, scan = false): Promise<T> {
    if (this.running >= 3)
      await new Promise<void>((resume) => (scan ? this.waitingScans : this.waitingFiles).push(resume));
    else this.running++;
    try {
      return await task();
    } finally {
      // Prefer file feedback over background scans without starving a queued project check.
      const serveScan = this.waitingScans.length > 0 && (!this.waitingFiles.length || this.consecutiveFiles >= 3);
      const next = serveScan ? this.waitingScans.shift() : this.waitingFiles.shift();
      if (next) {
        this.consecutiveFiles = serveScan ? 0 : this.consecutiveFiles + 1;
        next();
      } else {
        this.running--;
        this.consecutiveFiles = 0;
      }
    }
  }

  private getProjectRoot(projectId: ProjectId): string {
    const project = this.deps.projects.get(projectId);
    if (!project || "removedAt" in project)
      throw new SokamiError(DiagnosticsErrorCode.projectNotFound, "The project does not exist");
    return project.path;
  }

  private readTrustedProjects() {
    return this.deps.getTrustedProjects?.() ?? this.memoryTrusted;
  }
  private writeTrustedProjects(next: Record<string, string>): void {
    if (this.deps.setTrustedProjects) this.deps.setTrustedProjects(next);
    else this.memoryTrusted = next;
  }

  private key(projectId: ProjectId, root: string): string {
    const main = this.getProjectRoot(projectId);
    return normalizePathKey(main) === normalizePathKey(root)
      ? projectId
      : `${projectId}:${sha256Hex(Buffer.from(normalizePathKey(root)))}`;
  }

  isProjectTrusted(projectId: ProjectId, root?: string): boolean {
    const project = this.deps.projects.get(projectId);
    if (!project || "removedAt" in project) return false;
    const target = root ?? project.path;
    const saved = this.readTrustedProjects()[this.key(projectId, target)];
    return !!saved && saved === canonicalExistingPathKey(target);
  }

  private scope(projectId: ProjectId, override?: string): WorkspaceChecks {
    const root = override ?? this.getProjectRoot(projectId);
    const key = this.key(projectId, root);
    const existing = this.workspaces.get(key);
    const projectTrusted = this.isProjectTrusted(projectId, root);
    if (existing && existing.snapshot.projectTrusted === projectTrusted) return existing;
    existing?.controller.abort();
    const state: WorkspaceChecks = {
      key,
      root,
      projectId,
      files: new Map(),
      processes: new Map(),
      controller: new AbortController(),
      scans: new Map(),
      projectRun: undefined,
      snapshot: {
        projectId,
        workspacePath: root,
        revision: ++this.nextRevision,
        updatedAt: 0,
        running: false,
        projectTrusted,
        blockedProjectRunners: [],
        runnersUsed: [],
        items: [],
        errorCount: 0,
        warningCount: 0,
      },
    };
    this.workspaces.set(key, state);
    return state;
  }

  private current(state: WorkspaceChecks): boolean {
    return (
      this.workspaces.get(state.key) === state &&
      this.deps.isEnabled() &&
      state.snapshot.projectTrusted === this.isProjectTrusted(state.projectId, state.root)
    );
  }

  private publish(state: WorkspaceChecks, patch: Partial<ProjectDiagnosticsSnapshot>): ProjectDiagnosticsSnapshot {
    const snapshot = {
      ...state.snapshot,
      ...patch,
      ...(patch.items ? { ...countBySeverity(patch.items), stale: patch.items.some((item) => item.stale) } : {}),
      revision: ++this.nextRevision,
      running: state.scans.size > 0 || state.files.size > 0,
    };
    state.snapshot = snapshot;
    this.deps.notifyUpdated(snapshot);
    return snapshot;
  }

  async setProjectTrust(
    projectId: ProjectId,
    trusted: boolean,
    rootOverride?: string,
  ): Promise<ProjectDiagnosticsSnapshot> {
    const state = this.scope(projectId, rootOverride);
    const next = { ...this.readTrustedProjects() };
    if (trusted) {
      const canonical = canonicalExistingPathKey(state.root);
      if (!canonical)
        throw new SokamiError(DiagnosticsErrorCode.invalidPath, "The diagnostic workspace is unavailable");
      next[state.key] = canonical;
    } else delete next[state.key];
    this.writeTrustedProjects(next);
    state.controller.abort();
    this.workspaces.delete(state.key);
    return this.publish(this.scope(projectId, rootOverride), {});
  }

  private findProjectIdByPath(dirPath: string): ProjectId | null {
    let best: ProjectId | null = null,
      bestLength = -1;
    for (const project of this.deps.projects.list()) {
      if (project.path.length > bestLength && isWithinPath(dirPath, project.path)) {
        best = project.id;
        bestLength = project.path.length;
      }
    }
    return best;
  }

  list(projectId: ProjectId, root?: string): ProjectDiagnosticsSnapshot {
    return this.scope(projectId, root).snapshot;
  }
  async runners(projectId: ProjectId, root?: string): Promise<readonly DiagnosticRunnerInfo[]> {
    return (await detectProjectRunners(this.scope(projectId, root).root, this.deps.getCustomCommand())).infos;
  }

  private auth(state: WorkspaceChecks): RunnerExecutionAuthorization {
    const trusted = state.snapshot.projectTrusted;
    return { allowProjectBinaries: trusted, allowProjectCode: trusted };
  }

  async run(
    projectId: ProjectId,
    options?: { filePath?: string; runnerIds?: readonly string[]; rootOverride?: string | undefined },
  ): Promise<ProjectDiagnosticsSnapshot> {
    const state = this.scope(projectId, options?.rootOverride);
    if (!this.deps.isEnabled()) return state.snapshot;
    const { root } = state;
    const file = options?.filePath === undefined ? undefined : resolve(root, options.filePath);
    if (file && !isPathInsideRoot(root, file))
      throw new SokamiError(DiagnosticsErrorCode.invalidPath, "The file is outside the workspace");
    const auth = this.auth(state);
    if (!state.snapshot.projectTrusted) {
      const detected = await detectProjectRunners(root, this.deps.getCustomCommand());
      if (!this.current(state)) return this.list(projectId, root);
      const blocked = authorizeDiagnosticRunners(detected, auth).blocked.filter(
        (id) => !options?.runnerIds?.length || options.runnerIds.includes(id),
      );
      if (blocked.length) {
        this.publish(state, { blockedProjectRunners: blocked });
        throw new SokamiError(
          DiagnosticsErrorCode.projectUntrusted,
          "The workspace requires trust to run these checks",
          { details: { projectId, blockedRunners: blocked } },
        );
      }
    }
    if (file) {
      await this.checkFiles(state, [file]);
      return this.list(projectId, root);
    }
    const command = this.deps.getCustomCommand();
    const ids = options?.runnerIds;
    const key = JSON.stringify([command, [...new Set(ids)].sort()]);
    const pending = state.scans.get(key);
    if (pending) return pending;
    const request: Promise<ProjectDiagnosticsSnapshot> = this.scans.run(state.key, async () => {
      try {
        if (!this.current(state)) return this.list(projectId, root);
        return await this.checkProject(state, key, command, ids);
      } finally {
        if (state.scans.get(key) === request) state.scans.delete(key);
      }
    });
    state.scans.set(key, request);
    return request;
  }

  private async checkProject(state: WorkspaceChecks, key: string, command: string, ids: readonly string[] | undefined) {
    const { projectId, root } = state;
    // A later per-file check owns its paths even if this project scan finishes last.
    const excluded = new Set(state.files.keys());
    const unaffectedError = (error: DiagnosticRunnerError) =>
      Boolean(
        (error.filePath && excluded.has(normalizePathKey(error.filePath))) ||
          (ids?.length && !ids.includes(error.runnerId) && error.runnerId !== "project"),
      );
    state.projectRun = excluded;
    this.publish(state, {});
    try {
      const result = await runProjectDiagnostics(
        root,
        command,
        this.auth(state),
        {
          signal: state.controller.signal,
          schedule: (task) => this.schedule(task, true),
        },
        ids,
      );
      if (!this.current(state) || state.projectRun !== excluded) return this.list(projectId, root);
      const previous = state.snapshot;
      const failures = result.runnerErrors;
      const completed = new Set(result.runnersUsed.filter((id) => !failures.some((error) => error.runnerId === id)));
      const keep: DiagnosticItem[] = [];
      for (const item of previous.items) {
        if (excluded.has(normalizePathKey(item.filePath)) || (ids?.length && !ids.includes(item.source)))
          keep.push(item);
        else if (!completed.has(item.source)) keep.push({ ...item, stale: true });
      }
      const fresh = finalizeDiagnostics(root, result.items).filter(
        (item) => !excluded.has(normalizePathKey(item.filePath)) && isPathInsideRoot(root, item.filePath),
      );
      const errors = [...(previous.runnerErrors ?? []).filter(unaffectedError), ...failures];
      state.projectRun = undefined;
      state.scans.delete(key);
      const unaffected = (names: readonly string[]) => (ids?.length ? names.filter((id) => !ids.includes(id)) : []);
      return this.publish(state, {
        updatedAt: Date.now(),
        runnersUsed: [...unaffected(previous.runnersUsed), ...result.runnersUsed],
        blockedProjectRunners: [...unaffected(previous.blockedProjectRunners), ...result.blockedRunners],
        items: finalizeDiagnostics(root, [...fresh, ...keep]),
        runnerErrors: errors,
        ...(state.files.size ? {} : { coverage: undefined }),
      });
    } catch (error) {
      if (this.current(state) && state.projectRun === excluded) {
        state.projectRun = undefined;
        state.scans.delete(key);
        this.publish(state, {
          items: state.snapshot.items.map((item) =>
            excluded.has(normalizePathKey(item.filePath)) || (ids?.length && !ids.includes(item.source))
              ? item
              : { ...item, stale: true },
          ),
          runnerErrors: [
            ...(state.snapshot.runnerErrors ?? []).filter(unaffectedError),
            { runnerId: "project", kind: "io", message: error instanceof Error ? error.message : String(error) },
          ],
        });
      }
      throw error;
    }
  }

  async diagnoseSingleFile(
    root: string,
    file: string,
    authorization: RunnerExecutionAuthorization,
    signal?: AbortSignal,
  ) {
    const runFast = this.deps.runFastFile ?? runFastFileDiagnostics;
    return runFast(root, file, this.deps.getCustomCommand(), authorization, signal);
  }

  private async inspect(
    root: string,
    filePath: string,
    auth: RunnerExecutionAuthorization,
    signal?: AbortSignal,
  ): Promise<InspectedFile> {
    const key = normalizePathKey(filePath);
    const blank: InspectedFile = { key, filePath, items: [], errors: [], runners: [], blocked: [] };
    try {
      if (!isPathInsideRoot(root, filePath)) throw new Error("File is outside the diagnostic workspace");
      const before = await revision(filePath);
      if (before === null) return { ...blank, removed: true };
      if (signal?.aborted) return blank;
      const result = await this.diagnoseSingleFile(root, filePath, auth, signal);
      if (signal?.aborted) return blank;
      if (!isPathInsideRoot(root, filePath) || before !== (await revision(filePath))) {
        return {
          ...blank,
          errors: [{ runnerId: "file", kind: "changed", message: "File changed while checking", filePath }],
        };
      }
      const items = finalizeDiagnostics(root, result.items).filter((item) => normalizePathKey(item.filePath) === key);
      return {
        ...blank,
        items,
        errors: result.runnerErrors?.map((error) => ({ ...error, filePath })) ?? [],
        runners: result.runnersUsed,
        blocked: result.blockedRunners,
      };
    } catch (error) {
      return {
        ...blank,
        errors: [
          { runnerId: "file", kind: "io", message: error instanceof Error ? error.message : String(error), filePath },
        ],
      };
    }
  }

  private async checkFiles(state: WorkspaceChecks, paths: readonly string[]): Promise<DiagnosticItem[]> {
    const files = new Map<string, string>();
    for (const path of paths) {
      const file = resolve(state.root, path);
      files.set(normalizePathKey(file), file);
    }
    if (!files.size) return [];
    const token = Symbol();
    const coverage = state.files.size ? state.snapshot.coverage : undefined;
    for (const key of files.keys()) {
      state.processes.get(key)?.abort();
      state.files.set(key, token);
      state.projectRun?.add(key);
    }
    this.publish(state, {
      coverage: {
        total: (coverage?.checked ?? 0) + (coverage?.skipped ?? 0) + state.files.size,
        checked: coverage?.checked ?? 0,
        skipped: coverage?.skipped ?? 0,
        pending: state.files.size,
      },
    });
    const auth = this.auth(state);
    const targets = Array.from(files);
    const collected: DiagnosticItem[] = [];
    for (let offset = 0; offset < targets.length; offset += 6) {
      if (!this.current(state)) return [];
      const finished = await Promise.all(
        targets.slice(offset, offset + 6).map(([key, file]) =>
          this.schedule(async () => {
            if (!this.current(state) || state.files.get(key) !== token) return null;
            const process = new AbortController();
            state.processes.set(key, process);
            try {
              return await this.inspect(
                state.root,
                file,
                auth,
                AbortSignal.any([state.controller.signal, process.signal]),
              );
            } finally {
              if (state.processes.get(key) === process) state.processes.delete(key);
            }
          }),
        ),
      );
      if (!this.current(state)) return [];
      const batch = new Map<string, InspectedFile>();
      for (const file of finished) {
        if (!file || state.files.get(file.key) !== token) continue;
        batch.set(file.key, file);
        state.files.delete(file.key);
      }
      if (!batch.size) continue;
      // Merge against the latest snapshot, not the snapshot captured before spawning the checkers.
      const prior = state.snapshot;
      const kept: DiagnosticItem[] = [];
      const fresh: DiagnosticItem[] = [];
      for (const item of prior.items) {
        const file = batch.get(normalizePathKey(item.filePath));
        if (!file) kept.push(item);
        else if (
          !file.removed &&
          (!file.runners.includes(item.source) || file.errors.some((err) => err.runnerId === item.source))
        )
          kept.push({ ...item, stale: true });
      }
      const errors = (prior.runnerErrors ?? []).filter((e) => !e.filePath || !batch.has(normalizePathKey(e.filePath)));
      const used = new Set(prior.runnersUsed);
      const blocked = new Set(prior.blockedProjectRunners);
      let checked = prior.coverage?.checked ?? 0,
        skipped = prior.coverage?.skipped ?? 0;
      for (const file of batch.values()) {
        for (const id of file.runners) used.add(id);
        for (const id of file.blocked) blocked.add(id);
        if (file.removed || (file.runners.length > 0 && !file.errors.length)) checked++;
        else skipped++;
        errors.push(...file.errors);
        fresh.push(...file.items);
        collected.push(...file.items);
      }
      this.publish(state, {
        updatedAt: checked > 0 || errors.length ? Date.now() : prior.updatedAt,
        items: finalizeDiagnostics(state.root, [...fresh, ...kept]),
        runnersUsed: Array.from(used),
        blockedProjectRunners: Array.from(blocked),
        runnerErrors: errors,
        coverage: { total: checked + skipped + state.files.size, checked, skipped, pending: state.files.size },
      });
    }
    return collected;
  }

  async enrichAfterEdit(
    cwd: string,
    modifiedPaths: readonly string[],
    result: ToolResult,
    explicitProjectId?: ProjectId | null,
    workspaceRoot?: string,
  ): Promise<ToolResult> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit() || result.isError || !modifiedPaths.length)
      return result;
    const projectId = explicitProjectId === undefined ? this.findProjectIdByPath(cwd) : explicitProjectId;
    const files = modifiedPaths.map((path) => resolve(cwd, path));
    let diagnostics: DiagnosticItem[] = [];
    if (projectId) {
      const state = this.scope(projectId, workspaceRoot);
      diagnostics = await this.checkFiles(state, files);
    } else {
      for (const file of files) {
        const inspected = await this.schedule(() =>
          this.inspect(workspaceRoot ?? cwd, file, { allowProjectBinaries: false, allowProjectCode: false }),
        );
        diagnostics.push(...inspected.items);
      }
    }
    const notable = diagnostics.filter((item) => item.severity === "error" || item.severity === "warning");
    if (!notable.length) return result;
    const summaryText = formatDiagnosticsForModel(notable);
    const content = [...result.content];
    const idx = content.findLastIndex((part) => part.type === "text");
    const part = content[idx];
    if (part?.type === "text") content[idx] = { type: "text", text: part.text + summaryText };
    else content.push({ type: "text", text: summaryText.trimStart() });
    return { ...result, content, details: { ...result.details, diagnostics: toJsonDiagnostics(notable) } };
  }

  dropProject(projectId: ProjectId): void {
    for (const [key, state] of this.workspaces)
      if (state.projectId === projectId) {
        state.controller.abort();
        this.workspaces.delete(key);
      }
    const next = { ...this.readTrustedProjects() };
    let changed = false;
    for (const key of Object.keys(next)) {
      if (key !== projectId && !key.startsWith(`${projectId}:`)) continue;
      delete next[key];
      changed = true;
    }
    if (changed) this.writeTrustedProjects(next);
  }

  reset(): void {
    for (const state of this.workspaces.values()) state.controller.abort();
    this.workspaces.clear();
  }

  async refreshFile(projectId: ProjectId, file: string, rootOverride?: string): Promise<void> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit()) return;
    await this.checkFiles(this.scope(projectId, rootOverride), [file]);
  }

  async refreshFilesInDir(cwd: string, paths: readonly string[], explicitProjectId?: ProjectId): Promise<void> {
    if (!this.deps.isEnabled() || !this.deps.isAutoAfterEdit() || !paths.length) return;
    const projectId = explicitProjectId ?? this.findProjectIdByPath(cwd);
    if (!projectId) return;
    const root = explicitProjectId ? cwd : this.getProjectRoot(projectId);
    await this.checkFiles(
      this.scope(projectId, root),
      paths.map((file) => resolve(cwd, file)),
    );
  }
}
