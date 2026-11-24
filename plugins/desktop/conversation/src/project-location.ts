// Where a session's project stands in the title bar, and how a long path is cut.

import type { ProjectId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";

/** What the title bar shows before the session's title. */
export type ProjectLocation =
  | { readonly kind: "none" }
  /** A registered project. */
  | { readonly kind: "project"; readonly name: string; readonly path: string }
  /** The project was removed from Sokami: its last path, cut in the middle. */
  | { readonly kind: "removed"; readonly path: string; readonly head: string; readonly tail: string };

/** A path as two parts: everything up to the last segment, and the last segment with its separator. */
export function splitPath(path: string): { head: string; tail: string } {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  // A drive root or a single name has nothing to keep whole apart from itself.
  return cut <= 0 ? { head: "", tail: trimmed } : { head: trimmed.slice(0, cut), tail: trimmed.slice(cut) };
}

/**
 * The project location of a session. While the project list is loading, or does not have the project (yet),
 * nothing is shown: never the project's id.
 */
export function projectLocation(
  session: Pick<SessionSummary, "projectId" | "removedProject">,
  getProject: (id: ProjectId) => { name: string; path: string } | undefined,
): ProjectLocation {
  if (session.projectId !== null) {
    const project = getProject(session.projectId);
    return project === undefined ? { kind: "none" } : { kind: "project", name: project.name, path: project.path };
  }
  if (session.removedProject !== null) {
    const { path } = session.removedProject;
    return { kind: "removed", path, ...splitPath(path) };
  }
  return { kind: "none" };
}
