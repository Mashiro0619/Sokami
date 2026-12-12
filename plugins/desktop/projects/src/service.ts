// ProjectsService: ctx.projects. The client model plus the one operation that belongs to the sidebar.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ProjectsModel, ProjectsState, ProjectsStatus } from "./model.ts";
import type { ProjectsClient } from "./types.ts";
import type { ProjectsViewStore } from "./view-store.ts";

/** `ctx.projects`. */
export class ProjectsService extends Service implements ProjectsClient {
  readonly listSource: Source<readonly Project[]>;
  readonly stateSource: Source<ProjectsState>;
  private readonly model: ProjectsModel;
  private readonly store: ProjectsViewStore;

  constructor(ctx: Context, model: ProjectsModel, store: ProjectsViewStore) {
    super(ctx, "projects");
    this.model = model;
    this.store = store;
    this.listSource = model.listSource;
    this.stateSource = model.stateSource;
  }

  get status(): ProjectsStatus {
    return this.model.stateSource.getSnapshot().status;
  }

  get error(): RpcError | null {
    return this.model.stateSource.getSnapshot().error;
  }

  get adding(): boolean {
    return this.model.stateSource.getSnapshot().adding;
  }

  list(): readonly Project[] {
    return this.model.list();
  }

  get(id: ProjectId): Project | undefined {
    return this.model.get(id);
  }

  reload(): Promise<void> {
    return this.model.reload();
  }

  add(path: string): Promise<{ project: Project; created: boolean }> {
    return this.model.add(path);
  }

  async pickAndAdd(): Promise<{ project: Project; created: boolean } | null> {
    const result = await this.model.pickAndAdd();
    if (result !== null) this.showInSidebar(result.project.id);
    return result;
  }

  rename(id: ProjectId, name: string): Promise<void> {
    return this.model.rename(id, name);
  }

  relocate(id: ProjectId, path: string): Promise<void> {
    return this.model.relocate(id, path);
  }

  remove(id: ProjectId): Promise<boolean> {
    return this.model.remove(id);
  }

  showInSidebar(id: ProjectId, options?: { focus?: boolean }): void {
    const actions = this.store.actions;
    actions.setCollapsed(id, false);
    actions.requestReveal(id, options?.focus ?? false);
  }
}
