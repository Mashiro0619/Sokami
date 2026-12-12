// Public service contract and diagnostic/quote types of `@sokami/desktop-files`.

import { isId, type ProjectId, type SessionId, type WorktreeId } from "@sokami/contracts";
import type { ComposerQuote } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import { quoteCodeFence } from "@sokami/ui-desktop/lib/code-fence";

export type FileDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface FileDiagnosticItem {
  readonly filePath: string;
  readonly relPath?: string;
  readonly line: number;
  readonly col?: number;
  readonly endLine?: number;
  readonly endCol?: number;
  readonly severity: FileDiagnosticSeverity;
  readonly message: string;
  readonly source?: string;
  readonly code?: string;
}

export interface OpenWorkspaceFileOptions {
  readonly line?: number;
  readonly col?: number;
  readonly reveal?: boolean;
  /** Optional explicit session scope for Git worktrees, split panes, or standalone (`projectId: null`) sessions. */
  readonly sessionId?: SessionId;
}

/** `ctx.files`: cross-plugin service for opening project or session-scoped files in the light editor and pushing diagnostic markers. */
export interface FilesService {
  openFile(projectId: ProjectId | null, relPath: string, options?: OpenWorkspaceFileOptions): void;
  /** Replaces diagnostic markers for a project (used by `desktop-diagnostics` for tree badges and CM6 squiggles). */
  setProjectDiagnostics(projectId: ProjectId, items: readonly FileDiagnosticItem[]): void;
  clearProjectDiagnostics(projectId: ProjectId): void;
}

export function workspaceScopeKey(projectId: ProjectId | null, sessionId?: SessionId | null): string {
  return sessionId !== undefined && sessionId !== null ? `ses:${sessionId}` : (projectId ?? "global");
}

export function editorWorktree(projectId: ProjectId | null, scopeId: string) {
  if (!projectId || !scopeId.startsWith(`${projectId}:`)) return undefined;
  const id = scopeId.slice(projectId.length + 1);
  return isId("wkt", id) ? id : undefined;
}

export function editorTabKey(
  projectId: ProjectId | null,
  relPath: string,
  sessionId?: SessionId | null,
  worktreeId?: WorktreeId,
): string {
  const scope = worktreeId && projectId ? `${projectId}:${worktreeId}` : workspaceScopeKey(projectId, sessionId);
  return `${scope}\0${relPath.replaceAll("\\", "/")}`;
}

/** Formats a code selection from the editor into a `ComposerQuote` chip. */
export function buildCodeSelectionQuote(input: {
  readonly id: string;
  readonly absPath: string;
  readonly relPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly code: string;
  readonly lang?: string;
  readonly t: Translate;
}): ComposerQuote {
  const location =
    input.startLine === input.endLine
      ? `${input.relPath}:${input.startLine}`
      : `${input.relPath}:${input.startLine}-${input.endLine}`;
  const trimmed = input.code.replace(/\r\n/g, "\n");
  const preview =
    trimmed
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? "";
  const fence = quoteCodeFence(trimmed);
  const langTag = input.lang ?? "";
  const markdown = `> ${input.t("files.editor.quoteTitle", { location })}\n${fence}${langTag}\n${trimmed}\n${fence}`;

  return {
    id: input.id,
    kind: "code",
    label: location,
    ...(preview !== "" ? { detail: preview.slice(0, 60) } : {}),
    markdown,
    filePath: input.absPath,
    startLine: input.startLine,
    endLine: input.endLine,
  };
}
