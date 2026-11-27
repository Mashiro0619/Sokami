// FilesService: Cordis service exposing `ctx.files` for opening project files and setting diagnostic markers.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
import type { FileDiagnosticItem, FilesService as FilesServiceContract, OpenWorkspaceFileOptions } from "./types.ts";

export interface FilesServiceDeps {
  openFile(projectId: ProjectId, relPath: string, options?: OpenWorkspaceFileOptions): void;
  openTree(projectId?: ProjectId, focusSearch?: boolean): void;
  setProjectDiagnostics(projectId: ProjectId, items: readonly FileDiagnosticItem[]): void;
  clearProjectDiagnostics(projectId: ProjectId): void;
}

/** `ctx.files`. */
export class FilesService extends Service implements FilesServiceContract {
  private readonly deps: FilesServiceDeps;

  constructor(ctx: Context, deps: FilesServiceDeps) {
    super(ctx, "files");
    this.deps = deps;
  }

  openFile(projectId: ProjectId, relPath: string, options?: OpenWorkspaceFileOptions): void {
    this.deps.openFile(projectId, relPath, options);
  }

  openTree(projectId?: ProjectId, focusSearch?: boolean): void {
    this.deps.openTree(projectId, focusSearch);
  }

  setProjectDiagnostics(projectId: ProjectId, items: readonly FileDiagnosticItem[]): void {
    this.deps.setProjectDiagnostics(projectId, items);
  }

  clearProjectDiagnostics(projectId: ProjectId): void {
    this.deps.clearProjectDiagnostics(projectId);
  }
}
