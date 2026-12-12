// Workbench panel tab for `@sokami/desktop-swarm`: team header, shared board, roster, and task board.

import type { ModelId, ProjectId, SessionId, SwarmId, SwarmTaskId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {
  GitIntegrateStrategy,
  ManagedWorktreeInspectResult,
  ManagedWorktreeIntegrateResult,
} from "@sokami/host-git/protocol";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { SwarmMemberState, SwarmMessage, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { primaryEnter, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  GitBranch,
  ListTodo,
  MessageSquare,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Send,
  Square,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SwarmPanelSubTab, SwarmViewState } from "../store.ts";
import { AddMemberDialog, type AddMemberPayload, type ModelOption, WorktreeReviewDialog } from "./swarm-dialogs.tsx";

export interface SwarmPanelTabDeps {
  readonly viewSource: Source<SwarmViewState>;
  readonly connectionSource: Source<ConnectionState>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  readonly t: Translate;
  readonly onRefresh: () => Promise<void>;
  readonly onCreateTeam: (rootSessionId: SessionId, title?: string) => Promise<boolean>;
  readonly onSetTitle: (swarmId: SwarmId, title: string) => Promise<boolean>;
  readonly onAddMember: (swarmId: SwarmId, payload: AddMemberPayload) => Promise<void>;
  readonly onSetMemberModel: (swarmId: SwarmId, name: string, modelId: ModelId) => Promise<void>;
  readonly onStopMember: (swarmId: SwarmId, name: string) => Promise<void>;
  readonly onKillMember: (
    swarmId: SwarmId,
    name: string,
    opts: { cleanupWorktree: boolean; force: boolean },
  ) => Promise<void>;
  readonly onPostMessage: (swarmId: SwarmId, body: string) => Promise<boolean>;
  readonly onCreateTask: (
    swarmId: SwarmId,
    input: { title: string; description?: string; sliceTarget?: string; assignee?: string | null },
  ) => Promise<boolean>;
  readonly onUpdateTask: (
    swarmId: SwarmId,
    taskId: SwarmTaskId,
    patch: { status?: SwarmTaskStatus; assignee?: string | null },
  ) => Promise<void>;
  readonly onDeleteTask: (swarmId: SwarmId, taskId: SwarmTaskId) => Promise<void>;
  readonly onCloseTeam: (swarmId: SwarmId) => Promise<void>;
  readonly onOpenSession: (sessionId: SessionId) => void;
  readonly onInspectWorktree: (
    projectId: ProjectId,
    path: string,
    baseBranch?: string,
  ) => Promise<ManagedWorktreeInspectResult>;
  readonly onIntegrateWorktree: (
    projectId: ProjectId,
    path: string,
    targetBranch: string | undefined,
    strategy: GitIntegrateStrategy,
  ) => Promise<ManagedWorktreeIntegrateResult>;
  readonly onSetActiveTab: (tab: SwarmPanelSubTab) => void;
  readonly onSetMemberFilter: (filter: string) => void;
  readonly onSetTaskStatusFilter: (filter: SwarmTaskStatus | "all") => void;
}

const UNASSIGNED_VALUE = "__unassigned__";
const MENTION_TOKEN_RE = /(?<![a-zA-Z0-9._%+-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_/-])/gu;
const TASK_STATUSES: readonly SwarmTaskStatus[] = ["pending", "in_progress", "blocked", "done", "failed"];
const NEAR_BOTTOM_PX = 48;

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function renderPlainSegment(
  segment: string,
  baseOffset: number,
  activeMentions: ReadonlySet<string>,
  nodes: ReactNode[],
): void {
  let cursor = 0;
  for (const match of segment.matchAll(MENTION_TOKEN_RE)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const token = (match[1] ?? "").toLowerCase();
    if (start > cursor) {
      nodes.push(<span key={`t:${baseOffset + cursor}`}>{segment.slice(cursor, start)}</span>);
    }
    const isMention = activeMentions.has(token);
    const isGlobal = isMention && (token === "all" || token === "coordinator");
    if (isMention) {
      nodes.push(
        <span
          key={`m:${baseOffset + start}:${token}`}
          className={
            isGlobal
              ? "inline-flex items-center rounded bg-primary/15 px-1 font-mono text-xs font-medium text-primary"
              : "inline-flex items-center rounded bg-muted px-1 font-mono text-xs font-medium text-foreground"
          }
        >
          {raw}
        </span>,
      );
    } else {
      nodes.push(<span key={`p:${baseOffset + start}`}>{raw}</span>);
    }
    cursor = start + raw.length;
  }
  if (cursor < segment.length) {
    nodes.push(<span key={`t:${baseOffset + cursor}`}>{segment.slice(cursor)}</span>);
  }
}

/** Highlights genuine `@mentions` while keeping fenced code blocks, inline backtick spans, emails, and `@scope/pkg` intact. */
function renderBodyWithMentions(body: string, messageMentions: readonly string[]): ReactNode {
  const mentionSet = new Set(messageMentions.map((m) => m.toLowerCase()));
  const nodes: ReactNode[] = [];
  const lines = body.split(/\r?\n/u);
  let fenceChar = "";
  let fenceLen = 0;
  let offset = 0;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li] ?? "";
    const lineStart = offset;
    offset += line.length + 1;
    const suffix = li < lines.length - 1 ? "\n" : "";
    const trimmed = line.replace(/^ {0,3}/u, "");

    if (fenceLen > 0) {
      const closeMatch = fenceChar === "`" ? /^(`{3,})[ \t]*$/u.exec(trimmed) : /^(~{3,})[ \t]*$/u.exec(trimmed);
      if (closeMatch !== null && (closeMatch[1]?.length ?? 0) >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      nodes.push(
        <span key={`f:${lineStart}`} className="font-mono text-xs">
          {line}
          {suffix}
        </span>,
      );
      continue;
    }

    const openBacktick = /^(`{3,})[^`]*$/u.exec(trimmed);
    const openTilde = openBacktick === null ? /^(~{3,}).*$/u.exec(trimmed) : null;
    if (openBacktick !== null || openTilde !== null) {
      fenceChar = openBacktick !== null ? "`" : "~";
      fenceLen = (openBacktick?.[1] ?? openTilde?.[1] ?? "```").length;
      nodes.push(
        <span key={`fo:${lineStart}`} className="font-mono text-xs">
          {line}
          {suffix}
        </span>,
      );
      continue;
    }

    // Inline matching-count backtick spans preserved verbatim without mention highlighting.
    let i = 0;
    let plainStart = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
      const tickCount = runEnd - i;
      let closeIdx = -1;
      let j = runEnd;
      while (j < line.length) {
        if (line[j] !== "`") {
          j += 1;
          continue;
        }
        let cEnd = j;
        while (cEnd < line.length && line[cEnd] === "`") cEnd += 1;
        if (cEnd - j === tickCount) {
          closeIdx = cEnd;
          break;
        }
        j = cEnd;
      }
      if (closeIdx !== -1) {
        if (i > plainStart) {
          renderPlainSegment(line.slice(plainStart, i), lineStart + plainStart, mentionSet, nodes);
        }
        nodes.push(
          <code key={`c:${lineStart + i}`} className="rounded bg-muted px-0.5 font-mono text-xs">
            {line.slice(i, closeIdx)}
          </code>,
        );
        i = closeIdx;
        plainStart = closeIdx;
      } else {
        i = runEnd;
      }
    }
    if (plainStart < line.length) {
      renderPlainSegment(line.slice(plainStart), lineStart + plainStart, mentionSet, nodes);
    }
    if (suffix !== "") {
      nodes.push(<span key={`nl:${lineStart + line.length}`}>{"\n"}</span>);
    }
  }
  return nodes;
}

function memberStateLabel(t: Translate, state: SwarmMemberState): string {
  switch (state) {
    case "working":
      return t("swarm.roster.stateWorking");
    case "waiting":
      return t("swarm.roster.stateWaiting");
    case "stopped":
      return t("swarm.roster.stateStopped");
    case "killed":
      return t("swarm.roster.stateKilled");
  }
}

function memberStateVariant(state: SwarmMemberState): "default" | "secondary" | "outline" | "destructive" {
  switch (state) {
    case "working":
      return "default";
    case "waiting":
      return "secondary";
    case "stopped":
      return "outline";
    case "killed":
      return "destructive";
  }
}

function taskStatusLabel(t: Translate, status: SwarmTaskStatus): string {
  switch (status) {
    case "pending":
      return t("swarm.tasks.statusPending");
    case "in_progress":
      return t("swarm.tasks.statusInProgress");
    case "blocked":
      return t("swarm.tasks.statusBlocked");
    case "done":
      return t("swarm.tasks.statusDone");
    case "failed":
      return t("swarm.tasks.statusFailed");
  }
}

function senderRoleLabel(t: Translate, msg: SwarmMessage): string {
  if (msg.senderKind === "user") return t("swarm.board.senderUser");
  if (msg.senderKind === "system") return t("swarm.board.senderSystem");
  return msg.senderName === "coordinator" ? t("swarm.board.senderCoordinator") : t("swarm.board.senderWorker");
}

export function SwarmPanelTab({
  active,
  deps,
  useSource,
}: PanelTabComponentProps & { readonly deps: SwarmPanelTabDeps }) {
  const { t } = deps;
  const view = useSource(deps.viewSource);
  const connection = useSource(deps.connectionSource);
  const providers = useSource(deps.providersSource);
  const idPrefix = useId();

  const [newTeamTitle, setNewTeamTitle] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);

  const [editingTitleTeamId, setEditingTitleTeamId] = useState<SwarmId | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);

  const [draftMessage, setDraftMessage] = useState("");
  const [sendingMessage, setSendingMessage] = useState(false);

  // Bind every modal/confirm action to the explicit `swarmId` (and member name / task ID) active when opened!
  const [addTeamId, setAddTeamId] = useState<SwarmId | null>(null);
  const [closeTeamId, setCloseTeamId] = useState<SwarmId | null>(null);
  const [killTargetRef, setKillTargetRef] = useState<{ readonly swarmId: SwarmId; readonly name: string } | null>(null);
  const [killCleanupWt, setKillCleanupWt] = useState(true);
  const [killForceWt, setKillForceWt] = useState(false);
  const [worktreeTargetRef, setWorktreeTargetRef] = useState<{
    readonly swarmId: SwarmId;
    readonly name: string;
  } | null>(null);

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskSlice, setNewTaskSlice] = useState("");
  const [newTaskDesc, setNewTaskDesc] = useState("");
  const [newTaskAssignee, setNewTaskAssignee] = useState(UNASSIGNED_VALUE);
  const [creatingTask, setCreatingTask] = useState(false);
  const [deleteTaskRef, setDeleteTaskRef] = useState<{
    readonly swarmId: SwarmId;
    readonly taskId: SwarmTaskId;
  } | null>(null);

  const [busyMembers, setBusyMembers] = useState<ReadonlySet<string>>(() => new Set());
  const [busyTasks, setBusyTasks] = useState<ReadonlySet<SwarmTaskId>>(() => new Set());

  const [boardScrollHost, setBoardScrollHost] = useState<HTMLDivElement | null>(null);
  const shouldStickBottomRef = useRef(true);
  const lastScrolledTeamRef = useRef<SwarmId | null>(null);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const activeRootRef = useRef<SessionId | null>(view.rootSessionId);
  const activeTeamIdRef = useRef<SwarmId | null>(view.snapshot?.team.id ?? null);
  activeRootRef.current = view.rootSessionId;
  activeTeamIdRef.current = view.snapshot?.team.id ?? null;

  const modelOptions = useMemo<readonly ModelOption[]>(() => {
    const out: ModelOption[] = [];
    for (const provider of providers) {
      for (const model of provider.models) {
        out.push({
          id: model.id,
          label: providers.length > 1 ? `${provider.name} / ${model.name}` : model.name,
        });
      }
    }
    return out;
  }, [providers]);

  const snapshot = view.snapshot;
  const currentTeamId = snapshot?.team.id ?? null;
  const currentTeamClosed = snapshot?.team.status === "closed";

  // Reset ephemeral dialog / edit states whenever the active root session or Swarm team switches.
  useEffect(() => {
    void view.rootSessionId;
    void currentTeamId;
    setEditingTitleTeamId(null);
    setAddTeamId(null);
    setCloseTeamId(null);
    setKillTargetRef(null);
    setWorktreeTargetRef(null);
    setDeleteTaskRef(null);
    setNewTaskOpen(false);
    setNewTaskAssignee(UNASSIGNED_VALUE);
    setDraftMessage("");
    shouldStickBottomRef.current = true;
  }, [view.rootSessionId, currentTeamId]);

  // Automatically close mutating dialogs if the active team transitions to `closed`.
  useEffect(() => {
    if (!currentTeamClosed) return;
    setEditingTitleTeamId(null);
    setAddTeamId(null);
    setCloseTeamId(null);
    setKillTargetRef(null);
    setDeleteTaskRef(null);
    setNewTaskOpen(false);
  }, [currentTeamClosed]);

  // Track user scroll position on the message board so reading history is never yanked back to bottom.
  useEffect(() => {
    if (boardScrollHost === null) return;
    const viewport = boardScrollHost.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (viewport === null) return;
    const onScroll = (): void => {
      const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      shouldStickBottomRef.current = distance <= NEAR_BOTTOM_PX;
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [boardScrollHost]);

  const messages = snapshot?.messages ?? [];
  const effectiveMemberFilter =
    view.memberFilter === "all" || messages.some((m) => m.senderName === view.memberFilter) ? view.memberFilter : "all";
  const lastVisibleSeq = useMemo(() => {
    if (effectiveMemberFilter === "all") return messages[messages.length - 1]?.seq ?? 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg !== undefined && msg.senderName === effectiveMemberFilter) return msg.seq;
    }
    return 0;
  }, [messages, effectiveMemberFilter]);

  useEffect(() => {
    if (!active || view.activeTab !== "board" || currentTeamId === null || lastVisibleSeq === 0) return;
    const viewport = boardScrollHost?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (viewport === null || viewport === undefined) return;
    const teamChanged = lastScrolledTeamRef.current !== currentTeamId;
    if (teamChanged || shouldStickBottomRef.current) {
      viewport.scrollTop = viewport.scrollHeight;
      lastScrolledTeamRef.current = currentTeamId;
    }
  }, [active, boardScrollHost, view.activeTab, currentTeamId, lastVisibleSeq]);

  const liveKillMember =
    killTargetRef !== null && snapshot !== null && snapshot.team.id === killTargetRef.swarmId
      ? (snapshot.members.find((m) => m.name === killTargetRef.name && m.state !== "killed") ?? null)
      : null;

  const liveKillHasWt = liveKillMember?.worktreePath !== null;
  const liveKillName = liveKillMember?.name ?? null;
  useEffect(() => {
    if (liveKillName !== null) {
      setKillCleanupWt(liveKillHasWt);
      setKillForceWt(false);
    }
  }, [liveKillName, liveKillHasWt]);

  const connected = connection.state === "connected";

  const triggerCreateTeam = async (rootSessionId: SessionId, rawTitle?: string): Promise<void> => {
    if (creatingTeam) return;
    setCreatingTeam(true);
    try {
      const trimmed = (rawTitle ?? "").trim();
      const ok = await deps.onCreateTeam(rootSessionId, trimmed.length > 0 ? trimmed : undefined);
      if (ok && activeRootRef.current === rootSessionId) {
        setNewTeamTitle("");
      }
    } finally {
      setCreatingTeam(false);
    }
  };

  if (!connected) {
    return (
      <div className="flex h-full min-h-0 flex-col p-4">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Users aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{t("swarm.empty.disconnectedTitle")}</EmptyTitle>
            <EmptyDescription>{t("swarm.empty.disconnectedDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (view.rootSessionId === null) {
    return (
      <div className="flex h-full min-h-0 flex-col p-4">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Users aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{t("swarm.empty.noSessionTitle")}</EmptyTitle>
            <EmptyDescription>{t("swarm.empty.noSessionDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (snapshot === null && !view.loaded && view.loading) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
        <Spinner className="size-4" />
        <span>{t("swarm.loading")}</span>
      </div>
    );
  }

  if (view.error !== null && snapshot === null) {
    return (
      <div className="flex h-full min-h-0 flex-col justify-center gap-3 p-4">
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertDescription className="text-xs">
            {t("swarm.error.loadFailed", { message: view.error })}
          </AlertDescription>
        </Alert>
        <div className="flex justify-center">
          <Button type="button" size="sm" variant="outline" onClick={() => void deps.onRefresh()}>
            {t("swarm.action.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (snapshot === null) {
    const activeRootId = view.rootSessionId;
    return (
      <div className="flex h-full min-h-0 flex-col p-4">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Users aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{t("swarm.empty.noTeamTitle")}</EmptyTitle>
            <EmptyDescription>{t("swarm.empty.noTeamDescription")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex w-full max-w-xs flex-col gap-2">
            <Input
              aria-label={t("swarm.empty.titleLabel")}
              value={newTeamTitle}
              onChange={(e) => setNewTeamTitle(e.target.value)}
              placeholder={t("swarm.empty.titlePlaceholder")}
              disabled={creatingTeam || view.loading}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creatingTeam) {
                  e.preventDefault();
                  void triggerCreateTeam(activeRootId, newTeamTitle);
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              data-swarm-start-button="true"
              disabled={creatingTeam || view.loading}
              onClick={() => void triggerCreateTeam(activeRootId, newTeamTitle)}
            >
              {creatingTeam ? <Spinner className="size-3.5" /> : <Users className="size-3.5" aria-hidden="true" />}
              <span>{creatingTeam ? t("swarm.empty.starting") : t("swarm.empty.startButton")}</span>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  const { team, members, tasks, stats } = snapshot;
  const isClosed = team.status === "closed";
  const editingTitle = !isClosed && editingTitleTeamId === team.id;
  const aliveMembers = members.filter((m) => m.state !== "killed");
  const aliveMemberNames = new Set(aliveMembers.map((m) => m.name));
  const effectiveNewTaskAssignee =
    newTaskAssignee === UNASSIGNED_VALUE || aliveMemberNames.has(newTaskAssignee) ? newTaskAssignee : UNASSIGNED_VALUE;
  const totalTasks =
    stats.taskCounts.pending +
    stats.taskCounts.in_progress +
    stats.taskCounts.blocked +
    stats.taskCounts.done +
    stats.taskCounts.failed;

  const senderNames = Array.from(new Set(messages.map((m) => m.senderName)));
  const filteredMessages =
    effectiveMemberFilter === "all" ? messages : messages.filter((m) => m.senderName === effectiveMemberFilter);

  const filteredTasks =
    view.taskStatusFilter === "all" ? tasks : tasks.filter((item) => item.status === view.taskStatusFilter);

  const taskTitleById = new Map<SwarmTaskId, string>();
  for (const item of tasks) taskTitleById.set(item.id, item.title);

  const liveWorktreeMember =
    worktreeTargetRef !== null && snapshot.team.id === worktreeTargetRef.swarmId
      ? (snapshot.members.find((m) => m.name === worktreeTargetRef.name && m.worktreePath !== null) ?? null)
      : null;

  const liveDeleteTask =
    !isClosed && deleteTaskRef !== null && snapshot.team.id === deleteTaskRef.swarmId
      ? (snapshot.tasks.find((item) => item.id === deleteTaskRef.taskId) ?? null)
      : null;

  const runMemberAction = async (memberName: string, fn: () => Promise<void>): Promise<void> => {
    const busyKey = `${snapshot.team.id}:${memberName}`;
    setBusyMembers((prev) => new Set(prev).add(busyKey));
    try {
      await fn();
    } finally {
      setBusyMembers((prev) => {
        const next = new Set(prev);
        next.delete(busyKey);
        return next;
      });
    }
  };

  const runTaskAction = async (taskId: SwarmTaskId, fn: () => Promise<void>): Promise<void> => {
    setBusyTasks((prev) => new Set(prev).add(taskId));
    try {
      await fn();
    } finally {
      setBusyTasks((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const insertMention = (mention: string): void => {
    if (sendingMessage || isClosed) return;
    const token = `@${mention} `;
    setDraftMessage((prev) => {
      if (prev.length === 0 || prev.endsWith(" ") || prev.endsWith("\n")) return `${prev}${token}`;
      return `${prev} ${token}`;
    });
    messageInputRef.current?.focus();
  };

  const handleSendMessage = async (): Promise<void> => {
    const body = draftMessage.trim();
    if (body.length === 0 || isClosed || sendingMessage) return;
    const targetTeamId = team.id;
    setSendingMessage(true);
    try {
      const ok = await deps.onPostMessage(targetTeamId, body);
      if (ok && activeTeamIdRef.current === targetTeamId) {
        shouldStickBottomRef.current = true;
        setDraftMessage("");
      }
    } finally {
      setSendingMessage(false);
    }
  };

  const handleSaveTitle = async (): Promise<void> => {
    if (savingTitle || editingTitleTeamId !== team.id) return;
    const trimmed = titleDraft.trim();
    if (trimmed.length === 0 || trimmed === team.title) {
      setEditingTitleTeamId(null);
      return;
    }
    const targetTeamId = team.id;
    setSavingTitle(true);
    try {
      const ok = await deps.onSetTitle(targetTeamId, trimmed);
      if (ok && activeTeamIdRef.current === targetTeamId) {
        setEditingTitleTeamId(null);
      }
    } finally {
      setSavingTitle(false);
    }
  };

  const handleCreateTask = async (): Promise<void> => {
    const title = newTaskTitle.trim();
    if (title.length === 0 || creatingTask || isClosed) return;
    const targetTeamId = team.id;
    setCreatingTask(true);
    try {
      const desc = newTaskDesc.trim();
      const slice = newTaskSlice.trim();
      const ok = await deps.onCreateTask(targetTeamId, {
        title,
        ...(desc.length > 0 ? { description: desc } : {}),
        ...(slice.length > 0 ? { sliceTarget: slice } : {}),
        assignee: effectiveNewTaskAssignee === UNASSIGNED_VALUE ? null : effectiveNewTaskAssignee,
      });
      if (ok && activeTeamIdRef.current === targetTeamId) {
        setNewTaskTitle("");
        setNewTaskSlice("");
        setNewTaskDesc("");
        setNewTaskAssignee(UNASSIGNED_VALUE);
        setNewTaskOpen(false);
      }
    } finally {
      setCreatingTask(false);
    }
  };

  const isTruncated = snapshot.hasMoreMessages === true || stats.messageCount > messages.length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-swarm-panel="true">
      {/* Header */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {editingTitle ? (
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <Input
                  aria-label={t("swarm.action.editTitle")}
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  className="h-7 text-xs"
                  disabled={savingTitle}
                  autoFocus
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSaveTitle();
                    } else if (e.key === "Escape") {
                      setEditingTitleTeamId(null);
                    }
                  }}
                />
                <IconActionButton
                  tooltip={t("swarm.action.saveTitle")}
                  size="icon-xs"
                  disabled={savingTitle}
                  onClick={() => void handleSaveTitle()}
                >
                  <Check className="size-3.5" aria-hidden="true" />
                </IconActionButton>
                <IconActionButton
                  tooltip={t("swarm.action.cancel")}
                  size="icon-xs"
                  disabled={savingTitle}
                  onClick={() => setEditingTitleTeamId(null)}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </IconActionButton>
              </div>
            ) : (
              <>
                <span className="truncate text-sm font-medium">{team.title}</span>
                {!isClosed ? (
                  <IconActionButton
                    tooltip={t("swarm.action.editTitle")}
                    size="icon-xs"
                    onClick={() => {
                      setTitleDraft(team.title);
                      setEditingTitleTeamId(team.id);
                    }}
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                  </IconActionButton>
                ) : null}
                <Badge variant={isClosed ? "secondary" : "default"} className="shrink-0 text-xs">
                  {isClosed ? t("swarm.status.closed") : t("swarm.status.active")}
                </Badge>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {isClosed ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={creatingTeam}
                onClick={() => void triggerCreateTeam(team.rootSessionId)}
              >
                {creatingTeam ? <Spinner className="size-3" /> : <Plus className="size-3.5" aria-hidden="true" />}
                <span>{t("swarm.empty.startNewButton")}</span>
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-swarm-add-member="true"
                onClick={() => setAddTeamId(team.id)}
              >
                <UserPlus className="size-3.5" aria-hidden="true" />
                <span>{t("swarm.action.addMember")}</span>
              </Button>
            )}
            <IconActionButton tooltip={t("swarm.action.refresh")} size="icon-xs" onClick={() => void deps.onRefresh()}>
              <RefreshCw className={view.loading ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden="true" />
            </IconActionButton>
            {!isClosed ? (
              <IconActionButton
                tooltip={t("swarm.action.closeTeam")}
                size="icon-xs"
                onClick={() => setCloseTeamId(team.id)}
              >
                <Power className="size-3.5" aria-hidden="true" />
              </IconActionButton>
            ) : null}
          </div>
        </div>
        <div className="text-xs text-muted-foreground">
          {t("swarm.stats.summary", {
            members: stats.totalMembers,
            working: stats.workingCount,
            tasks: totalTasks,
          })}
        </div>
      </div>

      {view.error !== null ? (
        <div className="shrink-0 px-3 pt-2">
          <Alert variant="destructive" className="items-center py-1.5 has-data-[slot=alert-action]:pr-20">
            <AlertTriangle className="size-3.5" aria-hidden="true" />
            <AlertDescription className="text-xs">
              {t("swarm.error.loadFailed", { message: view.error })}
            </AlertDescription>
            <AlertAction className="top-1 right-2">
              <Button type="button" size="xs" variant="outline" onClick={() => void deps.onRefresh()}>
                {t("swarm.action.retry")}
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {/* Sub-tabs */}
      <Tabs
        value={view.activeTab}
        onValueChange={(next) => {
          if (next === "board" || next === "roster" || next === "tasks") {
            deps.onSetActiveTab(next);
          }
        }}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-1.5">
          <TabsList size="sm" variant="default" className="w-full" aria-label={t("swarm.tabs.label")}>
            <TabsTrigger value="board" className="min-w-0 text-xs font-normal">
              <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("swarm.tabs.board")}</span>
              <Badge
                variant="secondary"
                className="h-5 shrink-0 px-1.5 text-[11px] leading-none font-normal tabular-nums"
              >
                {stats.messageCount}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="roster" className="min-w-0 text-xs font-normal">
              <Users className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("swarm.tabs.roster")}</span>
              <Badge
                variant="secondary"
                className="h-5 shrink-0 px-1.5 text-[11px] leading-none font-normal tabular-nums"
              >
                {stats.totalMembers}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="tasks" className="min-w-0 text-xs font-normal">
              <ListTodo className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("swarm.tabs.tasks")}</span>
              <Badge
                variant="secondary"
                className="h-5 shrink-0 px-1.5 text-[11px] leading-none font-normal tabular-nums"
              >
                {totalTasks}
              </Badge>
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Message Board */}
        <TabsContent value="board" className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
            <Select
              value={effectiveMemberFilter}
              onValueChange={(next) => {
                if (next !== null) deps.onSetMemberFilter(next);
              }}
            >
              <SelectTrigger size="sm" className="h-6 min-w-32 py-0 text-xs" aria-label={t("swarm.board.filterLabel")}>
                <SelectValue>
                  {effectiveMemberFilter === "all" ? t("swarm.board.filterAll") : `@${effectiveMemberFilter}`}
                </SelectValue>
              </SelectTrigger>
              <SelectContent aria-label={t("swarm.board.filterLabel")}>
                <SelectItem value="all">{t("swarm.board.filterAll")}</SelectItem>
                {senderNames.map((sender) => (
                  <SelectItem key={sender} value={sender}>
                    @{sender}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {isTruncated ? (
              <span className="truncate text-xs text-muted-foreground">
                {t("swarm.board.truncatedNotice", { shown: messages.length, total: stats.messageCount })}
              </span>
            ) : null}
          </div>

          <div ref={setBoardScrollHost} className="flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1 px-3 py-2">
              {filteredMessages.length === 0 ? (
                <Empty className="py-10">
                  <EmptyHeader>
                    <EmptyDescription className="text-xs">
                      {messages.length === 0 ? t("swarm.board.empty") : t("swarm.board.emptyFiltered")}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredMessages.map((msg) => (
                    <div
                      key={msg.id}
                      data-swarm-message={msg.seq}
                      className={
                        msg.senderKind === "user"
                          ? "rounded-xl bg-primary/6 px-3 py-2 ring-1 ring-primary/20"
                          : msg.senderKind === "system"
                            ? "rounded-xl bg-muted/40 px-3 py-1.5 ring-1 ring-foreground/6"
                            : "rounded-xl bg-card px-3 py-2 ring-1 ring-foreground/7"
                      }
                    >
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono text-xs font-medium">@{msg.senderName}</span>
                          <Badge
                            variant={msg.senderKind === "user" ? "default" : "secondary"}
                            className="h-5 px-1.5 text-[11px] leading-none font-normal"
                          >
                            {senderRoleLabel(t, msg)}
                          </Badge>
                        </div>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                          #{msg.seq} · {formatClock(msg.createdAt)}
                        </span>
                      </div>
                      <div className="text-xs leading-relaxed break-words whitespace-pre-wrap">
                        {renderBodyWithMentions(msg.body, msg.mentions)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </ScrollArea>
          </div>

          {/* Interjection composer */}
          <div className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-muted/20 p-2.5">
            {!isClosed ? (
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={sendingMessage}
                  className="h-5 px-1.5 font-mono text-xs"
                  onClick={() => insertMention("all")}
                >
                  @all
                </Button>
                {aliveMembers.map((member) => (
                  <Button
                    key={member.name}
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={sendingMessage}
                    className="h-5 px-1.5 font-mono text-xs"
                    onClick={() => insertMention(member.name)}
                  >
                    @{member.name}
                  </Button>
                ))}
              </div>
            ) : null}
            <Textarea
              ref={messageInputRef}
              aria-label={t("swarm.board.inputLabel")}
              value={draftMessage}
              onChange={(e) => setDraftMessage(e.target.value)}
              placeholder={isClosed ? t("swarm.board.inputPlaceholderClosed") : t("swarm.board.inputPlaceholder")}
              rows={2}
              disabled={isClosed || sendingMessage}
              data-swarm-board-input="true"
              className="min-h-14 resize-none text-xs"
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (primaryEnter(e)) {
                  e.preventDefault();
                  void handleSendMessage();
                }
              }}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{shortcutLabel(t("swarm.board.sendHint"))}</span>
              <Button
                type="button"
                size="xs"
                data-swarm-board-send="true"
                disabled={isClosed || sendingMessage || draftMessage.trim().length === 0}
                onClick={() => void handleSendMessage()}
              >
                {sendingMessage ? <Spinner className="size-3" /> : <Send className="size-3" aria-hidden="true" />}
                <span>{t("swarm.board.send")}</span>
              </Button>
            </div>
          </div>
        </TabsContent>

        {/* Roster */}
        <TabsContent value="roster" className="flex min-h-0 flex-1 flex-col">
          <ScrollArea className="min-h-0 flex-1 px-3 py-2">
            <div className="flex flex-col gap-2">
              {members.map((member) => {
                const isActionBusy = busyMembers.has(`${team.id}:${member.name}`);
                const canSwitchModel =
                  !isClosed && !isActionBusy && (member.state === "waiting" || member.state === "stopped");
                const canStop = !isClosed && member.state === "working";
                const canKill = !isClosed && member.role === "worker" && member.state !== "killed";
                const matchedModelId =
                  member.modelId !== null && modelOptions.some((o) => o.id === member.modelId) ? member.modelId : null;
                const modelSelect = (
                  <Select
                    value={matchedModelId}
                    onValueChange={(next) => {
                      if (next !== null && next !== member.modelId) {
                        void runMemberAction(member.name, () =>
                          deps.onSetMemberModel(team.id, member.name, next as ModelId),
                        );
                      }
                    }}
                    disabled={!canSwitchModel}
                  >
                    <SelectTrigger
                      size="sm"
                      className="h-6 max-w-44 py-0 text-xs"
                      aria-label={`${t("swarm.roster.modelLabel")} @${member.name}`}
                    >
                      <SelectValue>
                        {member.modelName.length > 0 ? member.modelName : t("swarm.roster.modelDefault")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent aria-label={t("swarm.roster.modelLabel")}>
                      {modelOptions.map((opt) => (
                        <SelectItem key={opt.id} value={opt.id}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                );

                return (
                  <div
                    key={member.name}
                    data-swarm-member={member.name}
                    className={
                      member.state === "killed"
                        ? "flex flex-col gap-2 rounded-xl bg-card/70 p-2.5 opacity-60 ring-1 ring-foreground/6"
                        : "flex flex-col gap-2 rounded-xl bg-card p-2.5 ring-1 ring-foreground/7"
                    }
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-medium">@{member.name}</span>
                        <Badge variant="secondary" className="h-5 px-1.5 text-[11px] leading-none font-normal">
                          {member.role === "coordinator"
                            ? t("swarm.roster.roleCoordinator")
                            : t("swarm.roster.roleWorker")}
                        </Badge>
                        <Badge
                          variant={memberStateVariant(member.state)}
                          className="h-5 px-1.5 text-[11px] leading-none font-normal"
                        >
                          {memberStateLabel(t, member.state)}
                        </Badge>
                        {member.pendingApprovalCount > 0 ? (
                          <Badge
                            variant="destructive"
                            className="h-5 px-1.5 text-[11px] leading-none font-normal tabular-nums"
                          >
                            {t("swarm.roster.pendingApprovals", { count: member.pendingApprovalCount })}
                          </Badge>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <IconActionButton
                          tooltip={t("swarm.roster.openSession")}
                          size="icon-xs"
                          onClick={() => deps.onOpenSession(member.sessionId)}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </IconActionButton>
                        {canStop ? (
                          <IconActionButton
                            tooltip={t("swarm.roster.stop")}
                            size="icon-xs"
                            disabled={isActionBusy}
                            onClick={() =>
                              void runMemberAction(member.name, () => deps.onStopMember(team.id, member.name))
                            }
                          >
                            {isActionBusy ? (
                              <Spinner className="size-3" />
                            ) : (
                              <Square className="size-3" aria-hidden="true" />
                            )}
                          </IconActionButton>
                        ) : null}
                        {canKill ? (
                          <IconActionButton
                            tooltip={t("swarm.roster.kill")}
                            size="icon-xs"
                            className="text-muted-foreground hover:text-destructive"
                            disabled={isActionBusy}
                            data-swarm-kill-member={member.name}
                            onClick={() => setKillTargetRef({ swarmId: team.id, name: member.name })}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </IconActionButton>
                        ) : null}
                      </div>
                    </div>

                    {member.sliceTarget !== null ? (
                      <div className="font-mono text-xs text-muted-foreground">{member.sliceTarget}</div>
                    ) : null}

                    {member.brief.trim().length > 0 ? (
                      <p className="line-clamp-3 text-xs text-muted-foreground">{member.brief}</p>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {modelOptions.length > 0 && member.state !== "killed" ? (
                          member.state === "working" && !isClosed ? (
                            <Tooltip>
                              <TooltipTrigger render={<span className="inline-flex">{modelSelect}</span>} />
                              <TooltipContent>{t("swarm.roster.modelBusyHint")}</TooltipContent>
                            </Tooltip>
                          ) : (
                            modelSelect
                          )
                        ) : (
                          <Badge variant="secondary" className="h-5 px-1.5 text-xs">
                            {member.modelName.length > 0 ? member.modelName : t("swarm.roster.modelDefault")}
                          </Badge>
                        )}
                        {member.role === "worker" ? (
                          <span className="text-xs text-muted-foreground">
                            {t("swarm.roster.addedBy", { name: member.addedBy })}
                          </span>
                        ) : null}
                      </div>

                      {member.worktreePath !== null ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                aria-label={`${t("swarm.roster.inspectWorktree")}: ${member.worktreeBranch ?? member.name}`}
                                className="h-6 gap-1 font-mono text-xs"
                                onClick={() => setWorktreeTargetRef({ swarmId: team.id, name: member.name })}
                              >
                                <GitBranch className="size-3" aria-hidden="true" />
                                <span className="max-w-28 truncate">
                                  {member.worktreeBranch ?? t("swarm.roster.workspaceWorktree")}
                                </span>
                              </Button>
                            }
                          />
                          <TooltipContent>{t("swarm.roster.inspectWorktree")}</TooltipContent>
                        </Tooltip>
                      ) : (
                        <span className="text-xs text-muted-foreground">{t("swarm.roster.workspaceInherit")}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Tasks */}
        <TabsContent value="tasks" className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
            <Select
              value={view.taskStatusFilter}
              onValueChange={(next) => {
                if (
                  next === "all" ||
                  next === "pending" ||
                  next === "in_progress" ||
                  next === "blocked" ||
                  next === "done" ||
                  next === "failed"
                ) {
                  deps.onSetTaskStatusFilter(next);
                }
              }}
            >
              <SelectTrigger size="sm" className="h-6 min-w-28 py-0 text-xs" aria-label={t("swarm.tasks.statusLabel")}>
                <SelectValue>
                  {view.taskStatusFilter === "all"
                    ? t("swarm.tasks.filterAll")
                    : taskStatusLabel(t, view.taskStatusFilter)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent aria-label={t("swarm.tasks.statusLabel")}>
                <SelectItem value="all">{t("swarm.tasks.filterAll")}</SelectItem>
                {TASK_STATUSES.map((st) => (
                  <SelectItem key={st} value={st}>
                    {taskStatusLabel(t, st)} ({stats.taskCounts[st]})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {!isClosed ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-swarm-new-task="true"
                onClick={() => setNewTaskOpen((prev) => !prev)}
              >
                <Plus className="size-3" aria-hidden="true" />
                <span>{t("swarm.tasks.newButton")}</span>
              </Button>
            ) : null}
          </div>

          {newTaskOpen && !isClosed ? (
            <form
              className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/20 p-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateTask();
              }}
            >
              <Input
                aria-label={t("swarm.tasks.titleLabel")}
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                placeholder={t("swarm.tasks.titlePlaceholder")}
                className="h-7 text-xs"
                disabled={creatingTask}
                autoFocus
              />
              <div className="grid grid-cols-2 gap-1.5">
                <Input
                  aria-label={t("swarm.tasks.sliceLabel")}
                  value={newTaskSlice}
                  onChange={(e) => setNewTaskSlice(e.target.value)}
                  placeholder={t("swarm.tasks.slicePlaceholder")}
                  className="h-7 font-mono text-xs"
                  disabled={creatingTask}
                />
                <Select
                  value={effectiveNewTaskAssignee}
                  onValueChange={(next) => {
                    if (next !== null) setNewTaskAssignee(next);
                  }}
                  disabled={creatingTask}
                >
                  <SelectTrigger size="sm" className="h-7 w-full text-xs" aria-label={t("swarm.tasks.assigneeLabel")}>
                    <SelectValue>
                      {effectiveNewTaskAssignee === UNASSIGNED_VALUE
                        ? t("swarm.tasks.assigneeUnassigned")
                        : `@${effectiveNewTaskAssignee}`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent aria-label={t("swarm.tasks.assigneeLabel")}>
                    <SelectItem value={UNASSIGNED_VALUE}>{t("swarm.tasks.assigneeUnassigned")}</SelectItem>
                    {aliveMembers.map((m) => (
                      <SelectItem key={m.name} value={m.name}>
                        @{m.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Textarea
                aria-label={t("swarm.tasks.descriptionLabel")}
                value={newTaskDesc}
                onChange={(e) => setNewTaskDesc(e.target.value)}
                placeholder={t("swarm.tasks.descriptionPlaceholder")}
                rows={2}
                className="min-h-12 text-xs"
                disabled={creatingTask}
              />
              <div className="flex justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={creatingTask}
                  onClick={() => setNewTaskOpen(false)}
                >
                  {t("swarm.action.cancel")}
                </Button>
                <Button type="submit" size="xs" disabled={creatingTask || newTaskTitle.trim().length === 0}>
                  {creatingTask ? <Spinner className="size-3" /> : null}
                  <span>{t("swarm.tasks.createSubmit")}</span>
                </Button>
              </div>
            </form>
          ) : null}

          <ScrollArea className="min-h-0 flex-1 px-3 py-2">
            {filteredTasks.length === 0 ? (
              <Empty className="py-10">
                <EmptyHeader>
                  <EmptyDescription className="text-xs">
                    {tasks.length === 0 ? t("swarm.tasks.empty") : t("swarm.tasks.emptyFiltered")}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredTasks.map((task) => {
                  const isTaskBusy = busyTasks.has(task.id);
                  const assigneeKilled = task.assignee !== null && !aliveMemberNames.has(task.assignee);
                  return (
                    <div
                      key={task.id}
                      data-swarm-task={task.id}
                      className="flex flex-col gap-1.5 rounded-xl bg-card p-2.5 ring-1 ring-foreground/7"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-normal text-foreground">{task.title}</span>
                        {!isClosed ? (
                          <IconActionButton
                            tooltip={t("swarm.tasks.delete")}
                            size="icon-xs"
                            className="text-muted-foreground hover:text-destructive"
                            disabled={isTaskBusy}
                            onClick={() => setDeleteTaskRef({ swarmId: team.id, taskId: task.id })}
                          >
                            <Trash2 className="size-3" aria-hidden="true" />
                          </IconActionButton>
                        ) : null}
                      </div>
                      {task.sliceTarget !== null ? (
                        <div className="font-mono text-xs text-muted-foreground">{task.sliceTarget}</div>
                      ) : null}
                      {task.description.trim().length > 0 ? (
                        <p className="text-xs whitespace-pre-wrap text-muted-foreground">{task.description}</p>
                      ) : null}
                      {task.dependsOn.length > 0 ? (
                        <div className="text-xs text-muted-foreground">
                          {t("swarm.tasks.dependsOn", {
                            items: task.dependsOn.map((id) => taskTitleById.get(id) ?? id).join(", "),
                          })}
                        </div>
                      ) : null}
                      {task.note !== null && task.note.trim().length > 0 ? (
                        <div className="rounded bg-muted/40 px-2 py-1 text-xs text-muted-foreground">{task.note}</div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <Select
                          value={task.status}
                          onValueChange={(next) => {
                            if (
                              next === "pending" ||
                              next === "in_progress" ||
                              next === "blocked" ||
                              next === "done" ||
                              next === "failed"
                            ) {
                              void runTaskAction(task.id, () => deps.onUpdateTask(team.id, task.id, { status: next }));
                            }
                          }}
                          disabled={isClosed || isTaskBusy}
                        >
                          <SelectTrigger
                            size="sm"
                            className="h-6 min-w-24 py-0 text-xs"
                            aria-label={`${t("swarm.tasks.statusLabel")}: ${task.title}`}
                          >
                            <SelectValue>{taskStatusLabel(t, task.status)}</SelectValue>
                          </SelectTrigger>
                          <SelectContent aria-label={t("swarm.tasks.statusLabel")}>
                            {TASK_STATUSES.map((st) => (
                              <SelectItem key={st} value={st}>
                                {taskStatusLabel(t, st)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>

                        <Select
                          value={task.assignee ?? UNASSIGNED_VALUE}
                          onValueChange={(next) => {
                            if (next !== null) {
                              void runTaskAction(task.id, () =>
                                deps.onUpdateTask(team.id, task.id, {
                                  assignee: next === UNASSIGNED_VALUE ? null : next,
                                }),
                              );
                            }
                          }}
                          disabled={isClosed || isTaskBusy}
                        >
                          <SelectTrigger
                            size="sm"
                            className="h-6 min-w-24 py-0 text-xs"
                            aria-label={`${t("swarm.tasks.assigneeLabel")}: ${task.title}`}
                          >
                            <SelectValue>
                              {task.assignee === null
                                ? t("swarm.tasks.assigneeUnassigned")
                                : assigneeKilled
                                  ? t("swarm.tasks.assigneeKilled", { name: task.assignee })
                                  : `@${task.assignee}`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent aria-label={t("swarm.tasks.assigneeLabel")}>
                            <SelectItem value={UNASSIGNED_VALUE}>{t("swarm.tasks.assigneeUnassigned")}</SelectItem>
                            {assigneeKilled && task.assignee !== null ? (
                              <SelectItem value={task.assignee} disabled>
                                {t("swarm.tasks.assigneeKilled", { name: task.assignee })}
                              </SelectItem>
                            ) : null}
                            {aliveMembers.map((m) => (
                              <SelectItem key={m.name} value={m.name}>
                                @{m.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </TabsContent>
      </Tabs>

      {/* Dialogs bound strictly to captured `swarmId` */}
      <AddMemberDialog
        key={team.id}
        open={!isClosed && addTeamId === team.id}
        t={t}
        models={modelOptions}
        forkableMembers={aliveMembers}
        hasProject={team.projectId !== null}
        onOpenChange={(open) => {
          if (!open) setAddTeamId(null);
        }}
        onSubmit={(payload) => {
          const capturedId = addTeamId ?? team.id;
          return deps.onAddMember(capturedId, payload);
        }}
      />

      <WorktreeReviewDialog
        member={liveWorktreeMember}
        projectId={team.projectId}
        t={t}
        onOpenChange={(open) => {
          if (!open) setWorktreeTargetRef(null);
        }}
        onInspect={deps.onInspectWorktree}
        onIntegrate={deps.onIntegrateWorktree}
      />

      <ConfirmDialog
        open={!isClosed && liveKillMember !== null}
        title={liveKillMember === null ? "" : t("swarm.roster.killConfirmTitle", { name: liveKillMember.name })}
        description={t("swarm.roster.killConfirmDescription")}
        cancelLabel={t("swarm.action.cancel")}
        confirmLabel={t("swarm.roster.killConfirmButton")}
        onOpenChange={(open) => {
          if (!open) setKillTargetRef(null);
        }}
        onConfirm={async () => {
          if (killTargetRef === null || liveKillMember === null) return;
          await deps.onKillMember(killTargetRef.swarmId, killTargetRef.name, {
            cleanupWorktree: liveKillMember.worktreePath !== null && killCleanupWt,
            force: killForceWt,
          });
        }}
      >
        {liveKillMember !== null && liveKillMember.worktreePath !== null ? (
          <div className="flex flex-col gap-2 py-1">
            <div className="flex items-center gap-2">
              <Checkbox
                id={`${idPrefix}-kill-wt`}
                checked={killCleanupWt}
                onCheckedChange={(checked) => setKillCleanupWt(checked === true)}
              />
              <Label htmlFor={`${idPrefix}-kill-wt`} className="text-xs font-normal">
                {t("swarm.roster.killCleanupWorktree")}
              </Label>
            </div>
            {killCleanupWt ? (
              <div className="flex items-center gap-2 pl-5">
                <Checkbox
                  id={`${idPrefix}-kill-force`}
                  checked={killForceWt}
                  onCheckedChange={(checked) => setKillForceWt(checked === true)}
                />
                <Label htmlFor={`${idPrefix}-kill-force`} className="text-xs font-normal text-muted-foreground">
                  {t("swarm.roster.killForceWorktree")}
                </Label>
              </div>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={liveDeleteTask !== null}
        title={liveDeleteTask === null ? "" : t("swarm.tasks.deleteConfirmTitle", { title: liveDeleteTask.title })}
        description={t("swarm.tasks.deleteConfirmDescription")}
        cancelLabel={t("swarm.action.cancel")}
        confirmLabel={t("swarm.tasks.deleteConfirmButton")}
        onOpenChange={(open) => {
          if (!open) setDeleteTaskRef(null);
        }}
        onConfirm={async () => {
          if (deleteTaskRef === null) return;
          await deps.onDeleteTask(deleteTaskRef.swarmId, deleteTaskRef.taskId);
        }}
      />

      <ConfirmDialog
        open={!isClosed && closeTeamId === team.id}
        title={t("swarm.closeDialog.title")}
        description={t("swarm.closeDialog.description")}
        cancelLabel={t("swarm.action.cancel")}
        confirmLabel={t("swarm.closeDialog.confirm")}
        onOpenChange={(open) => {
          if (!open) setCloseTeamId(null);
        }}
        onConfirm={async () => {
          if (closeTeamId === null) return;
          await deps.onCloseTeam(closeTeamId);
        }}
      />
    </div>
  );
}
