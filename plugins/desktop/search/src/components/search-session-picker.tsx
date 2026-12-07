// Searchable session scope picker mounted in the Search Dialog filter bar (strictly scoped to the selected project).

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@sokami/ui-desktop/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { Archive, ChevronDown, Folder, MessageSquare, Pin, X } from "lucide-react";
import { useRef, useState } from "react";
import type { SearchProjectFilter } from "../search-helpers.ts";

export interface SearchSessionPickerProps {
  readonly t: Translate;
  readonly projectFilter: SearchProjectFilter;
  readonly projectsById: ReadonlyMap<ProjectId, Project>;
  readonly currentSessionId: SessionId | null;
  readonly selectedSession: SessionSummary | undefined;
  readonly sessions: readonly SessionSummary[];
  onSelect(sessionId: SessionId | null): void;
}

/** Lets users narrow full-text search to `全部会话` or any specific session inside the active project filter. */
export function SearchSessionPicker({
  t,
  projectFilter,
  projectsById,
  currentSessionId,
  selectedSession,
  sessions,
  onSelect,
}: SearchSessionPickerProps) {
  const [open, setOpen] = useState(false);
  const composingRef = useRef(false);

  const selectedLabel =
    selectedSession !== undefined
      ? selectedSession.title || t("search.dialog.untitled")
      : t("search.dialog.sessionAll");

  const listHeading = (() => {
    if (projectFilter === "none") {
      return t("search.dialog.sessionListStandalone", { count: sessions.length });
    }
    if (projectFilter.startsWith("project:")) {
      const id = projectFilter.slice("project:".length) as ProjectId;
      const name = projectsById.get(id)?.name;
      if (name !== undefined) {
        return t("search.dialog.sessionListInProject", { name, count: sessions.length });
      }
    }
    return t("search.dialog.sessionListAll", { count: sessions.length });
  })();

  const handleChoose = (sessionId: SessionId | null): void => {
    if (composingRef.current) return;
    setOpen(false);
    onSelect(sessionId);
  };

  return (
    <ButtonGroup className="max-w-52">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          composingRef.current = false;
          setOpen(nextOpen);
        }}
      >
        <Tooltip disabled={selectedSession === undefined || open}>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t("search.dialog.sessionFilterLabel")}
                    className="h-7 max-w-44 justify-between gap-1.5 bg-input/55 px-2.5 text-xs font-normal text-foreground hover:bg-input/75"
                  />
                }
              />
            }
          >
            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">{selectedLabel}</span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {selectedLabel}
          </TooltipContent>
        </Tooltip>

        <PopoverContent align="start" sideOffset={4} className="w-72 p-0">
          <Command
            shouldFilter
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
          >
            <CommandInput placeholder={t("search.dialog.sessionSearchPlaceholder")} className="text-xs" />
            <CommandList className="max-h-72">
              <CommandEmpty className="py-5 text-xs">{t("search.dialog.sessionPickerEmpty")}</CommandEmpty>

              <CommandGroup>
                <CommandItem
                  value={`__all__ ${t("search.dialog.sessionAll")}`}
                  data-checked={selectedSession === undefined}
                  onSelect={() => handleChoose(null)}
                  className="text-xs"
                >
                  <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t("search.dialog.sessionAll")}</span>
                </CommandItem>
              </CommandGroup>

              {sessions.length > 0 ? (
                <>
                  <CommandSeparator />
                  <CommandGroup heading={listHeading}>
                    {sessions.map((session) => {
                      const title = session.title || t("search.dialog.untitled");
                      const projectName =
                        session.projectId !== null
                          ? projectsById.get(session.projectId)?.name
                          : session.removedProject?.name;
                      const selected = selectedSession?.id === session.id;
                      const isCurrent = session.id === currentSessionId;
                      return (
                        <CommandItem
                          key={session.id}
                          value={`${title} ${projectName ?? ""} ${(session.tags ?? []).join(" ")} ${session.id}`}
                          data-checked={selected}
                          onSelect={() => handleChoose(session.id)}
                          className="text-xs"
                        >
                          {session.pinned ? (
                            <Pin className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                          ) : (
                            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                          <div className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate">{title}</span>
                            {projectFilter === "all" ? (
                              <span className="inline-flex items-center gap-1 truncate text-xs text-muted-foreground">
                                <Folder className="size-3 shrink-0" aria-hidden="true" />
                                <span className="truncate">{projectName ?? t("search.dialog.projectNone")}</span>
                              </span>
                            ) : null}
                          </div>
                          {isCurrent ? (
                            <Badge
                              variant="secondary"
                              className="shrink-0 px-1.5 text-xs font-normal text-muted-foreground"
                            >
                              {t("search.dialog.currentBadge")}
                            </Badge>
                          ) : null}
                          {session.archivedAt !== undefined ? (
                            <Badge variant="outline" className="shrink-0 gap-0.5 px-1.5 text-xs font-normal">
                              <Archive className="size-3" aria-hidden="true" />
                            </Badge>
                          ) : null}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                </>
              ) : null}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>

      {selectedSession !== undefined ? (
        <IconActionButton
          tooltip={t("search.dialog.clearSessionFilter")}
          side="bottom"
          sideOffset={6}
          variant="ghost"
          size="icon-sm"
          wrapDisabledTooltip={false}
          className="h-7 w-7 bg-input/55 text-muted-foreground hover:bg-input/75 hover:text-foreground"
          onClick={() => onSelect(null)}
        >
          <X className="size-3" />
        </IconActionButton>
      ) : null}
    </ButtonGroup>
  );
}
