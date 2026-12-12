// The client model of projects: the interface's mirror of the Host's project list. No React, no Cordis.

import type { MethodName, ParamsOf, ProjectId, ResultOf } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import { businessCode, CONNECTION_CLOSED, type RpcError, toRpcError } from "@sokami/rpc";
import { createStore, type Source } from "@sokami/store";

/** A reload on window focus is skipped when the list was requested less than this long ago. */
export const FOCUS_RELOAD_MIN_INTERVAL_MS = 5000;

/** Whether the list has been read. `ready` is never left again. */
export type ProjectsStatus = "loading" | "ready" | "error";

export interface ProjectsState {
  readonly status: ProjectsStatus;
  /** The error of the failed read; only with `error`. */
  readonly error: RpcError | null;
  /** `pickAndAdd()` is under way. */
  readonly adding: boolean;
}

export interface ProjectsModelOptions {
  prepareRemoval?(id: ProjectId): Promise<boolean>;
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  connected(): boolean;
  /** Opens the folder dialog for adding a project; `null` when the user cancels. */
  pickFolder(): Promise<string | null>;
  /** A monotonic clock in milliseconds. */
  now(): number;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/** The model. It changes only when a response or a notification arrives: nothing is optimistic. */
export interface ProjectsModel {
  readonly listSource: Source<readonly Project[]>;
  readonly stateSource: Source<ProjectsState>;
  /** The registered projects, oldest first. */
  list(): readonly Project[];
  get(id: ProjectId): Project | undefined;
  /** Reads the list. Catches its own failure: the promise never rejects. */
  reload(): Promise<void>;
  /** Reads the list unless it was requested a moment ago or there is no connection. */
  reloadIfStale(): void;
  add(path: string): Promise<{ project: Project; created: boolean }>;
  /** Picks a folder and adds it; `null` when the user cancels. A second call while one runs shares its result. */
  pickAndAdd(): Promise<{ project: Project; created: boolean } | null>;
  rename(id: ProjectId, name: string): Promise<void>;
  relocate(id: ProjectId, path: string): Promise<void>;
  remove(id: ProjectId): Promise<boolean>;
  /** `project/updated`. */
  applyUpdated(project: Project): void;
  /** `project/removed`. */
  applyRemoved(id: ProjectId): void;
}

function sameProject(a: Project, b: Project): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.path === b.path &&
    a.folderStatus === b.folderStatus &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt
  );
}

function byCreation(a: Project, b: Project): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Creates an empty mirror in the `loading` state. */
export function createProjectsModel(options: ProjectsModelOptions): ProjectsModel {
  const { request, logWarn } = options;
  const list = createStore<readonly Project[]>([]);
  const state = createStore<ProjectsState>({ status: "loading", error: null, adding: false });
  /** Counts reads: only the result of the latest one is used. */
  let reads = 0;
  let lastRequestedAt: number | undefined;
  let picking: Promise<{ project: Project; created: boolean } | null> | undefined;

  const patch = (change: Partial<ProjectsState>): void => {
    state.update((current) => {
      const next = { ...current, ...change };
      return next.status === current.status && next.error === current.error && next.adding === current.adding
        ? current
        : next;
    });
  };

  /** Inserts or replaces by id. An unchanged project keeps its object and nothing is notified. */
  const upsert = (project: Project): void => {
    list.update((current) => {
      const index = current.findIndex((item) => item.id === project.id);
      if (index === -1) return [...current, project].sort(byCreation);
      const existing = current[index];
      if (existing !== undefined && sameProject(existing, project)) return current;
      const next = [...current];
      next[index] = project;
      return next.sort(byCreation);
    });
  };

  const drop = (id: ProjectId): void => {
    list.update((current) =>
      current.some((item) => item.id === id) ? current.filter((item) => item.id !== id) : current,
    );
  };

  const replaceAll = (projects: readonly Project[]): void => {
    list.update((current) => {
      const known = new Map(current.map((item) => [item.id, item]));
      const next = projects
        .map((project) => {
          const existing = known.get(project.id);
          return existing !== undefined && sameProject(existing, project) ? existing : project;
        })
        .sort(byCreation);
      const unchanged = next.length === current.length && next.every((item, index) => item === current[index]);
      return unchanged ? current : next;
    });
  };

  async function reload(): Promise<void> {
    reads += 1;
    const read = reads;
    lastRequestedAt = options.now();
    const ready = state.getSnapshot().status === "ready";
    if (!ready) patch({ status: "loading", error: null });
    let projects: Project[];
    try {
      ({ projects } = await request("project/list", {}));
    } catch (thrown) {
      // An earlier read that arrives late is dropped, failed or not.
      if (read !== reads) return;
      const error = toRpcError(thrown);
      const code = businessCode(error);
      // The connection ended: the next handshake reads again.
      if (code === CONNECTION_CLOSED) return;
      if (state.getSnapshot().status === "ready") {
        logWarn("project list reload failed", { code: code ?? error.message });
        return;
      }
      patch({ status: "error", error });
      return;
    }
    if (read !== reads) return;
    replaceAll(projects);
    patch({ status: "ready", error: null });
  }

  async function add(path: string): Promise<{ project: Project; created: boolean }> {
    const result = await request("project/add", { path });
    upsert(result.project);
    return result;
  }

  return {
    listSource: list,
    stateSource: state,
    list: () => list.getSnapshot(),
    get: (id) => list.getSnapshot().find((project) => project.id === id),
    reload,

    reloadIfStale() {
      if (!options.connected()) return;
      if (lastRequestedAt !== undefined && options.now() - lastRequestedAt < FOCUS_RELOAD_MIN_INTERVAL_MS) return;
      void reload();
    },

    add,

    pickAndAdd() {
      if (picking !== undefined) return picking;
      patch({ adding: true });
      const run = (async () => {
        const path = await options.pickFolder();
        return path === null ? null : add(path);
      })();
      picking = run;
      const done = (): void => {
        picking = undefined;
        patch({ adding: false });
      };
      run.then(done, done);
      return run;
    },

    async rename(id, name) {
      upsert((await request("project/rename", { projectId: id, name })).project);
    },

    async relocate(id, path) {
      upsert((await request("project/relocate", { projectId: id, path })).project);
    },

    async remove(id) {
      if (options.prepareRemoval && !(await options.prepareRemoval(id))) return false;
      await request("project/remove", { projectId: id });
      drop(id);
      return true;
    },

    applyUpdated: upsert,
    applyRemoved: drop,
  };
}
