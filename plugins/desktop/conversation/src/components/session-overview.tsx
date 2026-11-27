// Multi-Session Overview card grid (`sessions.viewModeSource === "overview"`).

import type { SessionId } from "@sokami/contracts";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { ArrowLeft, Columns2, Folder, GitBranch, Pin, Plus, Square } from "lucide-react";
import { useState } from "react";
import type { MainProps } from "../entries.ts";

export function SessionOverview({ main }: { main: MainProps }) {
  const { t } = main;
  const sessions = main.useSessions();
  const projects = main.useProjects();
  const unread = main.useListState((s) => s.unread);
  const connected = main.useConnection((c) => c.state === "connected");
  const [filter, setFilter] = useState<"all" | "running" | "pinned" | "unread">("all");

  const activeSessions = sessions.filter((s) => s.archivedAt === undefined && s.kind !== "subagent");
  const runningList = activeSessions.filter((s) => s.lastTurn?.status === "running");
  const pinnedList = activeSessions.filter((s) => s.pinned);
  const unreadList = activeSessions.filter((s) => unread.includes(s.id));

  const visible = (
    filter === "running"
      ? runningList
      : filter === "pinned"
        ? pinnedList
        : filter === "unread"
          ? unreadList
          : activeSessions
  ).sort((a, b) => {
    const aRun = a.lastTurn?.status === "running" ? 1 : 0;
    const bRun = b.lastTurn?.status === "running" ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    const aPin = a.pinned === true ? 1 : 0;
    const bPin = b.pinned === true ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b.lastActivityAt - a.lastActivityAt;
  });

  const projectName = (projectId: string | null): string => {
    if (projectId === null) return t("conversation.overview.noProject");
    return projects.find((p) => p.id === projectId)?.name ?? t("conversation.overview.noProject");
  };

  const renderStatus = (sessionId: SessionId, status: string | undefined) => {
    if (status === "running") {
      return (
        <Badge variant="default" className="gap-1 text-[10px]">
          <Spinner className="size-2.5" />
          {t("conversation.overview.running")}
        </Badge>
      );
    }
    if (unread.includes(sessionId)) {
      return (
        <Badge variant="secondary" className="bg-primary/15 text-[10px] text-primary">
          {t("conversation.overview.unread")}
        </Badge>
      );
    }
    if (status === "failed") {
      return (
        <Badge variant="destructive" className="text-[10px]">
          {t("conversation.overview.failed")}
        </Badge>
      );
    }
    if (status === "interrupted") {
      return (
        <Badge variant="outline" className="text-[10px] text-warning">
          {t("conversation.overview.interrupted")}
        </Badge>
      );
    }
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t("conversation.overview.idle")}
      </Badge>
    );
  };

  return (
    <div className="flex size-full min-h-0 flex-col overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-4">
        <div>
          <h1 className="text-base font-semibold">{t("conversation.overview.title")}</h1>
          <p className="text-xs text-muted-foreground">{t("conversation.overview.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={main.onExitOverview}>
            <ArrowLeft className="size-3.5" />
            {t("conversation.overview.backToChat")}
          </Button>
          <Button type="button" size="sm" onClick={main.onNewSession}>
            <Plus className="size-3.5" />
            {t("conversation.overview.newSession")}
          </Button>
          <div data-slot="main-actions" className="ml-1 flex h-full shrink-0 items-center gap-1 text-muted-foreground">
            {main.renderSlot("workbench.main.actions", {})}
          </div>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-6 py-2.5 text-xs">
        <ToggleGroup
          variant="outline"
          size="sm"
          spacing={0}
          aria-label={t("conversation.overview.title")}
          value={[filter]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "all" || next === "running" || next === "pinned" || next === "unread") setFilter(next);
          }}
        >
          <ToggleGroupItem value="all" className="text-xs font-normal">
            {t("conversation.overview.filterAll", { count: activeSessions.length })}
          </ToggleGroupItem>
          <ToggleGroupItem value="running" className="text-xs font-normal">
            {t("conversation.overview.filterRunning", { count: runningList.length })}
          </ToggleGroupItem>
          <ToggleGroupItem value="pinned" className="text-xs font-normal">
            {t("conversation.overview.filterPinned", { count: pinnedList.length })}
          </ToggleGroupItem>
          <ToggleGroupItem value="unread" className="text-xs font-normal">
            {t("conversation.overview.filterUnread", { count: unreadList.length })}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        {visible.length === 0 ? (
          <div className="flex h-48 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">
            {t("conversation.overview.empty")}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {visible.map((session) => {
              const isRunning = session.lastTurn?.status === "running";
              return (
                <article
                  key={session.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground/20"
                >
                  <div className="flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {session.pinned ? <Pin className="size-3.5 shrink-0 text-warning" /> : null}
                        <h2 className="truncate text-sm font-medium">
                          {session.title || t("conversation.header.untitled")}
                        </h2>
                      </div>
                      {renderStatus(session.id, session.lastTurn?.status)}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <Folder className="size-3" />
                        {projectName(session.projectId)}
                      </span>
                      {session.worktree !== undefined ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                          <GitBranch className="size-3" />
                          {session.worktree.branch}
                        </span>
                      ) : null}
                    </div>

                    {(session.tags ?? []).length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {(session.tags ?? []).map((tag) => (
                          <Badge key={tag} variant="outline" className="px-1.5 py-0 text-[10px]">
                            #{tag}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => main.onOpenSession(session.id)}
                      >
                        {t("conversation.overview.open")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        onClick={() => main.onOpenInSplit(session.id)}
                      >
                        <Columns2 className="size-3" />
                        {t("conversation.overview.openSplit")}
                      </Button>
                    </div>
                    {isRunning ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        className="h-7 px-2 text-xs"
                        disabled={!connected}
                        onClick={() => main.onStopTurn(session.id)}
                      >
                        <Square className="size-3" />
                        {t("conversation.overview.stop")}
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
