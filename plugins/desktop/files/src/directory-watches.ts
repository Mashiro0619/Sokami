import type { ProjectId, SessionId } from "@sokami/contracts";
import type { WorkspaceWatchResult } from "@sokami/host-workspace/protocol";
import { workspaceScopeKey } from "./types.ts";

interface Interest {
  readonly paths: readonly string[];
  readonly editor: boolean;
  readonly report: (missed: number, versions: WorkspaceWatchResult["versions"]) => void;
}

interface Group {
  readonly interests: Set<Interest>;
  accepted: Set<string>;
  readonly revoked: Set<string>;
  lastSent: string[];
  scheduled: boolean;
  generation: number;
}

// Lists and watch acknowledgements run concurrently. Whichever finishes second
// checks the pair. A correction is a new request and cannot replay the same acknowledgement.
export function createDirectoryReads() {
  type Read = { listed?: string | null; watched?: string | null };
  const reads = new Map<string, Read>();
  return {
    clear: () => reads.clear(),
    forget: (path: string) => reads.delete(path),
    start(path: string) {
      const read: Read = {};
      reads.set(path, read);
      return (version: string | null) => {
        if (reads.get(path) !== read) return "stale";
        read.listed = version;
        if (read.watched !== undefined && read.watched !== version) return "retry";
        return version === null ? "error" : "ready";
      };
    },
    pending: (path: string) => reads.get(path)?.listed === undefined,
    needsRefresh(path: string, version: string | null) {
      const read = reads.get(path);
      if (!read) return false;
      read.watched = version;
      return read.listed !== undefined && read.listed !== version;
    },
  };
}

export function createDirectoryWatches(
  sync: (
    projectId: ProjectId | null,
    sessionId: SessionId | undefined,
    paths: string[],
    previous: string[],
  ) => Promise<WorkspaceWatchResult>,
  warn: (error: unknown) => void,
) {
  const groups = new Map<string, Group>();
  function report(group: Group, versions: WorkspaceWatchResult["versions"] = {}) {
    for (const interest of group.interests) {
      interest.report(interest.paths.filter((path) => !group.accepted.has(path)).length, versions);
    }
  }
  function subscribe(projectId: ProjectId | null, sessionId: SessionId | undefined, interest: Interest) {
    const key = workspaceScopeKey(projectId, sessionId);
    const group: Group = groups.get(key) ?? {
      interests: new Set(),
      accepted: new Set(),
      revoked: new Set(),
      lastSent: [],
      scheduled: false,
      generation: 0,
    };
    groups.set(key, group);
    function schedule() {
      group.generation++;
      if (group.scheduled) return;
      group.scheduled = true;
      queueMicrotask(async () => {
        group.scheduled = false;
        if (groups.get(key) !== group) return;
        const generation = group.generation;
        const ordered = [...group.interests].sort((a, b) => Number(b.editor) - Number(a.editor));
        const wanted = new Set(ordered.flatMap((entry) => entry.paths));
        // The root and current editor parents outrank other expanded directories.
        const paths = [...wanted].sort((a, b) => Number(b === "") - Number(a === "")).slice(0, 64);
        const previous = group.lastSent;
        group.lastSent = paths;
        if (!paths.length) groups.delete(key);
        group.revoked.clear();
        let versions: WorkspaceWatchResult["versions"] = {};
        try {
          const reply = await sync(projectId, sessionId, paths, previous);
          if (groups.get(key) !== group || group.generation !== generation) return;
          group.accepted = new Set(reply.watched.filter((path) => !group.revoked.has(path)));
          versions = Object.fromEntries(Object.entries(reply.versions).filter(([path]) => group.accepted.has(path)));
        } catch (error) {
          if (groups.get(key) !== group || group.generation !== generation) return;
          group.accepted.clear();
          warn(error);
        }
        report(group, versions);
      });
    }
    group.interests.add(interest);
    schedule();
    return () => {
      if (group.interests.delete(interest)) schedule();
    };
  }

  return {
    subscribe,
    failed(projectId: ProjectId | null, sessionId: SessionId | undefined, path: string) {
      const group = groups.get(workspaceScopeKey(projectId, sessionId));
      if (!group) return;
      if (group.lastSent.includes(path)) group.revoked.add(path);
      if (group.accepted.delete(path)) report(group);
    },
    disconnect() {
      groups.clear();
    },
  };
}
