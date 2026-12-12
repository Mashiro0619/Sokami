// Settings page for archived sessions (`settings.page`, key: "archived"): browse, search, open, restore, or delete.

import type { SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Archive, ArchiveRestore, CircleAlert, ExternalLink, Folder, Search, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { ArchivedPageProps } from "../entries.ts";
import { listArchivedSessions } from "../rows.ts";
import { DeleteDialog } from "./delete-dialog.tsx";

const ARCHIVED_DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatArchivedTime(timestamp: number): string {
  return ARCHIVED_DATE_FORMAT.format(new Date(timestamp));
}

/** Manages archived sessions inside Settings so the sidebar stays focused on active threads. */
export function ArchivedSessionsPage({
  t,
  useSessions,
  useListState,
  useProjects,
  useConnection,
  onOpen,
  onUnarchive,
  onPrepareDelete,
  onConfirmDelete,
  onRetry,
}: ArchivedPageProps) {
  const sessions = useSessions();
  const listState = useListState();
  const projects = useProjects();
  const connected = useConnection((c) => c.state === "connected");
  const loadingSlow = useLasting(listState.status === "loading");

  const [query, setQuery] = useState("");
  const [restoringId, setRestoringId] = useState<SessionId | null>(null);
  const [restoreErrors, setRestoreErrors] = useState<Readonly<Record<string, string>>>({});
  const [deleting, setDeleting] = useState<SessionSummary | null>(null);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const archived = useMemo(() => listArchivedSessions(sessions), [sessions]);

  const projectLabelOf = (session: SessionSummary): string => {
    if (session.projectId !== null) {
      return projectNames.get(session.projectId) ?? t("sessions.archived.noProject");
    }
    if (session.removedProject !== null) {
      return t("sessions.archived.removedProject", { name: session.removedProject.name });
    }
    return t("sessions.archived.noProject");
  };

  const normalized = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (normalized === "") return archived;
    const terms = normalized.split(/\s+/);
    return archived.filter((session) => {
      const title = session.title === "" ? t("sessions.row.untitled") : session.title;
      const project =
        session.projectId !== null ? (projectNames.get(session.projectId) ?? "") : (session.removedProject?.name ?? "");
      const tags = (session.tags ?? []).join(" ");
      const haystack = `${title} ${project} ${tags}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [archived, normalized, projectNames, t]);

  const handleRestore = async (sessionId: SessionId): Promise<void> => {
    if (!connected || restoringId !== null) return;
    setRestoringId(sessionId);
    setRestoreErrors((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    try {
      await onUnarchive(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setRestoreErrors((prev) => ({ ...prev, [sessionId]: message }));
    } finally {
      setRestoringId(null);
    }
  };

  if (listState.status === "loading") {
    return loadingSlow ? (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        {t("sessions.sidebar.loading")}
      </p>
    ) : null;
  }

  if (listState.status === "error") {
    return (
      <Alert variant="destructive">
        <CircleAlert aria-hidden="true" />
        <AlertTitle>{t("sessions.sidebar.loadFailed")}</AlertTitle>
        {listState.error === null ? null : (
          <AlertDescription>
            <Details text={listState.error.message} />
          </AlertDescription>
        )}
        <AlertAction>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t("sessions.sidebar.retry")}
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  if (archived.length === 0) {
    return (
      <Empty className="min-h-56 border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Archive className="size-4" />
          </EmptyMedia>
          <EmptyTitle>{t("sessions.archived.emptyTitle")}</EmptyTitle>
          <EmptyDescription>{t("sessions.archived.emptyDescription")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const disconnectedHint = t("sessions.archived.disconnectedHint");

  return (
    <div className="flex flex-col gap-5">
      <InputGroup surface="background">
        <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
          <Search className="size-3.5" />
        </InputGroupAddon>
        <InputGroupInput
          value={query}
          placeholder={t("sessions.archived.searchPlaceholder")}
          aria-label={t("sessions.archived.searchPlaceholder")}
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query === "" ? null : (
          <InputGroupAddon align="inline-end" className="pr-1.5">
            <InputGroupButton
              size="icon-xs"
              aria-label={t("sessions.archived.clearSearch")}
              onClick={() => setQuery("")}
            >
              <X />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>

      {visible.length === 0 ? (
        <Empty className="min-h-40 border border-dashed">
          <EmptyHeader>
            <EmptyDescription>{t("sessions.archived.noMatch")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <SettingGroup title={t("sessions.archived.groupTitle", { count: visible.length })}>
          {visible.map((session) => {
            const title = session.title === "" ? t("sessions.row.untitled") : session.title;
            const isRestoring = restoringId === session.id;
            const actionBusy = restoringId !== null;
            const rowError = restoreErrors[session.id];
            const archivedTime = formatArchivedTime(session.archivedAt ?? session.lastActivityAt);
            const tags = session.tags ?? [];

            return (
              <SettingRow
                key={session.id}
                title={
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="link"
                      className="h-auto min-w-0 max-w-full justify-start p-0 text-left text-sm font-medium text-foreground"
                      onClick={() => onOpen(session.id)}
                    >
                      <span className="truncate">{title}</span>
                    </Button>
                    {tags.map((tag) => (
                      <Badge key={tag} variant="outline" className="font-normal">
                        #{tag}
                      </Badge>
                    ))}
                  </div>
                }
                description={
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <Folder className="size-3 shrink-0" aria-hidden="true" />
                      <span>{projectLabelOf(session)}</span>
                    </span>
                    <span className="tabular-nums">{t("sessions.archived.archivedAt", { time: archivedTime })}</span>
                  </div>
                }
                below={
                  rowError === undefined ? undefined : (
                    <RowError>{t("sessions.archived.restoreFailed", { message: rowError })}</RowError>
                  )
                }
              >
                <div className="flex items-center gap-1.5">
                  <Button type="button" variant="ghost" size="sm" onClick={() => onOpen(session.id)}>
                    <ExternalLink className="size-3.5" />
                    <span>{t("sessions.archived.open")}</span>
                  </Button>

                  <Tooltip disabled={connected}>
                    <TooltipTrigger render={<span className="inline-flex" />}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!connected || actionBusy}
                        focusableWhenDisabled={!connected}
                        onClick={() => void handleRestore(session.id)}
                      >
                        {isRestoring ? <Spinner className="size-3.5" /> : <ArchiveRestore className="size-3.5" />}
                        <span>{isRestoring ? t("sessions.archived.restoring") : t("sessions.archived.restore")}</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{disconnectedHint}</TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex" />}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("sessions.archived.delete")}
                        className="text-muted-foreground hover:text-destructive"
                        disabled={!connected || actionBusy}
                        focusableWhenDisabled={!connected}
                        onClick={() => setDeleting(session)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{connected ? t("sessions.archived.delete") : disconnectedHint}</TooltipContent>
                  </Tooltip>
                </div>
              </SettingRow>
            );
          })}
        </SettingGroup>
      )}

      {deleting === null ? null : (
        <DeleteDialog
          key={deleting.id}
          sessionId={deleting.id}
          onPrepare={onPrepareDelete}
          title={deleting.title === "" ? t("sessions.row.untitled") : deleting.title}
          running={deleting.lastTurn?.status === "running"}
          connected={connected}
          t={t}
          onConfirm={async (decision) => {
            const outcome = await onConfirmDelete(deleting.id, decision);
            if (outcome === null) setDeleting(null);
            return outcome;
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
}
