// Reads a summary row out as the `SessionSummary` every method and notification gives.

import type { ProjectId } from "@sokami/contracts";
import type { Project, RemovedProject } from "@sokami/host-projects";
import type { SummaryState } from "./fold-events.ts";
import type { SessionSummary } from "./protocol.ts";

/** `ctx.projects.get`. */
export type ProjectLookup = (id: ProjectId) => Project | RemovedProject | undefined;

/**
 * The summary as the protocol has it: the recorded project is resolved now. A removed project gives its ID and
 * its last name and path; a record that is gone, which only outside changes to the database cause, counts as
 * no project.
 */
export function readSummary(state: SummaryState, project: ProjectLookup): SessionSummary {
  const record = state.projectId === null ? undefined : project(state.projectId);
  const removed = record !== undefined && "removedAt" in record;
  return {
    id: state.sessionId,
    projectId: record === undefined || removed ? null : record.id,
    removedProject: removed ? { id: record.id, name: record.name, path: record.path } : null,
    title: state.title,
    modelId: state.modelId,
    protocol: state.protocol,
    reasoning: state.reasoning,
    createdAt: state.createdAt,
    lastActivityAt: state.lastActivityAt,
    lastTurn: state.lastTurn,
    ...(state.parentSessionId !== null ? { parentSessionId: state.parentSessionId } : {}),
    ...(state.kind === "subagent" ? { kind: "subagent" as const } : {}),
    ...(state.agentRole !== null ? { agentRole: state.agentRole } : {}),
    ...(state.delegationDepth > 0 ? { delegationDepth: state.delegationDepth } : {}),
    ...(state.worktree !== null ? { worktree: state.worktree } : {}),
    ...(state.archivedAt !== null ? { archivedAt: state.archivedAt } : {}),
    ...(state.pinned ? { pinned: true } : {}),
    ...(state.tags.length > 0 ? { tags: [...state.tags] } : {}),
    ...(state.executor !== null ? { executor: state.executor } : {}),
  };
}

/** The name and path of a project that is on the register; `null` for none, a removed one and an unknown one. */
export function registeredProject(id: ProjectId | null, project: ProjectLookup): { name: string; path: string } | null {
  const record = id === null ? undefined : project(id);
  return record === undefined || "removedAt" in record ? null : { name: record.name, path: record.path };
}
