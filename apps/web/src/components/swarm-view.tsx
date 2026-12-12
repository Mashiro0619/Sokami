import type { SwarmId, SwarmTaskId } from "@sokami/contracts";
import type { SwarmMemberState, SwarmSnapshot, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import { Loader2, Send, Users } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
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
  readonly onPostMessage: (swarmId: SwarmId, body: string) => Promise<void>;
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

// Matches standalone `@name` tokens only at start or after whitespace/punctuation (never inside `alice@all.com`).
const MENTION_TOKEN_RE = /(^|[\s([{"'，。！？；：])(@[a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_.-])/gi;

function renderMentionBody(body: string, activeMentions: ReadonlySet<string>): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let keySeq = 0;
  for (const match of body.matchAll(MENTION_TOKEN_RE)) {
    const start = match.index ?? 0;
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const mentionStart = start + prefix.length;
    if (mentionStart > cursor) {
      nodes.push(<span key={keySeq++}>{body.slice(cursor, mentionStart)}</span>);
    }
    if (activeMentions.has(token.slice(1).toLowerCase())) {
      nodes.push(
        <span key={keySeq++} className="rounded bg-accent-muted px-1 font-mono text-[11px] font-medium text-fg">
          {token}
        </span>,
      );
    } else {
      nodes.push(<span key={keySeq++}>{token}</span>);
    }
    cursor = mentionStart + token.length;
  }
  if (cursor < body.length) {
    nodes.push(<span key={keySeq++}>{body.slice(cursor)}</span>);
  }
  return nodes;
}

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
  onUpdateTask,
}: SwarmViewProps) {
  const [draft, setDraft] = useState("");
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
  const activeNames = new Set([
    "all",
    ...snapshot.members.filter((m) => m.state !== "killed").map((m) => m.name.toLowerCase()),
  ]);

  const insertMention = (name: string): void => {
    setDraft((prev) => `${prev}${prev.length > 0 && !prev.endsWith(" ") ? " " : ""}@${name} `);
  };

  const send = async (): Promise<void> => {
    const raw = draft;
    const body = raw.trim();
    if (body.length === 0 || sendingRef.current || closed || !connected) return;
    sendingRef.current = true;
    setBusy(true);
    try {
      await onPostMessage(snapshot.team.id, body);
      // Clear only if user hasn't started typing a newer message while posting.
      setDraft((cur) => (cur === raw ? "" : cur));
    } catch {
      // Parent displays error banner; keep draft so user can retry.
    } finally {
      sendingRef.current = false;
      setBusy(false);
    }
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
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 overflow-y-auto px-3 py-4 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-fg">{snapshot.team.title}</h2>
          {closed ? (
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
              {t("swarm.statusClosed")}
            </span>
          ) : null}
        </div>

        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted">{t("swarm.members", { count: snapshot.members.length })}</h3>
          <div className="flex flex-wrap gap-1.5">
            {snapshot.members.map((m) => (
              <button
                key={m.name}
                type="button"
                disabled={closed || m.state === "killed"}
                onClick={() => insertMention(m.name)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
              >
                <span className={`size-1.5 rounded-full ${STATE_DOT[m.state]}`} />
                <span className="font-mono">@{m.name}</span>
                <span className="text-[10px] text-muted">{t(STATE_KEY[m.state])}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted">{t("swarm.board")}</h3>
          {snapshot.messages.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface p-3 text-xs text-muted">{t("swarm.noMessages")}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {snapshot.messages.map((msg) => (
                <div key={msg.id} className="rounded-lg border border-border bg-surface px-3 py-2 text-xs">
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted">
                    <span className="font-mono font-medium text-fg">
                      {msg.senderKind === "user" ? t("swarm.you") : msg.senderName}
                    </span>
                    <span>#{msg.seq}</span>
                  </div>
                  <div className="break-words whitespace-pre-wrap leading-relaxed text-fg">
                    {renderMentionBody(msg.body, activeNames)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-2">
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
      </div>

      {!closed ? (
        <div className="sw-safe-bottom border-t border-border bg-surface px-3 pt-3">
          <div className="mx-auto flex max-w-4xl items-end gap-2">
            <textarea
              rows={2}
              aria-label={t("swarm.postLabel")}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t("swarm.postPlaceholder")}
              className="flex-1 resize-none rounded-lg border border-border bg-bg px-3 py-2 text-xs text-fg outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={busy || !connected || draft.trim().length === 0}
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
