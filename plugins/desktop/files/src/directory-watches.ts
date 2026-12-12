import type { ProjectId, SessionId } from "@sokami/contracts";
import { workspaceScopeKey } from "./types.ts";

interface Interest {
  readonly paths: readonly string[];
  readonly editor: boolean;
  readonly report: (missed: number) => void;
}

interface Group {
  readonly interests: Set<Interest>;
  accepted: Set<string>;
  lastSent: string[];
  scheduled: boolean;
  generation: number;
}

export function createDirectoryWatches(
  sync: (
    projectId: ProjectId | null,
    sessionId: SessionId | undefined,
    paths: string[],
    previous: string[],
  ) => Promise<readonly string[]>,
  warn: (error: unknown) => void,
) {
  const groups = new Map<string, Group>();
  function report(group: Group) {
    for (const interest of group.interests) {
      interest.report(interest.paths.filter((path) => !group.accepted.has(path)).length);
    }
  }
  function subscribe(projectId: ProjectId | null, sessionId: SessionId | undefined, interest: Interest) {
    const key = workspaceScopeKey(projectId, sessionId);
    const group: Group = groups.get(key) ?? {
      interests: new Set(),
      accepted: new Set(),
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
        try {
          const watched = await sync(projectId, sessionId, paths, previous);
          if (groups.get(key) !== group || group.generation !== generation) return;
          group.accepted = new Set(watched);
        } catch (error) {
          if (groups.get(key) !== group || group.generation !== generation) return;
          group.accepted.clear();
          warn(error);
        }
        report(group);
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
      if (group?.accepted.delete(path)) report(group);
    },
    disconnect() {
      groups.clear();
    },
  };
}
