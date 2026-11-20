// The Host plugin's contract with the GUI: the project type, the five methods, two notifications. Types and constants only.

import type { ProjectId } from "@sokami/contracts";

/** A registered project: a local folder as Sokami knows it. */
export interface Project {
  id: ProjectId;
  /** The display name. */
  name: string;
  /** An absolute path, normalized but not resolved through links. */
  path: string;
  /** The result of the most recent check of the folder. Not saved. */
  folderStatus: "available" | "missing";
  createdAt: number;
  /** When it was last renamed or relocated. */
  updatedAt: number;
}

declare module "@sokami/contracts" {
  interface Methods {
    "project/list": { params: Record<string, never>; result: { projects: Project[] } };
    "project/add": { params: { path: string }; result: { project: Project; created: boolean } };
    "project/rename": { params: { projectId: ProjectId; name: string }; result: { project: Project } };
    "project/relocate": { params: { projectId: ProjectId; path: string }; result: { project: Project } };
    "project/remove": { params: { projectId: ProjectId }; result: Record<string, never> };
  }
  interface Notifications {
    /** A project was added or changed: insert or replace by `project.id`. */
    "project/updated": { project: Project };
    "project/removed": { projectId: ProjectId };
  }
}

/** `code` values of the `SokamiError` thrown by the service and returned by `project/*`. */
export const ProjectErrorCode = {
  notFound: "project.not_found",
  pathInvalid: "project.path_invalid",
  pathNotFound: "project.path_not_found",
  pathNotDirectory: "project.path_not_directory",
  pathInaccessible: "project.path_inaccessible",
  pathInUse: "project.path_in_use",
} as const;
export type ProjectErrorCode = (typeof ProjectErrorCode)[keyof typeof ProjectErrorCode];

/** Limits the GUI aligns its inputs with. */
export const ProjectLimits = { nameMaxLength: 100 } as const;
export type ProjectLimits = typeof ProjectLimits;
