// Codex-style subagent collaboration timeline rows for `spawn_agent`, `send_agent_message`, `wait_agents`,
// `stop_agent`, and `list_agents`. Keeps each collaboration event flat, scannable, and one click away from
// Dual-Pane Split View without burying actions in raw JSON or generic collapsed groups.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary, ToolCallItem } from "@sokami/host-sessions/protocol";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  CircleAlert,
  Clock,
  CornerDownRight,
  GitBranch,
  MessageCircle,
  PanelRightOpen,
  ShieldAlert,
  Square,
  Users,
} from "lucide-react";
import { Children, type ReactNode, useState } from "react";
import { extractToolText, parseWaitAgentsResult } from "../summary.ts";

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function resolveRoleFromSessions(
  sessions: readonly SessionSummary[],
  agentSessionId: string,
  fallbackRole: string,
): string {
  if (fallbackRole !== "") return fallbackRole;
  if (agentSessionId !== "") {
    const match = sessions.find((s) => s.id === agentSessionId);
    if (match !== undefined) {
      if (match.agentRole !== undefined && match.agentRole.trim() !== "") return match.agentRole.trim();
      if (match.title.trim() !== "") return match.title.trim();
    }
  }
  return "";
}

function isKnownSession(sessions: readonly SessionSummary[], id: string): id is SessionId {
  return id !== "" && sessions.some((s) => s.id === id);
}

function SplitOpenAction({ role, t, onClick }: { role: string; t: Translate; onClick(): void }) {
  const label = t("tools.subagent.openSplitLabel", { role });
  return (
    <IconActionButton
      tooltip={label}
      side="top"
      size="icon-xs"
      className="pointer-events-none shrink-0 text-muted-foreground opacity-0 transition-opacity group-focus-within/collab:pointer-events-auto group-focus-within/collab:opacity-100 group-hover/collab:pointer-events-auto group-hover/collab:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
      onClick={onClick}
    >
      <PanelRightOpen className="size-3.5" />
    </IconActionButton>
  );
}

function ExpandableCollabRow({
  icon,
  title,
  titleClassName,
  status,
  description,
  descriptionClassName,
  badge,
  action,
  children,
}: {
  icon: ReactNode;
  title: string;
  titleClassName?: string | undefined;
  status?: "running" | "error" | undefined;
  description?: string | null | undefined;
  descriptionClassName?: string | undefined;
  badge?: ReactNode | undefined;
  action?: ReactNode | undefined;
  children?: ReactNode | undefined;
}) {
  const [open, setOpen] = useState(false);
  const hasChildren = Children.toArray(children).length > 0;

  if (!hasChildren) {
    return (
      <div className="group/collab flex min-w-0 items-center gap-1.5">
        <TraceLine status={status} className="overflow-hidden">
          <TraceIcon>{icon}</TraceIcon>
          <TraceTitle className={titleClassName}>{title}</TraceTitle>
          {badge}
          {description ? (
            <TraceDescription className={cn("min-w-0 shrink truncate", descriptionClassName)}>
              {description}
            </TraceDescription>
          ) : null}
        </TraceLine>
        {action}
      </div>
    );
  }

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <div className="group/collab flex min-w-0 items-center gap-1.5">
        <TraceCollapsibleTrigger className="min-w-0 overflow-hidden">
          <TraceLine status={status} className="overflow-hidden">
            <TraceIcon>{icon}</TraceIcon>
            <TraceTitle className={titleClassName}>{title}</TraceTitle>
            {badge}
            {description ? (
              <TraceDescription className={cn("max-w-[45%] min-w-0 shrink truncate", descriptionClassName)}>
                {description}
              </TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        {action}
      </div>
      <TraceCollapsibleContent className="flex flex-col gap-2">{children}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export interface SubagentToolRowProps {
  readonly sessionId: SessionId;
  readonly item: ToolCallItem;
  readonly sessions: readonly SessionSummary[];
  readonly t: Translate;
  formatDuration(ms: number): string;
  onOpenSession(sessionId: SessionId): void;
  onCopy(text: string): Promise<boolean>;
}

/** Renders `spawn_agent`, `send_agent_message`, `wait_agents`, `stop_agent`, and `list_agents` in Codex style. */
export function SubagentToolRow({
  sessionId,
  item,
  sessions,
  t,
  formatDuration,
  onOpenSession,
  onCopy,
}: SubagentToolRowProps) {
  const args = item.arguments;
  const details = item.details;
  const isRunning = item.status === "running";
  const isError = item.status === "error" || item.isError === true;
  const isDenied = item.status === "denied";
  const isInterrupted = item.status === "interrupted";
  const outputText = extractToolText(item, t);

  if (item.toolName === "spawn_agent") {
    const agentSessionId = asString(details?.agentSessionId);
    const role =
      resolveRoleFromSessions(sessions, agentSessionId, asString(details?.role) || asString(args.role)) ||
      t("tools.subagent.defaultRole");
    const task = asString(args.task);
    const branch = asString(details?.branch);
    const modelName = asString(details?.modelName);
    const canOpen = isKnownSession(sessions, agentSessionId);

    const icon = isRunning ? (
      <Spinner />
    ) : isDenied ? (
      <ShieldAlert className="text-warning" />
    ) : isError ? (
      <CircleAlert />
    ) : (
      <SubagentOrb seed={agentSessionId || role} />
    );

    const title = isRunning
      ? t("tools.subagent.starting", { role })
      : isError
        ? t("tools.subagent.startFailed", { role })
        : t("tools.subagent.started", { role });

    const description = isDenied ? t("tools.status.denied") : isInterrupted ? t("tools.status.interrupted") : null;

    return (
      <ExpandableCollabRow
        icon={icon}
        title={title}
        status={isRunning ? "running" : isError ? "error" : undefined}
        description={description}
        descriptionClassName={isDenied ? "text-warning" : undefined}
        badge={
          branch !== "" ? (
            <GitBranch
              className="size-3 shrink-0 text-muted-foreground"
              aria-label={t("tools.subagent.branchMeta", { branch })}
            />
          ) : null
        }
        action={
          canOpen ? <SplitOpenAction role={role} t={t} onClick={() => onOpenSession(agentSessionId)} /> : undefined
        }
      >
        {modelName !== "" || branch !== "" ? (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            {modelName !== "" ? <span>{t("tools.subagent.modelMeta", { model: modelName })}</span> : null}
            {branch !== "" ? <span className="font-mono">{t("tools.subagent.branchMeta", { branch })}</span> : null}
          </div>
        ) : null}
        {task !== "" || outputText !== "" ? (
          <CodeBlock size="sm" variant={isError ? "destructive" : "default"}>
            <CodeBlockActions>
              <CodeBlockCopyButton
                value={isError ? outputText : task || outputText}
                copyLabel={t("tools.action.copy")}
                copiedLabel={t("tools.action.copied")}
                onCopyText={onCopy}
              />
            </CodeBlockActions>
            <CodeBlockContent wrap className="max-h-60">
              {isError ? outputText || t("tools.output.empty") : task || outputText}
            </CodeBlockContent>
          </CodeBlock>
        ) : null}
      </ExpandableCollabRow>
    );
  }

  if (item.toolName === "send_agent_message") {
    const agentSessionId = asString(details?.agentSessionId) || asString(args.agentSessionId);
    const role =
      resolveRoleFromSessions(sessions, agentSessionId, asString(details?.role)) ||
      agentSessionId ||
      t("tools.subagent.defaultRole");
    const message = asString(details?.message) || asString(args.message);
    const canOpen = isKnownSession(sessions, agentSessionId);

    const icon = isRunning ? (
      <Spinner />
    ) : isDenied ? (
      <ShieldAlert className="text-warning" />
    ) : isError ? (
      <CircleAlert />
    ) : (
      <MessageCircle className="size-3.5 text-muted-foreground" />
    );

    const title = isRunning
      ? t("tools.subagent.sending", { role })
      : isError
        ? t("tools.subagent.sendFailed", { role })
        : t("tools.subagent.sent", { role });

    return (
      <ExpandableCollabRow
        icon={icon}
        title={title}
        titleClassName={!isRunning && !isError ? "text-foreground/85" : undefined}
        status={isRunning ? "running" : isError ? "error" : undefined}
        description={isDenied ? t("tools.status.denied") : null}
        descriptionClassName={isDenied ? "text-warning" : undefined}
        action={
          canOpen ? <SplitOpenAction role={role} t={t} onClick={() => onOpenSession(agentSessionId)} /> : undefined
        }
      >
        {message !== "" || outputText !== "" ? (
          <CodeBlock size="sm" variant={isError ? "destructive" : "default"}>
            <CodeBlockActions>
              <CodeBlockCopyButton
                value={isError ? outputText : message || outputText}
                copyLabel={t("tools.action.copy")}
                copiedLabel={t("tools.action.copied")}
                onCopyText={onCopy}
              />
            </CodeBlockActions>
            <CodeBlockContent wrap className="max-h-60">
              {isError ? outputText || t("tools.output.empty") : message || outputText}
            </CodeBlockContent>
          </CodeBlock>
        ) : null}
      </ExpandableCollabRow>
    );
  }

  if (item.toolName === "wait_agents") {
    if (isRunning) {
      const requestedIds = Array.isArray(args.agentSessionIds)
        ? args.agentSessionIds.filter((v): v is string => typeof v === "string")
        : [];
      const activeRoles =
        requestedIds.length > 0
          ? requestedIds.map((id) => resolveRoleFromSessions(sessions, id, "")).filter((r) => r !== "")
          : sessions
              .filter(
                (s) => s.kind === "subagent" && s.parentSessionId === sessionId && s.lastTurn?.status === "running",
              )
              .map((s) => s.agentRole?.trim() || s.title.trim())
              .filter((r) => r !== "");
      const uniqueRoles = [...new Set(activeRoles)];
      const formattedRoles = (() => {
        const sliced = uniqueRoles.slice(0, 4);
        const locale =
          typeof document !== "undefined" && document.documentElement.lang !== ""
            ? document.documentElement.lang
            : undefined;
        try {
          return new Intl.ListFormat(locale, { type: "conjunction", style: "narrow" }).format(sliced);
        } catch {
          return sliced.join(", ");
        }
      })();
      const title =
        uniqueRoles.length > 0
          ? t("tools.subagent.waitingNamed", { roles: formattedRoles })
          : t("tools.subagent.waiting");
      return <ExpandableCollabRow icon={<Spinner />} title={title} status="running" />;
    }

    const parsed = parseWaitAgentsResult(item);
    const finishedAgents = parsed.agents.filter(
      (a) => a.status === "completed" || a.status === "failed" || a.status === "interrupted",
    );
    const stillRunningCount = parsed.agents.filter(
      (a) => a.status === "running" || a.status === "awaiting_approval",
    ).length;

    const durationText =
      item.durationMs !== undefined && item.durationMs >= 1000 ? formatDuration(item.durationMs) : null;

    let waitTitle: string;
    let waitIcon: ReactNode = <Clock className="size-3.5" />;
    let waitDescription: string | null = null;
    if (parsed.steered) {
      waitIcon = <CornerDownRight className="size-3.5" />;
      waitTitle = t("tools.subagent.waitSteered");
      waitDescription =
        stillRunningCount > 0 ? t("tools.subagent.stillRunningCount", { count: stillRunningCount }) : durationText;
    } else if (parsed.aborted || isInterrupted) {
      waitTitle = t("tools.subagent.waitAborted");
      waitDescription = durationText;
    } else if (parsed.timedOut) {
      waitTitle = t("tools.subagent.waitTimedOut");
      waitDescription =
        stillRunningCount > 0 ? t("tools.subagent.stillRunningCount", { count: stillRunningCount }) : durationText;
    } else if (finishedAgents.length === 0 && parsed.agents.length === 0) {
      waitTitle = t("tools.subagent.waitNone");
    } else {
      waitTitle =
        durationText !== null
          ? t("tools.subagent.waitedDuration", { duration: durationText })
          : t("tools.subagent.waited");
    }

    return (
      <div className="flex min-w-0 flex-col gap-2">
        {finishedAgents.map((agent, idx) => {
          const role =
            resolveRoleFromSessions(sessions, agent.agentSessionId, agent.role) || t("tools.subagent.defaultRole");
          const openId = isKnownSession(sessions, agent.agentSessionId) ? agent.agentSessionId : null;
          const failed = agent.status === "failed";
          const interrupted = agent.status === "interrupted";
          const agentIcon = failed ? (
            <CircleAlert />
          ) : interrupted ? (
            <Square className="size-3 text-warning" />
          ) : (
            <SubagentOrb seed={agent.agentSessionId || role} />
          );
          const agentTitle = failed
            ? t("tools.subagent.agentFailed", { role })
            : interrupted
              ? t("tools.subagent.agentInterrupted", { role })
              : t("tools.subagent.agentCompleted", { role });

          return (
            <ExpandableCollabRow
              key={`${item.id}:${agent.agentSessionId || `${role}:${idx}`}`}
              icon={agentIcon}
              title={agentTitle}
              status={failed ? "error" : undefined}
              badge={
                agent.branch !== undefined ? (
                  <GitBranch
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-label={t("tools.subagent.branchMeta", { branch: agent.branch })}
                  />
                ) : null
              }
              action={
                openId !== null ? (
                  <SplitOpenAction role={role} t={t} onClick={() => onOpenSession(openId)} />
                ) : undefined
              }
            >
              {agent.summary !== undefined && agent.summary !== "" ? (
                <CodeBlock size="sm" variant={failed ? "destructive" : "default"}>
                  <CodeBlockActions>
                    <CodeBlockCopyButton
                      value={agent.summary}
                      copyLabel={t("tools.action.copy")}
                      copiedLabel={t("tools.action.copied")}
                      onCopyText={onCopy}
                    />
                  </CodeBlockActions>
                  <CodeBlockContent wrap className="max-h-60">
                    {agent.summary}
                  </CodeBlockContent>
                </CodeBlock>
              ) : undefined}
            </ExpandableCollabRow>
          );
        })}

        <ExpandableCollabRow
          icon={waitIcon}
          title={waitTitle}
          description={waitDescription}
          descriptionClassName={cn(parsed.timedOut && "text-warning")}
        >
          {outputText !== "" ? (
            <CodeBlock size="sm">
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={outputText}
                  copyLabel={t("tools.action.copy")}
                  copiedLabel={t("tools.action.copied")}
                  onCopyText={onCopy}
                />
              </CodeBlockActions>
              <CodeBlockContent wrap className="max-h-60">
                {outputText}
              </CodeBlockContent>
            </CodeBlock>
          ) : undefined}
        </ExpandableCollabRow>
      </div>
    );
  }

  if (item.toolName === "stop_agent") {
    const agentSessionId = asString(details?.agentSessionId) || asString(args.agentSessionId);
    const role =
      resolveRoleFromSessions(sessions, agentSessionId, asString(details?.role)) ||
      agentSessionId ||
      t("tools.subagent.defaultRole");
    const canOpen = isKnownSession(sessions, agentSessionId);

    return (
      <ExpandableCollabRow
        icon={isRunning ? <Spinner /> : isError ? <CircleAlert /> : <Square className="size-3" />}
        title={
          isRunning
            ? t("tools.subagent.stopping", { role })
            : isError
              ? t("tools.subagent.stopFailed", { role })
              : t("tools.subagent.stopped", { role })
        }
        status={isRunning ? "running" : isError ? "error" : undefined}
        action={
          canOpen ? <SplitOpenAction role={role} t={t} onClick={() => onOpenSession(agentSessionId)} /> : undefined
        }
      >
        {isError && outputText !== "" ? (
          <CodeBlock size="sm" variant="destructive">
            <CodeBlockContent wrap className="max-h-48">
              {outputText}
            </CodeBlockContent>
          </CodeBlock>
        ) : undefined}
      </ExpandableCollabRow>
    );
  }

  // `list_agents`
  const count = typeof details?.count === "number" ? details.count : undefined;
  const listTitle = isRunning
    ? t("tools.subagent.listing")
    : count !== undefined && count > 0
      ? t("tools.subagent.listed", { count })
      : t("tools.subagent.listedEmpty");

  return (
    <ExpandableCollabRow
      icon={isRunning ? <Spinner /> : <Users className="size-3.5" />}
      title={listTitle}
      status={isRunning ? "running" : isError ? "error" : undefined}
    >
      {outputText !== "" ? (
        <CodeBlock size="sm">
          <CodeBlockActions>
            <CodeBlockCopyButton
              value={outputText}
              copyLabel={t("tools.action.copy")}
              copiedLabel={t("tools.action.copied")}
              onCopyText={onCopy}
            />
          </CodeBlockActions>
          <CodeBlockContent wrap className="max-h-60">
            {outputText}
          </CodeBlockContent>
        </CodeBlock>
      ) : undefined}
    </ExpandableCollabRow>
  );
}
