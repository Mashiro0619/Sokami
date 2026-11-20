// From a failed project operation to the words the interface shows for it.

import type { ProjectId } from "@sokami/contracts";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import type { RowErrorState } from "./view-store.ts";

/** The Host's error codes. A plain map: the Host plugin's constants cannot be imported as values. */
const CODE = {
  notFound: "project.not_found",
  pathInvalid: "project.path_invalid",
  pathNotFound: "project.path_not_found",
  pathNotDirectory: "project.path_not_directory",
  pathInaccessible: "project.path_inaccessible",
  pathInUse: "project.path_in_use",
} as const satisfies Record<string, ProjectErrorCode>;

/**
 * How an operation ended for the interface: `null` is success, `"disconnected"` means the connection ended
 * while it ran (the banner says so; nothing is shown here), anything else is the error to show.
 */
export type Outcome = RowErrorState | "disconnected" | null;

/** The raw text of an error, for "details": the code when there is one, and the message. */
export function errorText(error: unknown): string {
  const code = businessCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code === undefined ? message : `${code}: ${message}`;
}

/** Whether the request failed because the connection to the Host ended. */
export function isDisconnected(error: unknown): boolean {
  return businessCode(error) === CONNECTION_CLOSED;
}

/** The words for a failed `project/add`. */
export function addError(error: unknown): RowErrorState {
  switch (businessCode(error)) {
    case CODE.pathNotFound:
    case CODE.pathNotDirectory:
      return { message: "projects.add.notFound", details: null };
    case CODE.pathInaccessible:
      return { message: "projects.add.inaccessible", details: errorText(error) };
    default:
      return { message: "projects.add.failed", details: errorText(error) };
  }
}

/** The words for a failed `project/rename`. */
export function renameError(error: unknown): RowErrorState {
  if (businessCode(error) === CODE.notFound) return { message: "projects.error.notFound", details: null };
  return { message: "projects.rename.failed", details: errorText(error) };
}

function detailProjectId(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("data" in error)) return undefined;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("details" in data)) return undefined;
  const details = data.details;
  if (typeof details !== "object" || details === null || !("projectId" in details)) return undefined;
  return typeof details.projectId === "string" ? details.projectId : undefined;
}

/** The words for a failed `project/relocate`. `nameOf` looks the occupying project up in the mirror. */
export function relocateError(error: unknown, nameOf: (id: ProjectId) => string | undefined): RowErrorState {
  switch (businessCode(error)) {
    case CODE.pathInUse: {
      const owner = detailProjectId(error);
      // The id comes from the Host's own register; the mirror may just not have it yet.
      const name = owner === undefined ? undefined : nameOf(owner as ProjectId);
      return name === undefined
        ? { message: "projects.relocate.inUseUnknown", details: null }
        : { message: "projects.relocate.inUse", params: { name }, details: null };
    }
    case CODE.pathNotFound:
    case CODE.pathNotDirectory:
    case CODE.pathInaccessible:
    case CODE.pathInvalid:
      return { message: "projects.relocate.pathFailed", details: errorText(error) };
    case CODE.notFound:
      return { message: "projects.error.notFound", details: null };
    default:
      return { message: "projects.relocate.failed", details: errorText(error) };
  }
}

/** The words for a failed `project/remove`. `project.not_found` is not a failure: it is already gone. */
export function removeError(error: unknown): RowErrorState | null {
  if (businessCode(error) === CODE.notFound) return null;
  return { message: "projects.remove.failed", details: errorText(error) };
}
