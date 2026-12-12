import type { SwarmId, SwarmTaskId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SwarmMemberState, SwarmSnapshot, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import { renderBodyWithMentions } from "@sokami/ui-desktop/composed/mention-text";
import { useBoardDraft, useMessageBoard } from "@sokami/ui-desktop/hooks/use-message-board";
import { type BoardDrafts, boardWorkspaces } from "@sokami/ui-desktop/lib/message-board";
import { Loader2, Send, Users } from "lucide-react";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import type { WebMessageKey } from "../i18n.ts";

interface SwarmViewProps {
  readonly snapshot: SwarmSnapshot | null;
  readonly loading?: boolean;
  readonly error?: boolean;
  readonly onRetry?: () => void;
  readonly isSubagent: boolean;
  readonly connected: boolean;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly onCreate: () => Promise<void>;
  readonly drafts: BoardDrafts;
  readonly sessions: readonly SessionSummary[];
  readonly projectPath: string | null;
  readonly onEarlier: (swarmId: SwarmId, beforeSeq: number) => Promise<void>;
  readonly onPostMessage: (swarmId: SwarmId, body: string, requestId: string) => Promise<boolean>;
  readonly onUpdateTask: (swarmId: SwarmId, taskId: SwarmTaskId, status: SwarmTaskStatus) => Promise<void>;
}

const STATE_DOT: Record<SwarmMemberState, string> = {
  working: "bg-ok animate-pulse",
  waiting: "bg-warn",
  stopped: "bg-muted",
  killed: "bg-danger",
};

const STATE_KEY: Record<SwarmMemberState, WebMessageKey> = {
  working: "swarm.state.working",
  waiting: "swarm.state.waiting",
  stopped: "swarm.state.stopped",
  killed: "swarm.state.killed",
};

const TASK_STATUSES: readonly SwarmTaskStatus[] = ["pending", "in_progress", "blocked", "done", "failed"];

const TASK_KEY: Record<SwarmTaskStatus, WebMessageKey> = {
  pending: "swarm.task.pending",
  in_progress: "swarm.task.in_progress",
  blocked: "swarm.task.blocked",
  done: "swarm.task.done",
  failed: "swarm.task.failed",
};

export function SwarmView({
  snapshot,
  loading = false,
  error = false,
  onRetry,
  isSubagent,
  connected,
  t,
  onCreate,
  onPostMessage,
  drafts,
  onEarlier,
  sessions,
  projectPath,
  onUpdateTask,
}: SwarmViewProps) {
  const id = snapshot?.team.id ?? null;
  const { text: draft, sending } = useBoardDraft(drafts, id);
  const [section, setSection] = useState<"board" | "tasks" | "members">("board");
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const board = useMessageBoard({ id, rows: snapshot?.messages ?? [], active: section === "board", viewport });
  const workspaces = useMemo(
    () =>
      snapshot && section === "members"
        ? boardWorkspaces(snapshot.members, sessions, snapshot.team.projectId, projectPath)
        : [],
    [section, snapshot, sessions, projectPath],
  );
  const [busy, setBusy] = useState(false);
  const [busyTasks, setBusyTasks] = useState<ReadonlySet<string>>(() => new Set());
  const sendingRef = useRef(false);
  const busyTasksRef = useRef<Set<string>>(new Set());

  if (snapshot === null) {
    if (loading) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <Loader2 className="size-6 animate-spin text-muted" aria-hidden="true" />
        </div>
      );
    }
    if (error) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-xs text-danger">
            {t("swarm.loadFailed")}
          </p>
          {onRetry !== undefined ? (
            <button
              type="button"
              disabled={!connected}
              onClick={onRetry}
              className="rounded-lg border border-border px-3 py-1.5 text-xs text-fg hover:bg-surface-2 disabled:opacity-40"
            >
              {t("chat.retry")}
            </button>
          ) : null}
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <Users className="size-8 text-muted" aria-hidden="true" />
        <p className="text-sm text-muted">{isSubagent ? t("swarm.subagentEmpty") : t("swarm.empty")}</p>
        {!isSubagent ? (
          <button
            type="button"
            disabled={busy || !connected}
            onClick={async () => {
              if (sendingRef.current) return;
              sendingRef.current = true;
              setBusy(true);
              try {
                await onCreate();
              } catch {
                // Parent reports error via banner.
              } finally {
                sendingRef.current = false;
                setBusy(false);
              }
            }}
            className="rounded-lg bg-accent px-4 py-2 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            {t("swarm.create")}
          </button>
        ) : null}
      </div>
    );
  }

  const closed = snapshot.team.status === "closed";
  const beforeSeq = snapshot.hasMoreMessages ? snapshot.messages[0]?.seq : undefined;
  const insertMention = (name: string): void => {
    drafts.edit(snapshot.team.id, `${draft}${draft.length > 0 && !/\s$/u.test(draft) ? " " : ""}@${name} `);
    setSection("board");
  };
  const send = async (): Promise<void> => {
    if (closed || !connected) return;
    const ok = await drafts.send(snapshot.team.id, (body, requestId) =>
      onPostMessage(snapshot.team.id, body, requestId),
    );
    if (ok) board.follow();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };

  const updateTask = async (taskId: SwarmTaskId, status: SwarmTaskStatus): Promise<void> => {
    if (busyTasksRef.current.has(taskId) || !connected) return;
    busyTasksRef.current.add(taskId);
    setBusyTasks(new Set(busyTasksRef.current));
    try {
      await onUpdateTask(snapshot.team.id, taskId, status);
    } catch {
      // Parent displays error banner.
    } finally {
      busyTasksRef.current.delete(taskId);
      setBusyTasks(new Set(busyTasksRef.current));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mx-auto flex min-h-0 w-full min-w-0 max-w-4xl flex-1 flex-col gap-2 px-3 py-2 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="min-w-0 truncate text-sm font-semibold text-fg">{snapshot.team.title}</h2>
          {closed ? (
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
              {t("swarm.statusClosed")}
            </span>
          ) : null}
        </div>

        <fieldset aria-label={snapshot.team.title} className="grid grid-cols-3 rounded-lg bg-surface-2 p-0.5 text-xs">
          {(["board", "members", "tasks"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={section === tab}
              className="rounded-md px-0.5 py-2 text-muted aria-pressed:bg-surface aria-pressed:text-fg"
              onClick={() => setSection(tab)}
            >
              {tab === "board"
                ? t("swarm.boardShort")
                : tab === "members"
                  ? t("swarm.members", { count: snapshot.members.length })
                  : t("swarm.tasks", { count: snapshot.tasks.length })}
            </button>
          ))}
        </fieldset>
        {section === "members" ? (
          <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            <h3 className="text-xs font-medium text-muted">{t("swarm.members", { count: snapshot.members.length })}</h3>
            <div className="flex flex-wrap gap-1.5">
              {snapshot.members.map((m) => (
                <button
                  key={m.name}
                  type="button"
                  disabled={sending || closed || m.state === "killed"}
                  onClick={() => insertMention(m.name)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                >
                  <span className={`size-1.5 rounded-full ${STATE_DOT[m.state]}`} />
                  <span className="font-mono">@{m.name}</span>
                  <span className="text-[10px] text-muted">{t(STATE_KEY[m.state])}</span>
                </button>
              ))}
            </div>
            {workspaces.length ? <h3 className="text-xs font-medium text-muted">{t("swarm.occupants")}</h3> : null}
            {workspaces.map((group) => (
              <div key={group.key} className="space-y-0.5 text-xs">
                <p className="break-words">
                  <span className="mr-2 font-medium">{group.branch ?? t(`swarm.workspace.${group.kind}`)}</span>
                  {group.names.map((name) => `@${name}`).join(" · ")}
                </p>
                {group.path ? <p className="break-all font-mono text-muted">{group.path}</p> : null}
              </div>
            ))}
          </section>
        ) : section === "board" ? (
          <section className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-muted">
              <h3 className="font-medium">{t("swarm.board")}</h3>
              {beforeSeq !== undefined ? (
                <button
                  type="button"
                  disabled={!connected || board.loading}
                  onClick={() => void board.earlier(() => onEarlier(snapshot.team.id, beforeSeq))}
                  className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1.5 text-fg hover:bg-surface-2 disabled:opacity-50"
                >
                  {board.loading ? <Loader2 className="size-3 animate-spin" /> : null}
                  {board.failed ? t("chat.retry") : t("swarm.earlier")} {snapshot.messages.length}/
                  {snapshot.stats.messageCount}
                </button>
              ) : null}
            </div>
            {snapshot.messages.length === 0 ? (
              <p className="rounded-lg border border-border bg-surface p-3 text-xs text-muted">
                {t("swarm.noMessages")}
              </p>
            ) : (
              <div ref={setViewport} className="min-h-0 flex-1 overflow-y-auto" style={{ overflowAnchor: "none" }}>
                <div className="relative w-full" style={{ height: board.total }}>
                  {board.virtual.getVirtualItems().map((row) => {
                    const msg = snapshot.messages[row.index];
                    if (!msg) return null;
                    return (
                      <div
                        key={msg.id}
                        data-index={row.index}
                        data-swarm-message={msg.seq}
                        ref={board.virtual.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${row.start}px)`,
                        }}
                        className="rounded-lg border border-border bg-surface px-3 py-2 text-xs"
                      >
                        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted">
                          <span className="font-mono font-medium text-fg">
                            {msg.senderKind === "user" ? t("swarm.you") : msg.senderName}
                          </span>
                          <span>#{msg.seq}</span>
                        </div>
                        <div className="break-words whitespace-pre-wrap leading-relaxed text-fg">
                          {renderBodyWithMentions(
                            msg.body,
                            msg.mentions,
                            "rounded bg-accent-muted px-1 font-mono text-[11px] font-medium text-fg",
                            "rounded bg-surface-2 px-0.5 font-mono text-xs text-fg",
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        ) : (
          <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            <h3 className="text-xs font-medium text-muted">{t("swarm.tasks", { count: snapshot.tasks.length })}</h3>
            {snapshot.tasks.length === 0 ? (
              <p className="rounded-lg border border-border bg-surface p-3 text-xs text-muted">{t("swarm.noTasks")}</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {snapshot.tasks.map((task) => (
                  <div
                    key={task.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-fg">{task.title}</div>
                      {task.assignee ? <div className="font-mono text-[11px] text-muted">@{task.assignee}</div> : null}
                    </div>
                    <select
                      aria-label={task.title}
                      disabled={closed || !connected || busyTasks.has(task.id)}
                      value={task.status}
                      onChange={(e) => void updateTask(task.id, e.target.value as SwarmTaskStatus)}
                      className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                    >
                      {TASK_STATUSES.map((st) => (
                        <option key={st} value={st}>
                          {t(TASK_KEY[st])}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {!closed && section === "board" ? (
        <div className="sw-safe-bottom border-t border-border bg-surface px-3 pt-3">
          <div className="mx-auto flex max-w-4xl items-end gap-2">
            <textarea
              rows={2}
              aria-label={t("swarm.postLabel")}
              value={draft}
              onChange={(e) => drafts.edit(snapshot.team.id, e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t("swarm.postPlaceholder")}
              className="min-w-0 flex-1 resize-none rounded-lg border border-border bg-bg px-3 py-2 text-xs text-fg outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={sending || !connected || draft.trim().length === 0}
              onClick={() => void send()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
            >
              <Send className="size-3.5" aria-hidden="true" />
              <span>{t("swarm.post")}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
