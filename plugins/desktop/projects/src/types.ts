// The public types of the desktop plugin `projects`: the client other desktop plugins use as ctx.projects.

import type { ProjectId } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ProjectsState, ProjectsStatus } from "./model.ts";

/** `ctx.projects`: the mirror of the Host's project list and the operations on it. Write methods reject with an `RpcError`. */
export interface ProjectsClient {
  readonly status: ProjectsStatus;
  /** The error of the failed read; only while `status` is `error`. */
  readonly error: RpcError | null;
  /** `pickAndAdd()` is under way. */
  readonly adding: boolean;
  /** The registered projects, oldest first. */
  list(): readonly Project[];
  /** `undefined` for a project that is not registered (any more). */
  get(id: ProjectId): Project | undefined;
  readonly listSource: Source<readonly Project[]>;
  readonly stateSource: Source<ProjectsState>;
  /** Reads the list again. Never rejects. */
  reload(): Promise<void>;
  add(path: string): Promise<{ project: Project; created: boolean }>;
  /** Picks a folder, adds it and shows it in the sidebar; `null` when the user cancels. The focus stays with the caller. */
  pickAndAdd(): Promise<{ project: Project; created: boolean } | null>;
  rename(id: ProjectId, name: string): Promise<void>;
  relocate(id: ProjectId, path: string): Promise<void>;
  remove(id: ProjectId): Promise<boolean>;
  /** Expands the project in the sidebar and scrolls to it. Does not open a hidden sidebar. */
  showInSidebar(id: ProjectId, options?: { focus?: boolean }): void;
}
