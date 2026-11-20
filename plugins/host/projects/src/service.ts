// ProjectService: ctx.projects. The registry's operations as a service for other Host plugins.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
import type { Project } from "./protocol.ts";
import type { ProjectRegistry, RemovedProject } from "./registry.ts";

/** `ctx.projects`. Reads are synchronous; what touches the file system is asynchronous. Failures are `SokamiError`. */
export class ProjectService extends Service {
  private readonly registry: ProjectRegistry;

  constructor(ctx: Context, registry: ProjectRegistry) {
    super(ctx, "projects");
    this.registry = registry;
  }

  /** The registered projects, oldest first. Does not check the folders. */
  list(): Project[] {
    return this.registry.list();
  }

  /** A registered project, a removed one (it has `removedAt`), or `undefined` for an ID that never existed. */
  get(id: ProjectId): Project | RemovedProject | undefined {
    return this.registry.get(id);
  }

  /** Registers a folder. A folder that is already registered gives its project with `created: false`. */
  add(input: { path: string }): Promise<{ project: Project; created: boolean }> {
    return this.registry.add(input);
  }

  /** Changes the display name; the folder is not touched. `name` is 1 to 100 characters after trimming. */
  rename(id: ProjectId, name: string): Project {
    return this.registry.rename(id, name);
  }

  /** Points the project at another folder. */
  relocate(id: ProjectId, path: string): Promise<Project> {
    return this.registry.relocate(id, path);
  }

  /** Takes the project off the register. The row, the folder and the project's sessions stay. */
  remove(id: ProjectId): void {
    this.registry.remove(id);
  }

  /** Checks every registered project's folder and returns the registered projects. Concurrent calls share one round. */
  refresh(): Promise<Project[]> {
    return this.registry.refresh();
  }
}
