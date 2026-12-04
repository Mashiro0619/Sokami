// The project registry: the table, the folder statuses in memory, and every operation on them.

import { isId, type JsonObject, newId, type ProjectId, SokamiError } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { checkFolder, defaultName, type FolderFs, normalizePath, type PathOptions } from "./paths.ts";
import { type Project, ProjectErrorCode, ProjectLimits } from "./protocol.ts";

/** A removed project as `get()` returns it. Not part of the protocol. */
export interface RemovedProject {
  id: ProjectId;
  /** The name it had when it was removed. */
  name: string;
  /** The path it had when it was removed. */
  path: string;
  createdAt: number;
  updatedAt: number;
  removedAt: number;
}

export interface RegistryOptions {
  storage: StorageService;
  fs: FolderFs;
  folderCheckTimeoutMs: number;
  platform: NodeJS.Platform;
  now(): number;
  /** Sends `project/updated` to every connection. */
  notifyUpdated(project: Project): void;
  /** Sends `project/removed` to every connection. */
  notifyRemoved(projectId: ProjectId): void;
  /** Dispatches the in-process event `projects/removed`; synchronous listeners have run when it returns. */
  emitRemoved(projectId: ProjectId): void;
  /** Dispatches the in-process event `projects/relocated` when a project's path changes. */
  emitRelocated?(projectId: ProjectId, previousPath: string, nextPath: string): void;
  warn(message: string, fields: JsonObject): void;
}

/** What `ctx.projects` and the `project/*` methods do. */
export interface ProjectRegistry {
  list(): Project[];
  get(id: ProjectId): Project | RemovedProject | undefined;
  add(input: { path: string }): Promise<{ project: Project; created: boolean }>;
  rename(id: ProjectId, name: string): Project;
  relocate(id: ProjectId, target: string): Promise<Project>;
  remove(id: ProjectId): void;
  refresh(): Promise<Project[]>;
  /** After this, results of checks still under way are dropped. */
  stop(): void;
}

interface Row {
  id: ProjectId;
  name: string;
  path: string;
  pathKey: string;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
}

const COLUMNS = "id, name, path, path_key, created_at, updated_at, removed_at";

// Rows come from the disk: checked once here, trusted afterwards.
function toRow(raw: Record<string, unknown>): Row {
  const { id, name, path, path_key, created_at, updated_at, removed_at } = raw;
  if (
    !isId("prj", id) ||
    typeof name !== "string" ||
    typeof path !== "string" ||
    typeof path_key !== "string" ||
    typeof created_at !== "number" ||
    typeof updated_at !== "number" ||
    (removed_at !== null && typeof removed_at !== "number")
  ) {
    throw new Error(`projects_project has a malformed row: ${String(id)}`);
  }
  return { id, name, path, pathKey: path_key, createdAt: created_at, updatedAt: updated_at, removedAt: removed_at };
}

function notFound(id: ProjectId): SokamiError {
  return new SokamiError(ProjectErrorCode.notFound, "the project does not exist or was removed", {
    details: { projectId: id },
  });
}

/** Compiles the statements and returns the registry. The migration has run. */
export function createRegistry(options: RegistryOptions): ProjectRegistry {
  const { storage, now, notifyUpdated, notifyRemoved, emitRemoved, warn } = options;
  const paths: PathOptions = {
    fs: options.fs,
    timeoutMs: options.folderCheckTimeoutMs,
    platform: options.platform,
  };
  const selectRegistered = storage.prepare(
    `SELECT ${COLUMNS} FROM projects_project WHERE removed_at IS NULL ORDER BY created_at, id`,
  );
  const selectById = storage.prepare(`SELECT ${COLUMNS} FROM projects_project WHERE id = ?`);
  const selectByKey = storage.prepare(
    `SELECT ${COLUMNS} FROM projects_project WHERE path_key = ? AND removed_at IS NULL`,
  );
  const insert = storage.prepare(
    "INSERT INTO projects_project (id, name, path, path_key, created_at, updated_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
  );
  const updateName = storage.prepare("UPDATE projects_project SET name = ?, updated_at = ? WHERE id = ?");
  const updatePath = storage.prepare("UPDATE projects_project SET path = ?, path_key = ?, updated_at = ? WHERE id = ?");
  const markRemoved = storage.prepare("UPDATE projects_project SET removed_at = ? WHERE id = ? AND removed_at IS NULL");

  /** The most recent check of each registered project. A project that was never checked counts as available. */
  const statuses = new Map<ProjectId, "available" | "missing">();
  let refreshing: Promise<Project[]> | undefined;
  let stopped = false;

  function toProject(row: Row): Project {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      folderStatus: statuses.get(row.id) ?? "available",
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function rowOf(id: ProjectId): Row | undefined {
    const raw = selectById.get(id);
    return raw === undefined ? undefined : toRow(raw);
  }

  function registeredRow(id: ProjectId): Row {
    const row = rowOf(id);
    if (row === undefined || row.removedAt !== null) throw notFound(id);
    return row;
  }

  function registeredByKey(key: string): Row | undefined {
    const raw = selectByKey.get(key);
    return raw === undefined ? undefined : toRow(raw);
  }

  function list(): Project[] {
    return selectRegistered.all().map((raw) => toProject(toRow(raw)));
  }

  async function runRefresh(): Promise<Project[]> {
    const before = selectRegistered.all().map(toRow);
    const checks = await Promise.all(before.map((row) => checkFolder(row.path, paths)));
    if (stopped) return [];
    before.forEach((checked, index) => {
      const check = checks[index];
      if (check === undefined) return;
      // Removed or pointed elsewhere while its folder was being checked: this result is about something else.
      const row = rowOf(checked.id);
      if (row === undefined || row.removedAt !== null || row.path !== checked.path) return;
      if (check.problem !== undefined) {
        warn("project folder check failed", { projectId: row.id, errno: check.problem });
      }
      const previous = statuses.get(row.id) ?? "available";
      statuses.set(row.id, check.status);
      if (previous !== check.status) notifyUpdated(toProject(row));
    });
    return list();
  }

  return {
    list,

    get(id) {
      const row = rowOf(id);
      if (row === undefined) return undefined;
      if (row.removedAt === null) return toProject(row);
      return {
        id: row.id,
        name: row.name,
        path: row.path,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        removedAt: row.removedAt,
      };
    },

    async add(input) {
      const normalized = await normalizePath(input.path, paths);
      if (stopped) throw new SokamiError("protocol.shutting_down", "projects registry stopped");
      // Look and write in one transaction: another `add` may have registered the folder while this one waited.
      const result = storage.transaction((): { row: Row; created: boolean } => {
        const existing = registeredByKey(normalized.key);
        if (existing !== undefined) return { row: existing, created: false };
        const time = now();
        const row: Row = {
          id: newId("prj", time),
          name: defaultName(normalized.path),
          path: normalized.path,
          pathKey: normalized.key,
          createdAt: time,
          updatedAt: time,
          removedAt: null,
        };
        insert.run(row.id, row.name, row.path, row.pathKey, row.createdAt, row.updatedAt);
        return { row, created: true };
      });
      const previousStatus = statuses.get(result.row.id);
      statuses.set(result.row.id, "available");
      const project = toProject(result.row);
      if (!result.created) {
        if (previousStatus === "missing") notifyUpdated(project);
        return { project, created: false };
      }
      notifyUpdated(project);
      return { project, created: true };
    },

    rename(id, name) {
      const trimmed = name.trim();
      if (trimmed.length < 1 || trimmed.length > ProjectLimits.nameMaxLength) {
        throw new Error(`a project name must be 1 to ${ProjectLimits.nameMaxLength} characters`);
      }
      const row = storage.transaction((): Row | undefined => {
        const current = registeredRow(id);
        if (current.name === trimmed) return undefined;
        const time = now();
        updateName.run(trimmed, time, id);
        return { ...current, name: trimmed, updatedAt: time };
      });
      if (row === undefined) return toProject(registeredRow(id));
      const project = toProject(row);
      notifyUpdated(project);
      return project;
    },

    async relocate(id, target) {
      // Fails before touching the file system when the project is already gone.
      registeredRow(id);
      const normalized = await normalizePath(target, paths);
      if (stopped) throw new SokamiError("protocol.shutting_down", "projects registry stopped");
      const relocated = storage.transaction((): { row: Row; previousPath: string } => {
        const current = registeredRow(id);
        const owner = registeredByKey(normalized.key);
        if (owner !== undefined && owner.id !== id) {
          throw new SokamiError(ProjectErrorCode.pathInUse, "the folder already belongs to another project", {
            details: { projectId: owner.id },
          });
        }
        const time = now();
        updatePath.run(normalized.path, normalized.key, time, id);
        return {
          row: { ...current, path: normalized.path, pathKey: normalized.key, updatedAt: time },
          previousPath: current.path,
        };
      });
      statuses.set(id, "available");
      const project = toProject(relocated.row);
      if (relocated.previousPath !== project.path) {
        options.emitRelocated?.(id, relocated.previousPath, project.path);
      }
      notifyUpdated(project);
      return project;
    },

    remove(id) {
      const changes = storage.transaction(() => markRemoved.run(now(), id).changes);
      if (Number(changes) === 0) throw notFound(id);
      statuses.delete(id);
      // Committed, then the event, then the notification: what the listeners notify reaches the GUI first.
      emitRemoved(id);
      notifyRemoved(id);
    },

    refresh() {
      refreshing ??= runRefresh().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    },

    stop() {
      stopped = true;
    },
  };
}
