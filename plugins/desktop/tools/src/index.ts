// Desktop plugin `tools`: renders `toolCall` items in the conversation transcript with compact summaries,
// unified diffs, streaming shell output, live background job status sync/kill controls, and offloaded output loading.

import type { Context } from "@deepseek-ai/cordis";
import type { ItemId, SessionId } from "@sokami/contracts";
// Type only: brings in `commands`, `composer`, `files`, `projects`, `sessions`, `conversation.item`, `composer.notice`, `resource/readText`, `shell/*`.
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-conversation";
import type { FilesService } from "@sokami/desktop-files";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/host-resources/protocol";
import type { SessionTodoItem } from "@sokami/host-sessions/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { TodoDock, type TodoDockInjected } from "./components/todo-dock.tsx";
import { ToolCallCard, type ToolItemInjected } from "./components/tool-call-card.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { extractTodoSnapshot } from "./todos.ts";

export { parseStackTrace, resolveWorkspaceRelPath, stripAnsi } from "./stack-trace.ts";
export { extractToolText, summarizeToolCall } from "./summary.ts";
export { mightContainTestResults, parseTestResults } from "./test-results.ts";
export { diffTodoLists, extractTodoSnapshot, summarizeTodoSnapshot } from "./todos.ts";

export const name = "tools";
export const inject = ["host", "slots", "i18n", "commands", "sessions"];

export const Config = z.strictObject({});

/** Registers the Chinese dictionary, background job mirror, and `conversation.item` renderer for `toolCall`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const jobsStore = createStore<Readonly<Record<string, BackgroundJobInfo>>>({});
  let jobEventSeq = 0;
  let latestSyncId = 0;
  const liveOverrides = new Map<string, { seq: number; job: BackgroundJobInfo }>();
  const removedTombstones = new Map<string, number>();
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });

  // Optional editor/project bridge so `tools` still loads cleanly if `files` or `projects` is disabled.
  let filesService: FilesService | undefined;
  let hasProjectsPlugin = false;
  const projectsStore = createStore<Readonly<Record<string, string>>>({});
  const canOpenFileStore = createStore(false);
  ctx.plugin({
    name: "tools-files",
    inject: ["files"],
    apply(inner: Context) {
      filesService = inner.files;
      canOpenFileStore.set(true);
      inner.effect(() => () => {
        filesService = undefined;
        canOpenFileStore.set(false);
      });
    },
  });
  ctx.plugin({
    name: "tools-projects",
    inject: ["projects"],
    apply(inner: Context) {
      hasProjectsPlugin = true;
      const syncProjects = (): void => {
        const map: Record<string, string> = {};
        for (const project of inner.projects.list()) {
          map[project.id] = project.path;
        }
        projectsStore.set(map);
      };
      syncProjects();
      inner.effect(() => inner.projects.listSource.subscribe(syncProjects));
      inner.effect(() => () => {
        hasProjectsPlugin = false;
        projectsStore.set({});
      });
    },
  });

  const openSessionFile = (sessionId: SessionId, relPath: string, line: number, col?: number): void => {
    if (filesService === undefined) return;
    const summary = ctx.sessions.get(sessionId);
    const projectId = summary?.projectId ?? null;
    const hasWorktree = summary?.worktree !== null && summary?.worktree !== undefined;
    const useSessionScope = projectId === null || hasWorktree;
    if (projectId !== null && hasProjectsPlugin && !(projectId in projectsStore.getSnapshot())) {
      return;
    }
    filesService.openFile(projectId, relPath, {
      line,
      ...(col !== undefined ? { col } : {}),
      reveal: true,
      ...(useSessionScope ? { sessionId } : {}),
    });
  };

  const syncJobs = async (): Promise<void> => {
    const syncId = ++latestSyncId;
    const startedAtSeq = jobEventSeq;
    try {
      const res = await host.request("shell/listJobs", {});
      if (disposed || syncId !== latestSyncId) return;
      const map: Record<string, BackgroundJobInfo> = {};
      for (const job of res.jobs) {
        map[job.id] = job;
      }
      // Keep any live `shell/jobUpdated` push that arrived while `shell/listJobs` was in-flight,
      // and suppress any job removed while the snapshot RPC was in-flight.
      for (const [id, seq] of removedTombstones) {
        if (seq > startedAtSeq) delete map[id];
        else removedTombstones.delete(id);
      }
      for (const [id, entry] of liveOverrides) {
        if (entry.seq > startedAtSeq) map[id] = entry.job;
        else liveOverrides.delete(id);
      }
      jobsStore.set(map);
    } catch {
      // Retries on next reconnect.
    }
  };

  if (host.connection.getSnapshot().state === "connected") {
    void syncJobs();
  }
  host.onConnected(() => void syncJobs());
  host.onNotification("shell/jobUpdated", ({ job }) => {
    jobEventSeq += 1;
    removedTombstones.delete(job.id);
    liveOverrides.set(job.id, { seq: jobEventSeq, job });
    jobsStore.update((prev) => ({ ...prev, [job.id]: job }));
  });
  host.onNotification("shell/jobRemoved", ({ jobId }) => {
    jobEventSeq += 1;
    liveOverrides.delete(jobId);
    removedTombstones.set(jobId, jobEventSeq);
    jobsStore.update((prev) => {
      if (!(jobId in prev)) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
  });

  const getPreviousTodos = (sessionId: SessionId, itemId: ItemId): readonly SessionTodoItem[] | null => {
    const panes = ctx.sessions.panesSource.getSnapshot();
    const view =
      panes.primary.view?.sessionId === sessionId
        ? panes.primary.view
        : panes.secondary?.view?.sessionId === sessionId
          ? panes.secondary.view
          : panes.aside?.view?.sessionId === sessionId
            ? panes.aside.view
            : null;
    if (view === null) return null;
    let last: readonly SessionTodoItem[] | null = null;
    for (const turn of view.turns) {
      if (turn.superseded) continue;
      for (const id of turn.itemIds) {
        if (id === itemId) return last;
        const entry = ctx.sessions.getItem(sessionId, id);
        if (entry === undefined) continue;
        if (entry.type === "planProposal" && entry.status === "approved_clear") {
          last = null;
          continue;
        }
        if (
          entry.type === "toolCall" &&
          entry.toolName === "todo_write" &&
          entry.status === "completed" &&
          entry.isError !== true
        ) {
          const snap = extractTodoSnapshot(entry);
          if (snap !== null) last = snap.todos.length === 0 ? null : snap.todos;
        }
      }
    }
    return last;
  };

  ctx.slots.register(
    {
      name: "composer.notice",
      id: "tools-todo-dock",
      order: 30,
      inject: (): TodoDockInjected => ({
        sources: { panes: ctx.sessions.panesSource },
      }),
    },
    TodoDock,
  );

  ctx.slots.register(
    {
      name: "conversation.item",
      key: "toolCall",
      inject: (): ToolItemInjected => ({
        sources: {
          connection: host.connection,
          jobs: jobsStore,
          sessions: ctx.sessions.listSource,
          projectPaths: projectsStore,
          canOpenFile: canOpenFileStore,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onOpenFile: openSessionFile,
        getPreviousTodos,
        onKillJob: async (jobId) => {
          const res = await host.request("shell/killJob", { jobId });
          return res.killed;
        },
        onReadJobOutput: async (jobId) => {
          const res = await host.request("shell/readJobOutput", { jobId });
          return res.output;
        },
        onPromoteCall: async (callId, sessionId) => {
          const res = await host.request("shell/promoteCall", {
            callId,
            ...(sessionId === undefined ? {} : { sessionId }),
          });
          return res.promoted;
        },
        onKillCall: async (callId, sessionId) => {
          const res = await host.request("shell/killCall", {
            callId,
            ...(sessionId === undefined ? {} : { sessionId }),
          });
          return res.killed;
        },
        onReadResourceText: async (resourceId) => {
          const res = await host.request("resource/readText", { resourceId, maxBytes: 512 * 1024 });
          return { text: res.text, truncated: res.truncated };
        },
        onOpenSession: (sessionId) => {
          void ctx.commands.run("sessions.open", { sessionId });
        },
        onCopy: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
            return true;
          } catch {
            return false;
          }
        },
      }),
    },
    ToolCallCard,
  );
}
